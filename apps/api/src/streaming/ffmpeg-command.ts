import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  HLS_VARIANTS,
  StreamValidationError,
  isHdhrTranscodeProfile,
  type TranscodeProfile,
} from "./types.js";

export { HLS_VARIANTS };

export const DEFAULT_HLS_OUTPUT_ROOT = "/tmp/subcarrier/hls";

const EXPLICIT_TUNER_RE = /^tuner[0-9]+$/;
const CHANNEL_RE = /^[0-9]+(?:\.[0-9]+)?$/;
const LEASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const GENERATION_ID_RE = /^gen-[a-zA-Z0-9_-]{1,120}$/;

export interface BuildTunerStreamUrlInput {
  tunerBaseUrl: string;
  tunerId: string;
  channel: string;
  transcodeProfile?: TranscodeProfile | null;
}

export interface BuiltTunerStreamUrl {
  streamUrl: string;
  tunerHost: string;
  transcodeProfile: TranscodeProfile | null;
}

export function validateLeaseId(leaseId: string): string {
  const trimmed = leaseId.trim();
  if (!LEASE_ID_RE.test(trimmed)) {
    throw new StreamValidationError("Invalid leaseId format.");
  }
  return trimmed;
}

export function validateTunerId(tunerId: string): string {
  if (!EXPLICIT_TUNER_RE.test(tunerId)) {
    throw new StreamValidationError(
      "Invalid tunerId: must be an explicit tunerN identifier (never /auto).",
    );
  }
  return tunerId;
}

export function validateChannel(channel: string): string {
  if (!CHANNEL_RE.test(channel)) {
    throw new StreamValidationError(
      "Invalid channel: must be a numeric virtual channel like 2 or 2.1.",
    );
  }
  return channel;
}

export function validateTranscodeProfile(
  profile: TranscodeProfile | null | undefined,
): TranscodeProfile | null {
  if (profile === undefined || profile === null) {
    return null;
  }
  if (!isHdhrTranscodeProfile(profile)) {
    throw new StreamValidationError("Invalid transcodeProfile.");
  }
  if (profile === "none") {
    return null;
  }
  return profile;
}

export function buildTunerStreamUrl(input: BuildTunerStreamUrlInput): BuiltTunerStreamUrl {
  const tunerId = validateTunerId(input.tunerId);
  const channel = validateChannel(input.channel);
  const transcodeProfile = validateTranscodeProfile(input.transcodeProfile);

  const raw = input.tunerBaseUrl.trim();
  if (!raw || /\s/.test(raw)) {
    throw new StreamValidationError("Invalid tunerBaseUrl: must not be empty or contain whitespace.");
  }

  const candidate = raw.includes("://") ? raw : `http://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new StreamValidationError("Invalid tunerBaseUrl.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new StreamValidationError("Invalid tunerBaseUrl: scheme must be http or https.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new StreamValidationError("Invalid tunerBaseUrl: credentials are not permitted.");
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new StreamValidationError("Invalid tunerBaseUrl: path is not permitted.");
  }
  if (parsed.search !== "" || parsed.hash !== "" || candidate.includes("?") || candidate.includes("#")) {
    throw new StreamValidationError(
      "Invalid tunerBaseUrl: query string and fragment are not permitted.",
    );
  }
  if (!parsed.hostname) {
    throw new StreamValidationError("Invalid tunerBaseUrl: missing hostname.");
  }

  const tunerHost = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const netlocHost = tunerHost.includes(":") ? `[${tunerHost}]` : tunerHost;

  let streamPort: number;
  if (parsed.port === "") {
    streamPort = 5004;
  } else {
    const numericPort = Number(parsed.port);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65_535) {
      throw new StreamValidationError("Invalid tunerBaseUrl: invalid port.");
    }
    if (
      (parsed.protocol === "http:" && numericPort === 80) ||
      (parsed.protocol === "https:" && numericPort === 443)
    ) {
      streamPort = 5004;
    } else {
      streamPort = numericPort;
    }
  }

  const basePath = `${parsed.protocol}//${netlocHost}:${streamPort}/${tunerId}/v${channel}`;
  const streamUrl = transcodeProfile ? `${basePath}?transcode=${transcodeProfile}` : basePath;

  return {
    streamUrl,
    tunerHost,
    transcodeProfile,
  };
}

export interface CreateGenerationIdOptions {
  nowMs: number;
  sequence: number;
  randomHex?: string;
}

export function createGenerationId(options: CreateGenerationIdOptions): string {
  const safeRandom = (options.randomHex ?? randomBytes(4).toString("hex"))
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 16);
  const randPart = safeRandom.length > 0 ? safeRandom : "00000000";
  const tsPart = Math.max(0, Math.trunc(options.nowMs)).toString(36);
  const seqPart = Math.max(0, Math.trunc(options.sequence)).toString(36);
  const id = `gen-${tsPart}-${seqPart}-${randPart}`;
  if (!GENERATION_ID_RE.test(id)) {
    throw new StreamValidationError("Generated an invalid generation ID.");
  }
  return id;
}

export function resolveGenerationDir(hlsOutputRoot: string, generationId: string): string {
  if (!GENERATION_ID_RE.test(generationId)) {
    throw new StreamValidationError("Invalid generation ID.");
  }
  const resolvedRoot = path.resolve(hlsOutputRoot);
  const resolvedGenDir = path.resolve(resolvedRoot, generationId);
  const relative = path.relative(resolvedRoot, resolvedGenDir);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    throw new StreamValidationError("Generation directory escaped HLS output root.");
  }
  return resolvedGenDir;
}

export interface BuildFfmpegHlsArgsInput {
  streamUrl: string;
  generationDir: string;
}

export function buildFfmpegHlsArgs(input: BuildFfmpegHlsArgsInput): string[] {
  const genDir = input.generationDir;
  return [
    "-hide_banner",
    "-loglevel",
    "warning",
    "-stats_period",
    "5",
    "-fflags",
    "+genpts+discardcorrupt",
    "-rw_timeout",
    "10000000",
    "-i",
    input.streamUrl,
    "-filter_complex",
    "[0:v]fps=30000/1001,split=3[v720in][v540in][v360in];[v720in]scale=1280:720:flags=bicubic[v720];[v540in]scale=960:540:flags=bicubic[v540];[v360in]scale=640:360:flags=bicubic[v360]",
    "-map",
    "[v720]",
    "-map",
    "0:a:0",
    "-map",
    "[v540]",
    "-map",
    "0:a:0",
    "-map",
    "[v360]",
    "-map",
    "0:a:0",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-profile:v",
    "main",
    "-pix_fmt",
    "yuv420p",
    "-g",
    "60",
    "-keyint_min",
    "60",
    "-sc_threshold",
    "0",
    "-x264-params",
    "keyint=60:min-keyint=60:scenecut=0:open-gop=0",
    "-b:v:0",
    "2800k",
    "-maxrate:v:0",
    "3000k",
    "-bufsize:v:0",
    "5600k",
    "-b:v:1",
    "1500k",
    "-maxrate:v:1",
    "1650k",
    "-bufsize:v:1",
    "3000k",
    "-b:v:2",
    "800k",
    "-maxrate:v:2",
    "880k",
    "-bufsize:v:2",
    "1600k",
    "-c:a",
    "aac",
    "-profile:a",
    "aac_low",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-b:a:0",
    "128k",
    "-b:a:1",
    "128k",
    "-b:a:2",
    "96k",
    "-f",
    "hls",
    "-hls_time",
    "2",
    "-hls_list_size",
    "12",
    "-hls_delete_threshold",
    "4",
    "-hls_flags",
    "delete_segments+independent_segments+temp_file",
    "-master_pl_name",
    "master.m3u8",
    "-var_stream_map",
    "v:0,a:0,name:720p v:1,a:1,name:540p v:2,a:2,name:360p",
    "-hls_segment_filename",
    `${genDir}/%v/seg_%05d.ts`,
    `${genDir}/%v/index.m3u8`,
  ];
}

export interface RedactContext {
  streamUrl?: string;
  tunerHost?: string;
}

export function redactSensitiveText(text: string, context: RedactContext): string {
  let sanitized = text;
  if (context.streamUrl) {
    sanitized = sanitized.replaceAll(context.streamUrl, "<REDACTED_STREAM_URL>");
  }
  if (context.tunerHost) {
    if (context.tunerHost.includes(":")) {
      sanitized = sanitized.replaceAll(`[${context.tunerHost}]`, "<REDACTED_TUNER_HOST>");
    }
    sanitized = sanitized.replaceAll(context.tunerHost, "<REDACTED_TUNER_HOST>");
  }
  // Also redact any remaining http(s):// URLs that might appear in FFmpeg diagnostics.
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/g, "<REDACTED_URL>");
  return sanitized;
}
