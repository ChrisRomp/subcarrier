import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildHardwareProbeArgs,
  defaultRunFfmpegProbe,
  probeTranscodeCapabilities,
  type FfmpegProbeRunner,
} from "../../src/streaming/hw-probe.js";
import { DEFAULT_CPU_TRANSCODE_PROFILE, StreamValidationError } from "../../src/streaming/types.js";

describe("probeTranscodeCapabilities", () => {
  it("returns default CPU profile immediately without running FFmpeg when mode is cpu", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>();

    const profile = await probeTranscodeCapabilities({
      mode: "cpu",
      fallbackPolicy: "cpu",
      runProbe,
    });

    expect(profile).toEqual(DEFAULT_CPU_TRANSCODE_PROFILE);
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("negotiates VA-API VBR on first successful probe", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>().mockResolvedValueOnce({
      ok: true,
      stderr: "",
    });

    const profile = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "fail",
      devicePath: "/dev/dri/renderD128",
      ffmpegPath: "/usr/bin/ffmpeg",
      runProbe,
    });

    expect(profile).toEqual({
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    });
    expect(runProbe).toHaveBeenCalledTimes(1);
    const [bin, args] = runProbe.mock.calls[0]!;
    expect(bin).toBe("/usr/bin/ffmpeg");
    expect(args).toContain("vaapi=va:/dev/dri/renderD128");
    expect(args).toContain("testsrc2=size=1280x720:rate=30");
    expect(args).toContain("h264_vaapi");
    expect(args).toContain("-frames:v");
    expect(args).toContain("null");
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload,deinterlace_vaapi=mode=bob:rate=frame:auto=1,scale_vaapi=w=640:h=360:format=nv12",
    );
    expect(args).not.toContain("-low_power");
    expect(args).toContain("VBR");
  });

  it("negotiates VA-API low-power VBR when non-LP fails (Intel Gen11 Jasper Lake with HuC)", async () => {
    const runProbe = vi
      .fn<FfmpegProbeRunner>()
      .mockResolvedValueOnce({
        ok: false,
        stderr: "[h264_vaapi] No usable encoding entrypoint found for profile VAProfileH264Main.",
      })
      .mockResolvedValueOnce({
        ok: true,
        stderr: "",
      });

    const profile = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "fail",
      runProbe,
    });

    expect(profile).toMatchObject({
      requested: "vaapi",
      active: "vaapi",
      ready: true,
      vaapi: { lowPower: true, rateControl: "vbr" },
    });
    expect(runProbe).toHaveBeenCalledTimes(2);
    expect(runProbe.mock.calls[1]![1]).toContain("-low_power");
    expect(runProbe.mock.calls[1]![1]).toContain("VBR");
  });

  it("negotiates VA-API low-power CQP when VBR is unsupported (Intel Gen11 without HuC)", async () => {
    const runProbe = vi
      .fn<FfmpegProbeRunner>()
      .mockResolvedValueOnce({
        ok: false,
        stderr: "[h264_vaapi] No usable encoding entrypoint found.",
      })
      .mockResolvedValueOnce({
        ok: false,
        stderr:
          "[h264_vaapi] Driver does not support any RC mode compatible with selected options (supported modes: CQP).",
      })
      .mockResolvedValueOnce({
        ok: true,
        stderr: "",
      });

    const profile = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "fail",
      runProbe,
    });

    expect(profile).toMatchObject({
      requested: "vaapi",
      active: "vaapi",
      ready: true,
      vaapi: { lowPower: true, rateControl: "cqp" },
    });
    expect(runProbe).toHaveBeenCalledTimes(3);
    const winningArgs = runProbe.mock.calls[2]![1];
    expect(winningArgs).toContain("-low_power");
    expect(winningArgs).toContain("CQP");
    expect(winningArgs).toContain("-qp");
    expect(winningArgs).toContain("-b:v");
    expect(winningArgs).not.toContain("-maxrate");
    expect(winningArgs).not.toContain("-bufsize");
  });

  it("short-circuits DRM retries when device is unavailable and respects fail vs cpu fallback", async () => {
    const failRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr: "AVHWDeviceContext: Failed to open /dev/dri/renderD128: Permission denied",
    });

    const strictProfile = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "fail",
      runProbe: failRunner,
    });

    expect(strictProfile).toMatchObject({
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      reason: "device_unavailable",
    });
    expect(failRunner).toHaveBeenCalledTimes(1);

    const fallbackRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr: "Cannot open DRM device /dev/dri/renderD128: No such file or directory",
    });

    const fallbackProfile = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "cpu",
      runProbe: fallbackRunner,
    });

    expect(fallbackProfile).toMatchObject({
      requested: "vaapi",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: "device_unavailable",
    });
    expect(fallbackRunner).toHaveBeenCalledTimes(1);
  });

  it("probes QSV via VA-API device derivation and supports low-power fallback", async () => {
    const runProbe = vi
      .fn<FfmpegProbeRunner>()
      .mockResolvedValueOnce({
        ok: false,
        stderr: "[h264_qsv] Selected ratecontrol mode is unsupported",
      })
      .mockResolvedValueOnce({
        ok: true,
        stderr: "",
      });

    const profile = await probeTranscodeCapabilities({
      mode: "qsv",
      fallbackPolicy: "fail",
      devicePath: "/dev/dri/renderD129",
      runProbe,
    });

    expect(profile).toEqual({
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD129",
      qsv: { lowPower: true },
    });
    const args = runProbe.mock.calls[1]![1];
    expect(args).toContain("vaapi=va:/dev/dri/renderD129");
    expect(args[args.indexOf("-filter_hw_device") + 1]).toBe("va");
    expect(args).not.toContain("qsv=qsv@va");
    expect(args).toContain("h264_qsv");
    expect(args).toContain("-low_power");
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload=extra_hw_frames=64,deinterlace_vaapi=mode=bob:rate=frame:auto=1,hwmap=derive_device=qsv,format=qsv,scale_qsv=w=640:h=360:format=nv12",
    );
  });

  it("probes NVENC using CUDA upload, yadif_cuda deinterlace, and scale_cuda", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>().mockResolvedValueOnce({
      ok: true,
      stderr: "",
    });

    const profile = await probeTranscodeCapabilities({
      mode: "nvenc",
      fallbackPolicy: "fail",
      runProbe,
    });

    expect(profile).toEqual({
      requested: "nvenc",
      active: "nvenc",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
    });
    const args = runProbe.mock.calls[0]![1];
    expect(args).toContain("cuda=cu");
    expect(args).toContain("h264_nvenc");
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload_cuda,yadif_cuda=mode=send_frame:parity=auto:deint=interlaced,scale_cuda=w=640:h=360:format=nv12",
    );
  });

  it("probes auto in vaapi -> qsv -> nvenc order, skipping QSV when DRM device is unavailable", async () => {
    const runProbe = vi
      .fn<FfmpegProbeRunner>()
      .mockResolvedValueOnce({
        ok: false,
        stderr: "Failed to open DRM device: No such file or directory",
      })
      .mockResolvedValueOnce({
        ok: true,
        stderr: "",
      });

    const profile = await probeTranscodeCapabilities({
      mode: "auto",
      fallbackPolicy: "cpu",
      runProbe,
    });

    expect(profile).toEqual({
      requested: "auto",
      active: "nvenc",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
    });
    // 1 VA-API attempt failed on missing DRM device -> skips QSV -> probes NVENC directly.
    expect(runProbe).toHaveBeenCalledTimes(2);
    expect(runProbe.mock.calls[1]![1]).toContain("h264_nvenc");
  });

  it("falls back to CPU in auto mode when all HW probes fail (or fails readiness when policy=fail)", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr: "Cannot load libcuda.so.1",
    });

    const cpuFallback = await probeTranscodeCapabilities({
      mode: "auto",
      fallbackPolicy: "cpu",
      runProbe,
    });
    expect(cpuFallback).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: "encoder_unavailable",
    });

    const strictFail = await probeTranscodeCapabilities({
      mode: "auto",
      fallbackPolicy: "fail",
      runProbe,
    });
    expect(strictFail).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      reason: "encoder_unavailable",
    });
  });

  it("rejects unsafe device paths before spawning FFmpeg", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>();
    await expect(
      probeTranscodeCapabilities({
        mode: "vaapi",
        fallbackPolicy: "fail",
        devicePath: "/dev/dri/renderD128,driver=iHD",
        runProbe,
      }),
    ).rejects.toThrow(StreamValidationError);
    expect(runProbe).not.toHaveBeenCalled();
  });

  it("redacts sensitive URLs from probe diagnostics", async () => {
    const runProbe = vi.fn<FfmpegProbeRunner>().mockResolvedValueOnce({
      ok: false,
      stderr: "Error initializing probe from http://192.168.1.50:5004/secret",
    });

    const profile = await probeTranscodeCapabilities({
      mode: "nvenc",
      fallbackPolicy: "fail",
      runProbe,
    });

    expect(profile.ready).toBe(false);
    expect(profile.diagnostic).toBeDefined();
    expect(profile.diagnostic).not.toContain("192.168.1.50");
    expect(profile.diagnostic).toContain("<REDACTED_URL>");
  });

  it("exports buildHardwareProbeArgs with safe non-interactive flags, interlaced deinterlacing, and 1280x720 -> 640x360 scaling", () => {
    const vaapiArgs = buildHardwareProbeArgs({
      backend: "vaapi",
      devicePath: "/dev/dri/renderD128",
      lowPower: false,
      rateControl: "vbr",
    });
    expect(vaapiArgs.slice(0, 4)).toEqual(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    expect(vaapiArgs).toContain("testsrc2=size=1280x720:rate=30");
    expect(vaapiArgs[vaapiArgs.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload,deinterlace_vaapi=mode=bob:rate=frame:auto=1,scale_vaapi=w=640:h=360:format=nv12",
    );

    const qsvArgs = buildHardwareProbeArgs({
      backend: "qsv",
      devicePath: "/dev/dri/renderD128",
      lowPower: false,
    });
    expect(qsvArgs[qsvArgs.indexOf("-filter_hw_device") + 1]).toBe("va");
    expect(qsvArgs[qsvArgs.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload=extra_hw_frames=64,deinterlace_vaapi=mode=bob:rate=frame:auto=1,hwmap=derive_device=qsv,format=qsv,scale_qsv=w=640:h=360:format=nv12",
    );

    const nvencArgs = buildHardwareProbeArgs({ backend: "nvenc" });
    expect(nvencArgs[nvencArgs.indexOf("-vf") + 1]).toBe(
      "setfield=tff,format=nv12,hwupload_cuda,yadif_cuda=mode=send_frame:parity=auto:deint=interlaced,scale_cuda=w=640:h=360:format=nv12",
    );
  });

  it("reports failure or falls back cleanly when a hardware backend lacks VPP deinterlacing support", async () => {
    const noVppRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr:
        "[Parsed_deinterlace_vaapi_3 @ 0x55] Failed to create processing pipeline config: 1 (the requested VAEntryPoint is not supported).",
    });

    const strictFail = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "fail",
      runProbe: noVppRunner,
    });
    expect(strictFail).toMatchObject({
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      reason: "encoder_unavailable",
    });

    const cpuFallback = await probeTranscodeCapabilities({
      mode: "vaapi",
      fallbackPolicy: "cpu",
      runProbe: noVppRunner,
    });
    expect(cpuFallback).toMatchObject({
      requested: "vaapi",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: "encoder_unavailable",
    });

    const noDeintRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr: "[Parsed_deinterlace_vaapi_3 @ 0x55] Deinterlacing is not supported.",
    });
    const autoFallback = await probeTranscodeCapabilities({
      mode: "auto",
      fallbackPolicy: "cpu",
      runProbe: noDeintRunner,
    });
    expect(autoFallback).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: "encoder_unavailable",
    });

    const noQsvVppRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({
      ok: false,
      stderr: "[Parsed_vpp_qsv_3 @ 0x55] Failed to create a qsvvpp: unsupported (-3)",
    });
    const qsvStrictFail = await probeTranscodeCapabilities({
      mode: "qsv",
      fallbackPolicy: "fail",
      runProbe: noQsvVppRunner,
    });
    expect(qsvStrictFail).toMatchObject({
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      reason: "encoder_unavailable",
    });

    const qsvCpuFallback = await probeTranscodeCapabilities({
      mode: "qsv",
      fallbackPolicy: "cpu",
      runProbe: noQsvVppRunner,
    });
    expect(qsvCpuFallback).toMatchObject({
      requested: "qsv",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      reason: "encoder_unavailable",
    });

    for (const stderr of [
      "[Parsed_hwmap_3 @ 0x55] Failed to created derived device context: -19.",
      "[Parsed_hwmap_3 @ 0x55] Failed to create derived frames context: -38.",
    ]) {
      const deriveFailRunner = vi.fn<FfmpegProbeRunner>().mockResolvedValue({ ok: false, stderr });
      const qsvDeriveFail = await probeTranscodeCapabilities({
        mode: "qsv",
        fallbackPolicy: "fail",
        runProbe: deriveFailRunner,
      });
      expect(qsvDeriveFail).toMatchObject({
        requested: "qsv",
        active: "qsv",
        fallbackPolicy: "fail",
        fallbackActive: false,
        ready: false,
        reason: "device_unavailable",
      });
    }
  });

  it("aborts immediately and stops probing further candidates when AbortSignal fires", async () => {
    const controller = new AbortController();
    const runProbe = vi.fn<FfmpegProbeRunner>(async (_bin, _args, _timeoutMs, signal) => {
      expect(signal).toBe(controller.signal);
      controller.abort();
      return { ok: false, stderr: "aborted" };
    });

    await expect(
      probeTranscodeCapabilities({
        mode: "auto",
        fallbackPolicy: "cpu",
        runProbe,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(runProbe).toHaveBeenCalledTimes(1);
  });
});

describe("defaultRunFfmpegProbe", () => {
  it("returns ok=true with captured stderr on exit code 0", async () => {
    const result = await defaultRunFfmpegProbe(
      process.execPath,
      ["-e", "process.stderr.write('probe ok\\n'); process.exit(0);"],
      5_000,
    );
    expect(result).toEqual({ ok: true, stderr: "probe ok\n" });
  });

  it("returns ok=false with trimmed stderr on non-zero exit", async () => {
    const result = await defaultRunFfmpegProbe(
      process.execPath,
      ["-e", "process.stderr.write('  driver unsupported\\n'); process.exit(1);"],
      5_000,
    );
    expect(result).toEqual({ ok: false, stderr: "driver unsupported" });
  });

  it("returns a clean diagnostic when the executable does not exist (ENOENT)", async () => {
    const result = await defaultRunFfmpegProbe(
      "/nonexistent/subcarrier-missing-ffmpeg-binary",
      ["-version"],
      5_000,
    );
    expect(result).toEqual({ ok: false, stderr: "ffmpeg executable not found" });
  });

  it("kills a hung subprocess with SIGKILL when timeout expires", async () => {
    const startedAt = Date.now();
    const result = await defaultRunFfmpegProbe(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
      ],
      200,
    );
    const elapsedMs = Date.now() - startedAt;
    expect(result.ok).toBe(false);
    expect(result.stderr.length).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(3_000);
  });

  it("returns ok=false safely when stderr exceeds the 64 KiB maxBuffer limit", async () => {
    const result = await defaultRunFfmpegProbe(
      process.execPath,
      ["-e", "process.stderr.write('x'.repeat(128 * 1024));"],
      5_000,
    );
    expect(result.ok).toBe(false);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it("kills a running subprocess with SIGKILL and waits for exit when AbortSignal is aborted", async () => {
    const controller = new AbortController();
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "subcarrier-probe-abort-"));
    const pidFile = path.join(tmpDir, "child.pid");
    let childPid: number | null = null;

    try {
      const startedAt = Date.now();
      const probePromise = defaultRunFfmpegProbe(
        process.execPath,
        [
          "-e",
          "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);",
          pidFile,
        ],
        10_000,
        controller.signal,
      );

      await vi.waitFor(() => {
        expect(existsSync(pidFile)).toBe(true);
        const parsed = Number(readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(parsed) && parsed > 0).toBe(true);
        childPid = parsed;
      });

      controller.abort();
      const result = await probePromise;
      const elapsedMs = Date.now() - startedAt;

      expect(result).toEqual({ ok: false, stderr: "FFmpeg probe aborted" });
      expect(elapsedMs).toBeLessThan(3_000);
      expect(childPid).not.toBeNull();
      expect(() => process.kill(childPid!, 0)).toThrow(
        expect.objectContaining({ code: "ESRCH" }),
      );
    } finally {
      if (childPid !== null) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // Expected when process was already killed by abort.
        }
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
