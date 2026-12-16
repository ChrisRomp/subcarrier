import { spawn } from "node:child_process";
import { redactSensitiveText } from "./ffmpeg-command.js";
import {
  DEFAULT_CPU_TRANSCODE_PROFILE,
  DEFAULT_TRANSCODE_HW_DEVICE,
  StreamValidationError,
  isValidHwDevicePath,
  resolveDefaultHwFallback,
  type ResolvedTranscodeProfile,
  type TranscodeHwAccelMode,
  type TranscodeHwFallbackPolicy,
  type TranscodeProbeFailureReason,
  type VaapiRateControlMode,
} from "./types.js";

export const DEFAULT_HW_PROBE_TIMEOUT_MS = 5_000;
const MAX_DIAGNOSTIC_CHARS = 512;
const MAX_PROBE_STDERR_BYTES = 64 * 1024;

export interface FfmpegProbeResult {
  readonly ok: boolean;
  readonly stderr: string;
}

export type FfmpegProbeRunner = (
  ffmpegPath: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<FfmpegProbeResult>;

export type HardwareProbeCandidate =
  | {
      readonly backend: "vaapi";
      readonly devicePath: string;
      readonly lowPower: boolean;
      readonly rateControl: VaapiRateControlMode;
    }
  | {
      readonly backend: "qsv";
      readonly devicePath: string;
      readonly lowPower: boolean;
    }
  | {
      readonly backend: "nvenc";
    };

export interface ProbeTranscodeOptions {
  readonly mode: TranscodeHwAccelMode;
  readonly fallbackPolicy?: TranscodeHwFallbackPolicy;
  readonly devicePath?: string;
  readonly ffmpegPath?: string;
  readonly timeoutMs?: number;
  readonly runProbe?: FfmpegProbeRunner;
  readonly signal?: AbortSignal;
}

function createProbeAbortedError(): Error {
  const error = new Error("Hardware transcode probe aborted.");
  error.name = "AbortError";
  return error;
}

export function buildHardwareProbeArgs(candidate: HardwareProbeCandidate): string[] {
  const baseArgs = ["-hide_banner", "-nostdin", "-loglevel", "error"];
  const syntheticInput = [
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30",
    "-frames:v",
    "2",
  ];

  switch (candidate.backend) {
    case "vaapi": {
      if (!isValidHwDevicePath(candidate.devicePath)) {
        throw new StreamValidationError(
          `Invalid hardware transcode device path: ${candidate.devicePath}`,
        );
      }
      const rateControlArgs =
        candidate.rateControl === "vbr"
          ? ["-rc_mode", "VBR", "-b:v", "1500k", "-maxrate", "1800k", "-bufsize", "3000k"]
          : ["-rc_mode", "CQP", "-qp", "24", "-b:v", "1500k"];
      return [
        ...baseArgs,
        "-init_hw_device",
        `vaapi=va:${candidate.devicePath}`,
        "-filter_hw_device",
        "va",
        ...syntheticInput,
        "-vf",
        "setfield=tff,format=nv12,hwupload,deinterlace_vaapi=mode=bob:rate=frame:auto=1,scale_vaapi=w=640:h=360:format=nv12",
        "-c:v",
        "h264_vaapi",
        "-profile:v",
        "main",
        ...(candidate.lowPower ? ["-low_power", "1"] : []),
        ...rateControlArgs,
        "-g",
        "60",
        "-f",
        "null",
        "-",
      ];
    }
    case "qsv": {
      if (!isValidHwDevicePath(candidate.devicePath)) {
        throw new StreamValidationError(
          `Invalid hardware transcode device path: ${candidate.devicePath}`,
        );
      }
      return [
        ...baseArgs,
        "-init_hw_device",
        `vaapi=va:${candidate.devicePath}`,
        "-filter_hw_device",
        "va",
        ...syntheticInput,
        "-vf",
        "setfield=tff,format=nv12,hwupload=extra_hw_frames=64,deinterlace_vaapi=mode=bob:rate=frame:auto=1,hwmap=derive_device=qsv,format=qsv,scale_qsv=w=640:h=360:format=nv12",
        "-c:v",
        "h264_qsv",
        "-profile:v",
        "main",
        ...(candidate.lowPower ? ["-low_power", "1"] : []),
        "-b:v",
        "1500k",
        "-maxrate",
        "1800k",
        "-bufsize",
        "3000k",
        "-g",
        "60",
        "-f",
        "null",
        "-",
      ];
    }
    case "nvenc": {
      return [
        ...baseArgs,
        "-init_hw_device",
        "cuda=cu",
        "-filter_hw_device",
        "cu",
        ...syntheticInput,
        "-vf",
        "setfield=tff,format=nv12,hwupload_cuda,yadif_cuda=mode=send_frame:parity=auto:deint=interlaced,scale_cuda=w=640:h=360:format=nv12",
        "-c:v",
        "h264_nvenc",
        "-preset",
        "p4",
        "-tune",
        "ll",
        "-profile:v",
        "main",
        "-rc",
        "vbr",
        "-b:v",
        "1500k",
        "-maxrate",
        "1800k",
        "-bufsize",
        "3000k",
        "-g",
        "60",
        "-f",
        "null",
        "-",
      ];
    }
  }
}

export function defaultRunFfmpegProbe(
  ffmpegPath: string,
  args: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FfmpegProbeResult> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, stderr: "FFmpeg probe aborted" });
  }
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, [...args], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });

    let settled = false;
    let aborted = false;
    let timedOut = false;
    let overflowed = false;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const killChild = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);
    }

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (result: FfmpegProbeResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
      resolve(result);
    };

    child.stderr?.on("data", (chunk: Buffer) => {
      if (overflowed) {
        return;
      }
      const remaining = MAX_PROBE_STDERR_BYTES - stderrBytes;
      if (chunk.length > remaining) {
        if (remaining > 0) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
        }
        overflowed = true;
        killChild();
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      if (aborted || signal?.aborted) {
        finish({ ok: false, stderr: "FFmpeg probe aborted" });
        return;
      }
      if (error.code === "ENOENT") {
        finish({ ok: false, stderr: "ffmpeg executable not found" });
        return;
      }
      finish({ ok: false, stderr: error.message || "FFmpeg probe failed" });
    });

    child.once("close", (code) => {
      const stderrText = Buffer.concat(stderrChunks).toString("utf8");
      if (aborted || signal?.aborted) {
        finish({ ok: false, stderr: "FFmpeg probe aborted" });
        return;
      }
      if (overflowed) {
        finish({
          ok: false,
          stderr: stderrText.trim() || "FFmpeg probe stderr exceeded maxBuffer",
        });
        return;
      }
      if (timedOut) {
        finish({
          ok: false,
          stderr: stderrText.trim() || "FFmpeg probe timed out",
        });
        return;
      }
      if (code === 0) {
        finish({ ok: true, stderr: stderrText });
        return;
      }
      finish({
        ok: false,
        stderr: stderrText.trim() || "FFmpeg probe failed",
      });
    });
  });
}

function classifyProbeFailure(stderr: string): {
  reason: TranscodeProbeFailureReason;
  drmDeviceBroken: boolean;
} {
  const lower = stderr.toLowerCase();
  const isDrmOpenFailure =
    lower.includes("cannot open drm") ||
    lower.includes("failed to open drm") ||
    lower.includes("permission denied") ||
    lower.includes("no such file or directory") ||
    (lower.includes("failed to open") && lower.includes("/dev/dri"));

  if (isDrmOpenFailure) {
    return { reason: "device_unavailable", drmDeviceBroken: true };
  }

  if (
    lower.includes("unknown encoder") ||
    lower.includes("no such filter") ||
    lower.includes("cannot load libcuda") ||
    lower.includes("libnvidia-encode") ||
    lower.includes("ffmpeg executable not found") ||
    lower.includes("does not support") ||
    lower.includes("deinterlacing is not supported") ||
    lower.includes("no usable deinterlacing mode") ||
    lower.includes("vaentrypoint is not supported") ||
    lower.includes("unsupported entrypoint") ||
    (lower.includes("qsvvpp") && lower.includes("unsupported")) ||
    (lower.includes("vpp_qsv") && lower.includes("unsupported")) ||
    lower.includes("unsupported (-3)")
  ) {
    return { reason: "encoder_unavailable", drmDeviceBroken: false };
  }

  if (
    lower.includes("device creation failed") ||
    lower.includes("no va display") ||
    lower.includes("derived device context") ||
    lower.includes("derived frames context")
  ) {
    return { reason: "device_unavailable", drmDeviceBroken: false };
  }

  return { reason: "probe_failed", drmDeviceBroken: false };
}

function sanitizeDiagnostic(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  const redacted = redactSensitiveText(collapsed, {});
  if (redacted.length <= MAX_DIAGNOSTIC_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_DIAGNOSTIC_CHARS - 3)}...`;
}

function buildCandidates(
  mode: Exclude<TranscodeHwAccelMode, "cpu">,
  devicePath: string,
): HardwareProbeCandidate[] {
  const vaapiCandidates: HardwareProbeCandidate[] = [
    { backend: "vaapi", devicePath, lowPower: false, rateControl: "vbr" },
    { backend: "vaapi", devicePath, lowPower: true, rateControl: "vbr" },
    { backend: "vaapi", devicePath, lowPower: true, rateControl: "cqp" },
    { backend: "vaapi", devicePath, lowPower: false, rateControl: "cqp" },
  ];
  const qsvCandidates: HardwareProbeCandidate[] = [
    { backend: "qsv", devicePath, lowPower: false },
    { backend: "qsv", devicePath, lowPower: true },
  ];
  const nvencCandidates: HardwareProbeCandidate[] = [{ backend: "nvenc" }];

  switch (mode) {
    case "vaapi":
      return vaapiCandidates;
    case "qsv":
      return qsvCandidates;
    case "nvenc":
      return nvencCandidates;
    case "auto":
      return [...vaapiCandidates, ...qsvCandidates, ...nvencCandidates];
  }
}

export async function probeTranscodeCapabilities(
  options: ProbeTranscodeOptions,
): Promise<ResolvedTranscodeProfile> {
  const fallbackPolicy = options.fallbackPolicy ?? resolveDefaultHwFallback(options.mode);
  if (options.mode === "cpu") {
    return fallbackPolicy === "cpu"
      ? DEFAULT_CPU_TRANSCODE_PROFILE
      : {
          requested: "cpu",
          active: "cpu",
          fallbackPolicy,
          fallbackActive: false,
          ready: true,
        };
  }

  const devicePath = options.devicePath ?? DEFAULT_TRANSCODE_HW_DEVICE;
  if (options.mode !== "nvenc" && !isValidHwDevicePath(devicePath)) {
    throw new StreamValidationError(
      `Invalid hardware transcode device path: ${devicePath}`,
    );
  }

  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const timeoutMs = options.timeoutMs ?? DEFAULT_HW_PROBE_TIMEOUT_MS;
  const runProbe = options.runProbe ?? defaultRunFfmpegProbe;

  const candidates = buildCandidates(options.mode, devicePath);
  let drmBroken = false;
  let lastReason: TranscodeProbeFailureReason = "probe_failed";
  let lastDiagnostic = "";

  for (const candidate of candidates) {
    if (options.signal?.aborted) {
      throw createProbeAbortedError();
    }
    if (drmBroken && (candidate.backend === "vaapi" || candidate.backend === "qsv")) {
      continue;
    }

    const args = buildHardwareProbeArgs(candidate);
    const result = await runProbe(ffmpegPath, args, timeoutMs, options.signal);
    if (options.signal?.aborted) {
      throw createProbeAbortedError();
    }
    if (result.ok) {
      if (candidate.backend === "vaapi") {
        return {
          requested: options.mode,
          active: "vaapi",
          fallbackPolicy,
          fallbackActive: false,
          ready: true,
          devicePath: candidate.devicePath,
          vaapi: {
            lowPower: candidate.lowPower,
            rateControl: candidate.rateControl,
          },
        };
      }
      if (candidate.backend === "qsv") {
        return {
          requested: options.mode,
          active: "qsv",
          fallbackPolicy,
          fallbackActive: false,
          ready: true,
          devicePath: candidate.devicePath,
          qsv: {
            lowPower: candidate.lowPower,
          },
        };
      }
      return {
        requested: options.mode,
        active: "nvenc",
        fallbackPolicy,
        fallbackActive: false,
        ready: true,
      };
    }

    const classified = classifyProbeFailure(result.stderr);
    lastReason = classified.reason;
    lastDiagnostic = sanitizeDiagnostic(result.stderr);
    if (classified.drmDeviceBroken) {
      drmBroken = true;
    }
  }

  if (fallbackPolicy === "cpu") {
    return {
      requested: options.mode,
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: lastReason,
      ...(lastDiagnostic ? { diagnostic: lastDiagnostic } : {}),
    };
  }

  return {
    requested: options.mode,
    active: options.mode === "auto" ? "cpu" : options.mode,
    fallbackPolicy: "fail",
    fallbackActive: false,
    ready: false,
    reason: lastReason,
    ...(lastDiagnostic ? { diagnostic: lastDiagnostic } : {}),
  };
}
