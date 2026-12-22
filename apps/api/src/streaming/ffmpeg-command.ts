import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  DEFAULT_CPU_TRANSCODE_PROFILE,
  DEFAULT_HLS_VARIANT,
  DEFAULT_TRANSCODE_HW_DEVICE,
  HLS_VARIANTS,
  StreamValidationError,
  TranscodeUnavailableError,
  isHdhrTranscodeProfile,
  isHlsVariant,
  isValidHwDevicePath,
  type HlsVariant,
  type ResolvedTranscodeProfile,
  type TranscodeProfile,
} from "./types.js";

export { DEFAULT_HLS_VARIANT, HLS_VARIANTS };

// macOS exposes /tmp as a symlink; use the actual path for ancestry checks.
export const DEFAULT_HLS_OUTPUT_ROOT = process.platform === "darwin"
  ? "/private/tmp/subcarrier-hls"
  : "/tmp/subcarrier-hls";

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

export interface HlsVariantSpec {
  readonly name: HlsVariant;
  readonly width: number;
  readonly height: number;
  readonly videoBitrate: string;
  readonly maxrate: string;
  readonly bufsize: string;
  readonly cqpQp: number;
  readonly audioBitrate: string;
}

const HLS_VARIANT_SPECS: Readonly<Record<HlsVariant, HlsVariantSpec>> = {
  "720p": {
    name: "720p",
    width: 1280,
    height: 720,
    videoBitrate: "2800k",
    maxrate: "3000k",
    bufsize: "5600k",
    cqpQp: 23,
    audioBitrate: "128k",
  },
  "540p": {
    name: "540p",
    width: 960,
    height: 540,
    videoBitrate: "1500k",
    maxrate: "1650k",
    bufsize: "3000k",
    cqpQp: 25,
    audioBitrate: "128k",
  },
  "360p": {
    name: "360p",
    width: 640,
    height: 360,
    videoBitrate: "800k",
    maxrate: "880k",
    bufsize: "1600k",
    cqpQp: 27,
    audioBitrate: "96k",
  },
};

export function validateHlsVariants(
  variants?: readonly HlsVariant[],
): readonly HlsVariant[] {
  if (variants === undefined) {
    return [DEFAULT_HLS_VARIANT];
  }
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new StreamValidationError(
      "Invalid variants: must contain at least one HLS variant.",
    );
  }
  const unique: HlsVariant[] = [];
  for (const variant of variants) {
    if (!isHlsVariant(variant)) {
      throw new StreamValidationError(`Invalid HLS variant: ${String(variant)}.`);
    }
    if (!unique.includes(variant)) {
      unique.push(variant);
    }
  }
  return unique;
}

export interface BuildFfmpegHlsArgsInput {
  streamUrl: string;
  generationDir: string;
  variants?: readonly HlsVariant[];
  transcodeProfile?: ResolvedTranscodeProfile;
}

function resolveValidatedDevicePath(profile: ResolvedTranscodeProfile): string {
  const devicePath = profile.devicePath ?? DEFAULT_TRANSCODE_HW_DEVICE;
  if (!isValidHwDevicePath(devicePath)) {
    throw new StreamValidationError(
      `Invalid hardware transcode device path: ${devicePath}`,
    );
  }
  return devicePath;
}

function buildHwInputArgs(profile: ResolvedTranscodeProfile): string[] {
  switch (profile.active) {
    case "cpu":
      return [];
    case "vaapi": {
      const devicePath = resolveValidatedDevicePath(profile);
      return [
        "-init_hw_device",
        `vaapi=va:${devicePath}`,
        "-filter_hw_device",
        "va",
        "-hwaccel",
        "vaapi",
        "-hwaccel_device",
        "va",
        "-hwaccel_output_format",
        "vaapi",
      ];
    }
    case "qsv": {
      const devicePath = resolveValidatedDevicePath(profile);
      const hwDecode = profile.qsv?.hwDecode ?? true;
      const baseDeviceArgs = [
        "-init_hw_device",
        `vaapi=va:${devicePath}`,
        "-filter_hw_device",
        "va",
      ];
      if (!hwDecode) {
        return baseDeviceArgs;
      }
      return [
        ...baseDeviceArgs,
        "-hwaccel",
        "vaapi",
        "-hwaccel_device",
        "va",
        "-hwaccel_output_format",
        "vaapi",
        "-extra_hw_frames",
        "64",
      ];
    }
    case "nvenc":
      return ["-init_hw_device", "cuda=cu", "-filter_hw_device", "cu"];
  }
}

function buildVideoFilterComplex(
  specs: readonly HlsVariantSpec[],
  profile: ResolvedTranscodeProfile,
): string {
  let prefix: string;
  let scaleFilter: (spec: HlsVariantSpec) => string;

  switch (profile.active) {
    case "cpu":
      prefix = "[0:v]bwdif=mode=send_frame:parity=auto:deint=interlaced,fps=30000/1001";
      scaleFilter = (spec) => `scale=${spec.width}:${spec.height}:flags=bicubic`;
      break;
    case "vaapi":
      prefix =
        "[0:v]format=nv12|vaapi,hwupload,deinterlace_vaapi=mode=bob:rate=frame:auto=1,fps=30000/1001";
      scaleFilter = (spec) => `scale_vaapi=w=${spec.width}:h=${spec.height}:format=nv12`;
      break;
    case "qsv":
      prefix =
        "[0:v]format=nv12|vaapi,hwupload=extra_hw_frames=64,deinterlace_vaapi=mode=bob:rate=frame:auto=1,hwmap=derive_device=qsv,format=qsv,fps=30000/1001";
      scaleFilter = (spec) => `scale_qsv=w=${spec.width}:h=${spec.height}:format=nv12`;
      break;
    case "nvenc":
      prefix =
        "[0:v]format=nv12|cuda,hwupload_cuda,yadif_cuda=mode=send_frame:parity=auto:deint=interlaced,fps=30000/1001";
      scaleFilter = (spec) => `scale_cuda=w=${spec.width}:h=${spec.height}:format=nv12`;
      break;
  }

  if (specs.length === 1) {
    const spec = specs[0]!;
    return `${prefix},${scaleFilter(spec)}[v${spec.height}]`;
  }

  const splitOutputs = specs.map((spec) => `[v${spec.height}in]`).join("");
  const scaleChains = specs
    .map((spec) => `[v${spec.height}in]${scaleFilter(spec)}[v${spec.height}]`)
    .join(";");
  return `${prefix},split=${specs.length}${splitOutputs};${scaleChains}`;
}

function buildPerVariantBitrateArgs(specs: readonly HlsVariantSpec[]): string[] {
  const args: string[] = [];
  specs.forEach((spec, index) => {
    args.push(
      `-b:v:${index}`,
      spec.videoBitrate,
      `-maxrate:v:${index}`,
      spec.maxrate,
      `-bufsize:v:${index}`,
      spec.bufsize,
    );
  });
  return args;
}

function buildVideoEncoderArgs(
  specs: readonly HlsVariantSpec[],
  profile: ResolvedTranscodeProfile,
): string[] {
  switch (profile.active) {
    case "cpu":
      return [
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
        ...buildPerVariantBitrateArgs(specs),
      ];
    case "vaapi": {
      const lowPower = profile.vaapi?.lowPower ?? false;
      const rateControl = profile.vaapi?.rateControl ?? "vbr";
      const rateArgs =
        rateControl === "cqp"
          ? [
              "-rc_mode",
              "CQP",
              ...specs.flatMap((spec, index) => [
                `-qp:v:${index}`,
                String(spec.cqpQp),
                `-b:v:${index}`,
                spec.videoBitrate,
              ]),
            ]
          : ["-rc_mode", "VBR", ...buildPerVariantBitrateArgs(specs)];
      return [
        "-c:v",
        "h264_vaapi",
        "-profile:v",
        "main",
        "-g",
        "60",
        "-idr_interval",
        "0",
        "-force_key_frames",
        "expr:gte(t,n_forced*2)",
        ...(lowPower ? ["-low_power", "1"] : []),
        ...rateArgs,
      ];
    }
    case "qsv": {
      const lowPower = profile.qsv?.lowPower ?? false;
      return [
        "-c:v",
        "h264_qsv",
        "-profile:v",
        "main",
        "-preset",
        "veryfast",
        "-g",
        "60",
        "-forced_idr",
        "1",
        "-force_key_frames",
        "expr:gte(t,n_forced*2)",
        ...(lowPower ? ["-low_power", "1"] : []),
        ...buildPerVariantBitrateArgs(specs),
      ];
    }
    case "nvenc":
      return [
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
        "-g",
        "60",
        "-no-scenecut",
        "1",
        "-forced-idr",
        "1",
        "-strict_gop",
        "1",
        "-force_key_frames",
        "expr:gte(t,n_forced*2)",
        ...buildPerVariantBitrateArgs(specs),
      ];
  }
}

export function buildFfmpegHlsArgs(input: BuildFfmpegHlsArgsInput): string[] {
  const genDir = input.generationDir;
  const variants = validateHlsVariants(input.variants);
  const specs = variants.map((variant) => HLS_VARIANT_SPECS[variant]);
  const profile = input.transcodeProfile ?? DEFAULT_CPU_TRANSCODE_PROFILE;

  if (!profile.ready) {
    throw new TranscodeUnavailableError(
      `Hardware transcoding backend (${profile.requested}) is unavailable.`,
      profile.requested,
      profile.reason ?? "probe_failed",
    );
  }

  const hwInputArgs = buildHwInputArgs(profile);
  const filterComplex = buildVideoFilterComplex(specs, profile);
  const videoEncoderArgs = buildVideoEncoderArgs(specs, profile);

  const mapArgs: string[] = [];
  const audioBitrateArgs: string[] = [];
  const varStreamMapEntries: string[] = [];

  specs.forEach((spec, index) => {
    mapArgs.push("-map", `[v${spec.height}]`, "-map", "0:a:0");
    audioBitrateArgs.push(`-b:a:${index}`, spec.audioBitrate);
    varStreamMapEntries.push(`v:${index},a:${index},name:${spec.name}`);
  });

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
    ...hwInputArgs,
    "-i",
    input.streamUrl,
    "-filter_complex",
    filterComplex,
    ...mapArgs,
    ...videoEncoderArgs,
    "-c:a",
    "aac",
    "-profile:a",
    "aac_low",
    "-ar",
    "48000",
    "-ac",
    "2",
    ...audioBitrateArgs,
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
    varStreamMapEntries.join(" "),
    "-hls_segment_filename",
    `${genDir}/%v/seg_%05d.ts`,
    `${genDir}/%v/index.m3u8`,
  ];
}

export interface RedactContext {
  streamUrl?: string;
  tunerHost?: string;
}

export type CommittedHostLabelState =
  | { kind: "none" }
  | { kind: "after_resolve_ws" }
  | { kind: "after_resolve_host_ws" }
  | { kind: "after_host_ws"; atLineStart: boolean; afterFieldPrefix: boolean }
  | { kind: "after_hostname_ws"; atLineStart: boolean; afterFieldPrefix: boolean }
  | { kind: "expect_host_unconditional" }
  | { kind: "expect_bare_host_value"; atLineStart: boolean; afterFieldPrefix: boolean };

export const NO_COMMITTED_HOST_LABEL_STATE: CommittedHostLabelState = { kind: "none" };

export interface RedactOptions {
  atLineStart?: boolean;
  afterFieldPrefix?: boolean;
  committedLabelState?: CommittedHostLabelState;
}

export const REDACTABLE_URL_SCHEMES = ["http://", "https://", "tcp://"] as const;
const REDACTABLE_URL_SCHEME_PATTERN = "(?:https?|tcp):\\/\\/";
const REDACTABLE_URL_DELIMITER_CHARS = '\\s"<>';
const REDACTABLE_URL_RE = new RegExp(
  `${REDACTABLE_URL_SCHEME_PATTERN}[^${REDACTABLE_URL_DELIMITER_CHARS}]+`,
  "gi",
);
export const TRAILING_REDACTABLE_URL_RE = new RegExp(
  `${REDACTABLE_URL_SCHEME_PATTERN}[^${REDACTABLE_URL_DELIMITER_CHARS}]*$`,
  "i",
);
export const FULL_REDACTABLE_URL_RE = new RegExp(
  `^${REDACTABLE_URL_SCHEME_PATTERN}[^${REDACTABLE_URL_DELIMITER_CHARS}]+$`,
  "i",
);
export const REDACTABLE_URL_DELIMITER_RE = new RegExp(`[${REDACTABLE_URL_DELIMITER_CHARS}]`);

const HOST_FIELD_WS = "[ \\t]";
const REDACTABLE_HOST_FIELD_LABEL_PATTERN =
  `\\b(?:resolve${HOST_FIELD_WS}+host${HOST_FIELD_WS}*name${HOST_FIELD_WS}+|host${HOST_FIELD_WS}*name(?:${HOST_FIELD_WS}*[:=]${HOST_FIELD_WS}*|${HOST_FIELD_WS}+)|host${HOST_FIELD_WS}*:${HOST_FIELD_WS}*)`;
const REDACTABLE_HOST_DELIMITER_CHARS = "\\s'\"<>(){},;/";
const REDACTABLE_HOST_FIELD_RE = new RegExp(
  `(${REDACTABLE_HOST_FIELD_LABEL_PATTERN})(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "gi",
);
export const TRAILING_REDACTABLE_HOST_FIELD_RE = new RegExp(
  `(${REDACTABLE_HOST_FIELD_LABEL_PATTERN})(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
export const FULL_REDACTABLE_HOST_FIELD_RE = new RegExp(
  `^(${REDACTABLE_HOST_FIELD_LABEL_PATTERN})(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)$`,
  "i",
);
export const TRAILING_BARE_HOST_PROSE_WS_RE = new RegExp(
  `\\b(host${HOST_FIELD_WS}*:${HOST_FIELD_WS}*)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)(${HOST_FIELD_WS}+)$`,
  "i",
);
export const FULL_BARE_HOST_PROSE_WS_RE = new RegExp(
  `^(host${HOST_FIELD_WS}*:${HOST_FIELD_WS}*)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)(${HOST_FIELD_WS}+)$`,
  "i",
);
export const TRAILING_PARTIAL_HOST_FIELD_LABEL_RE = new RegExp(
  `\\b(?:r(?:e(?:s(?:o(?:l(?:v(?:e(?:${HOST_FIELD_WS}+(?:h(?:o(?:s(?:t(?:${HOST_FIELD_WS}*(?:n(?:a(?:m(?:e)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?|h(?:o(?:s(?:t(?:${HOST_FIELD_WS}*(?:n(?:a(?:m(?:e)?)?)?)?)?)?)?)?)$`,
  "i",
);
export const REDACTABLE_HOST_DELIMITER_RE = new RegExp(`[${REDACTABLE_HOST_DELIMITER_CHARS}]`);

const HOST_FIELD_PREFIX_CHARS = new Set([":", "=", "[", "]"]);
const CONSERVATIVE_SINGLE_LABEL_PROSE_TOKENS = new Set([
  "are",
  "cannot",
  "connection",
  "down",
  "empty",
  "error",
  "failed",
  "invalid",
  "is",
  "lookup",
  "mismatch",
  "missing",
  "no",
  "none",
  "not",
  "ready",
  "refused",
  "required",
  "resolution",
  "status",
  "timed",
  "timeout",
  "unknown",
  "unreachable",
  "was",
]);

export function isConservativeProseToken(value: string): boolean {
  return CONSERVATIVE_SINGLE_LABEL_PROSE_TOKENS.has(value.toLowerCase());
}

export function isHostFieldPrefixChar(ch: string): boolean {
  return HOST_FIELD_PREFIX_CHARS.has(ch);
}

export function isOffsetAtLineStart(
  text: string,
  offset: number,
  startAtLineStart: boolean,
): boolean {
  let idx = offset - 1;
  while (idx >= 0) {
    const ch = text[idx];
    if (ch === "\n" || ch === "\r") {
      return true;
    }
    if (ch !== " " && ch !== "\t") {
      return false;
    }
    idx -= 1;
  }
  return startAtLineStart;
}

export function isOffsetAfterFieldPrefix(
  text: string,
  offset: number,
  startAfterFieldPrefix: boolean,
): boolean {
  let idx = offset - 1;
  while (idx >= 0) {
    const ch = text[idx];
    if (ch === "\n" || ch === "\r") {
      return false;
    }
    if (ch !== " " && ch !== "\t") {
      return HOST_FIELD_PREFIX_CHARS.has(ch);
    }
    idx -= 1;
  }
  return startAfterFieldPrefix;
}

function isFollowedByLineEndOrColon(
  text: string,
  endOffset: number,
  hasTrailingBoundary: boolean,
): boolean {
  if (hasTrailingBoundary) {
    return true;
  }
  let idx = endOffset;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === "\n" || ch === "\r" || ch === ":" || ch === "]") {
      return true;
    }
    if (ch !== " " && ch !== "\t") {
      return false;
    }
    idx += 1;
  }
  return true;
}

function shouldRedactHostFieldValue(
  label: string,
  openQuote: string,
  value: string,
  atLineStart: boolean,
  afterExplicitFieldPrefix: boolean,
  followedByLineEndOrColon: boolean,
): boolean {
  if (openQuote.length > 0) {
    return true;
  }
  if (/^resolve[ \t]/i.test(label)) {
    return true;
  }
  if (/^host[ \t]*name[ \t]*[:=]/i.test(label)) {
    return true;
  }
  if (/^host[ \t]*:/i.test(label)) {
    if (
      atLineStart ||
      (afterExplicitFieldPrefix && (!isConservativeProseToken(value) || followedByLineEndOrColon))
    ) {
      return true;
    }
  }
  if (/^host[ \t]*name[ \t]+$/i.test(label)) {
    if (atLineStart || afterExplicitFieldPrefix) {
      return true;
    }
  }
  return value.includes(".") || value.includes(":");
}

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isHorizontalWs(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function splitHostValueSuffix(rawValue: string): {
  hostValue: string;
  trailingBracket: string;
  trailingColon: string;
} {
  let hostValue = rawValue;
  let trailingColon = "";
  if (hostValue.endsWith(":") && !hostValue.endsWith("::")) {
    hostValue = hostValue.slice(0, -1);
    trailingColon = ":";
  }
  let trailingBracket = "";
  if (!hostValue.startsWith("[") && hostValue.endsWith("]")) {
    hostValue = hostValue.slice(0, -1);
    trailingBracket = "]";
  }
  return { hostValue, trailingBracket, trailingColon };
}

export function advanceCommittedHostLabelState(
  prevState: CommittedHostLabelState,
  text: string,
  prevAtLineStart: boolean,
  prevAfterFieldPrefix: boolean,
  prevEndedInWordChar: boolean,
): CommittedHostLabelState {
  if (text.length === 0) {
    return prevState;
  }

  let state = prevState;
  let atLineStart = prevAtLineStart;
  let afterFieldPrefix = prevAfterFieldPrefix;
  let endedInWordChar = prevEndedInWordChar;

  let idx = 0;
  while (idx < text.length) {
    const ch = text[idx];
    if (isHorizontalWs(ch)) {
      while (idx < text.length && isHorizontalWs(text[idx])) {
        idx += 1;
      }
      endedInWordChar = false;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      state = NO_COMMITTED_HOST_LABEL_STATE;
      atLineStart = true;
      afterFieldPrefix = false;
      endedInWordChar = false;
      idx += 1;
      continue;
    }

    if (ch === ":" || ch === "=") {
      if (ch === ":" && state.kind === "after_host_ws") {
        state = {
          kind: "expect_bare_host_value",
          atLineStart: state.atLineStart,
          afterFieldPrefix: state.afterFieldPrefix,
        };
      } else if (state.kind === "after_hostname_ws") {
        state = { kind: "expect_host_unconditional" };
      } else {
        state = NO_COMMITTED_HOST_LABEL_STATE;
      }
      atLineStart = false;
      afterFieldPrefix = true;
      endedInWordChar = false;
      idx += 1;
      continue;
    }

    if (isWordChar(ch)) {
      const wordStart = idx;
      while (idx < text.length && isWordChar(text[idx])) {
        idx += 1;
      }
      const word = text.slice(wordStart, idx).toLowerCase();
      const nextCh = text[idx];
      const hasFollowingWs = nextCh !== undefined && isHorizontalWs(nextCh);
      const hasFollowingColon = nextCh === ":";
      const hasFollowingEq = nextCh === "=";
      const wasWordBoundary = !endedInWordChar;

      if (!wasWordBoundary) {
        state = NO_COMMITTED_HOST_LABEL_STATE;
      } else if (state.kind === "after_resolve_ws") {
        if (word === "host" && hasFollowingWs) {
          state = { kind: "after_resolve_host_ws" };
        } else if (word === "hostname" && hasFollowingWs) {
          state = { kind: "expect_host_unconditional" };
        } else if (word === "resolve" && hasFollowingWs) {
          state = { kind: "after_resolve_ws" };
        } else if (word === "host" && hasFollowingColon) {
          state = { kind: "after_host_ws", atLineStart, afterFieldPrefix };
        } else if (word === "hostname" && (hasFollowingColon || hasFollowingEq)) {
          state = { kind: "after_hostname_ws", atLineStart, afterFieldPrefix };
        } else {
          state = NO_COMMITTED_HOST_LABEL_STATE;
        }
      } else if (state.kind === "after_resolve_host_ws") {
        if (word === "name" && hasFollowingWs) {
          state = { kind: "expect_host_unconditional" };
        } else if (word === "resolve" && hasFollowingWs) {
          state = { kind: "after_resolve_ws" };
        } else if (word === "host" && (hasFollowingWs || hasFollowingColon)) {
          state = { kind: "after_host_ws", atLineStart, afterFieldPrefix };
        } else if (word === "hostname" && (hasFollowingWs || hasFollowingColon || hasFollowingEq)) {
          state = { kind: "after_hostname_ws", atLineStart, afterFieldPrefix };
        } else {
          state = NO_COMMITTED_HOST_LABEL_STATE;
        }
      } else if (state.kind === "after_host_ws") {
        if (word === "name" && (hasFollowingWs || hasFollowingColon || hasFollowingEq)) {
          state = {
            kind: "after_hostname_ws",
            atLineStart: state.atLineStart,
            afterFieldPrefix: state.afterFieldPrefix,
          };
        } else if (word === "resolve" && hasFollowingWs) {
          state = { kind: "after_resolve_ws" };
        } else if (word === "host" && (hasFollowingWs || hasFollowingColon)) {
          state = { kind: "after_host_ws", atLineStart, afterFieldPrefix };
        } else if (word === "hostname" && (hasFollowingWs || hasFollowingColon || hasFollowingEq)) {
          state = { kind: "after_hostname_ws", atLineStart, afterFieldPrefix };
        } else {
          state = NO_COMMITTED_HOST_LABEL_STATE;
        }
      } else if (state.kind === "none") {
        if (word === "resolve" && hasFollowingWs) {
          state = { kind: "after_resolve_ws" };
        } else if (word === "host" && (hasFollowingWs || hasFollowingColon)) {
          state = { kind: "after_host_ws", atLineStart, afterFieldPrefix };
        } else if (word === "hostname" && (hasFollowingWs || hasFollowingColon || hasFollowingEq)) {
          state = { kind: "after_hostname_ws", atLineStart, afterFieldPrefix };
        } else {
          state = NO_COMMITTED_HOST_LABEL_STATE;
        }
      } else {
        // Consumed the host value slot for after_hostname_ws / expect_* states.
        state = NO_COMMITTED_HOST_LABEL_STATE;
      }

      atLineStart = false;
      afterFieldPrefix = false;
      endedInWordChar = true;
      continue;
    }

    state = NO_COMMITTED_HOST_LABEL_STATE;
    atLineStart = false;
    afterFieldPrefix = isHostFieldPrefixChar(ch);
    endedInWordChar = false;
    idx += 1;
  }

  return state;
}

const ONLY_HORIZONTAL_WS_RE = /^[ \t]+$/;
const CONTINUATION_AFTER_RESOLVE_VALUE_RE = new RegExp(
  `^([ \\t]*host[ \\t]*name[ \\t]+)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
const CONTINUATION_AFTER_RESOLVE_PARTIAL_RE =
  /^[ \t]*h(?:o(?:s(?:t(?:[ \t]*(?:n(?:a(?:m(?:e)?)?)?)?)?)?)?)?$/i;
const CONTINUATION_AFTER_RESOLVE_HOST_VALUE_RE = new RegExp(
  `^([ \\t]*name[ \\t]+)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
const CONTINUATION_AFTER_RESOLVE_HOST_PARTIAL_RE = /^[ \t]*n(?:a(?:m(?:e)?)?)?$/i;
const CONTINUATION_AFTER_HOST_VALUE_RE = new RegExp(
  `^([ \\t]*(?:name(?:[ \\t]*[:=][ \\t]*|[ \\t]+)|:[ \\t]*))(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
const CONTINUATION_AFTER_HOST_PARTIAL_RE = /^[ \t]*n(?:a(?:m(?:e[ \t]*)?)?)?$/i;
const CONTINUATION_AFTER_HOSTNAME_ASSIGN_VALUE_RE = new RegExp(
  `^([ \\t]*[:=][ \\t]*)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
const CONTINUATION_DIRECT_VALUE_RE = new RegExp(
  `^([ \\t]*)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]*)$`,
  "i",
);
const CONTINUATION_BARE_HOST_PROSE_WS_RE = new RegExp(
  `^([ \\t]*)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)([ \\t]+)$`,
  "i",
);

const LEADING_AFTER_RESOLVE_RE = new RegExp(
  `^([ \\t]*host[ \\t]*name[ \\t]+)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "i",
);
const LEADING_AFTER_RESOLVE_HOST_RE = new RegExp(
  `^([ \\t]*name[ \\t]+)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "i",
);
const LEADING_AFTER_HOST_RE = new RegExp(
  `^([ \\t]*(?:name(?:[ \\t]*[:=][ \\t]*|[ \\t]+)|:[ \\t]*))(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "i",
);
const LEADING_AFTER_HOSTNAME_ASSIGN_RE = new RegExp(
  `^([ \\t]*[:=][ \\t]*)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "i",
);
const LEADING_DIRECT_VALUE_RE = new RegExp(
  `^([ \\t]*)(['"]?)([^${REDACTABLE_HOST_DELIMITER_CHARS}]+)`,
  "i",
);

export type PendingHostLabelContinuation =
  | { kind: "whitespace" }
  | { kind: "value"; labelPart: string; openQuote: string; value: string }
  | { kind: "bare_host_prose_ws" }
  | { kind: "partial_label"; splitBeforePartial: number };

function findTrailingPartialWordOffset(text: string): number {
  let idx = text.length;
  while (idx > 0 && isWordChar(text[idx - 1])) {
    idx -= 1;
  }
  return idx;
}

export function matchPendingHostLabelContinuation(
  text: string,
  state: CommittedHostLabelState,
): PendingHostLabelContinuation | null {
  if (state.kind === "none" || text.length === 0) {
    return null;
  }
  if (ONLY_HORIZONTAL_WS_RE.test(text)) {
    return { kind: "whitespace" };
  }

  switch (state.kind) {
    case "after_resolve_ws": {
      const valueMatch = CONTINUATION_AFTER_RESOLVE_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      if (CONTINUATION_AFTER_RESOLVE_PARTIAL_RE.test(text)) {
        return {
          kind: "partial_label",
          splitBeforePartial: findTrailingPartialWordOffset(text),
        };
      }
      return null;
    }
    case "after_resolve_host_ws": {
      const valueMatch = CONTINUATION_AFTER_RESOLVE_HOST_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      if (CONTINUATION_AFTER_RESOLVE_HOST_PARTIAL_RE.test(text)) {
        return {
          kind: "partial_label",
          splitBeforePartial: findTrailingPartialWordOffset(text),
        };
      }
      return null;
    }
    case "after_host_ws": {
      const valueMatch = CONTINUATION_AFTER_HOST_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      if (CONTINUATION_AFTER_HOST_PARTIAL_RE.test(text)) {
        return {
          kind: "partial_label",
          splitBeforePartial: findTrailingPartialWordOffset(text),
        };
      }
      return null;
    }
    case "after_hostname_ws": {
      const assignMatch = CONTINUATION_AFTER_HOSTNAME_ASSIGN_VALUE_RE.exec(text);
      if (assignMatch) {
        return {
          kind: "value",
          labelPart: assignMatch[1] ?? "",
          openQuote: assignMatch[2] ?? "",
          value: assignMatch[3] ?? "",
        };
      }
      const valueMatch = CONTINUATION_DIRECT_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      return null;
    }
    case "expect_host_unconditional": {
      const valueMatch = CONTINUATION_DIRECT_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      return null;
    }
    case "expect_bare_host_value": {
      const valueMatch = CONTINUATION_DIRECT_VALUE_RE.exec(text);
      if (valueMatch) {
        return {
          kind: "value",
          labelPart: valueMatch[1] ?? "",
          openQuote: valueMatch[2] ?? "",
          value: valueMatch[3] ?? "",
        };
      }
      if (!state.atLineStart && state.afterFieldPrefix) {
        const proseWsMatch = CONTINUATION_BARE_HOST_PROSE_WS_RE.exec(text);
        if (proseWsMatch && isConservativeProseToken(proseWsMatch[2] ?? "")) {
          return { kind: "bare_host_prose_ws" };
        }
      }
      return null;
    }
  }
}

export function isFullPendingHostLabelContinuation(
  text: string,
  state: CommittedHostLabelState,
): boolean {
  const match = matchPendingHostLabelContinuation(text, state);
  if (!match) {
    return false;
  }
  if (match.kind === "value") {
    return match.value.length > 0;
  }
  return match.kind === "bare_host_prose_ws";
}

function redactLeadingCommittedHostLabelContinuation(
  text: string,
  state: CommittedHostLabelState,
): { prefix: string; rest: string } | null {
  if (state.kind === "none" || text.length === 0) {
    return null;
  }

  let match: RegExpExecArray | null = null;
  let syntheticLabel = "";
  let atLineStart = false;
  let afterFieldPrefix = false;

  switch (state.kind) {
    case "after_resolve_ws":
      match = LEADING_AFTER_RESOLVE_RE.exec(text);
      syntheticLabel = "resolve hostname ";
      break;
    case "after_resolve_host_ws":
      match = LEADING_AFTER_RESOLVE_HOST_RE.exec(text);
      syntheticLabel = "resolve hostname ";
      break;
    case "after_host_ws": {
      match = LEADING_AFTER_HOST_RE.exec(text);
      if (match) {
        const continuationLabel = (match[1] ?? "").trimStart();
        syntheticLabel = continuationLabel.startsWith(":")
          ? `host${continuationLabel}`
          : `host ${continuationLabel}`;
        atLineStart = state.atLineStart;
        afterFieldPrefix = state.afterFieldPrefix;
      }
      break;
    }
    case "after_hostname_ws": {
      const assignMatch = LEADING_AFTER_HOSTNAME_ASSIGN_RE.exec(text);
      if (assignMatch) {
        match = assignMatch;
        syntheticLabel = "hostname:";
      } else {
        match = LEADING_DIRECT_VALUE_RE.exec(text);
        syntheticLabel = "hostname ";
        atLineStart = state.atLineStart;
        afterFieldPrefix = state.afterFieldPrefix;
      }
      break;
    }
    case "expect_host_unconditional":
      match = LEADING_DIRECT_VALUE_RE.exec(text);
      syntheticLabel = "resolve hostname ";
      break;
    case "expect_bare_host_value":
      match = LEADING_DIRECT_VALUE_RE.exec(text);
      syntheticLabel = "host:";
      atLineStart = state.atLineStart;
      afterFieldPrefix = state.afterFieldPrefix;
      break;
  }

  if (!match) {
    return null;
  }

  const labelPart = match[1] ?? "";
  const openQuote = match[2] ?? "";
  const rawValue = match[3] ?? "";
  const { hostValue, trailingBracket, trailingColon } = splitHostValueSuffix(rawValue);
  const followedByLineEndOrColon = isFollowedByLineEndOrColon(
    text,
    match[0].length,
    trailingColon.length > 0 || trailingBracket.length > 0,
  );
  const rest = text.slice(match[0].length);

  if (
    hostValue.length === 0 ||
    !shouldRedactHostFieldValue(
      syntheticLabel,
      openQuote,
      hostValue,
      atLineStart,
      afterFieldPrefix,
      followedByLineEndOrColon,
    )
  ) {
    return { prefix: match[0], rest };
  }

  return {
    prefix: `${labelPart}${openQuote}<REDACTED_HOST>${trailingBracket}${trailingColon}`,
    rest,
  };
}

export function redactSensitiveText(
  text: string,
  context: RedactContext,
  options: RedactOptions = {},
): string {
  const startAtLineStart = options.atLineStart ?? true;
  const startAfterFieldPrefix = options.afterFieldPrefix ?? false;
  const committedLabelState = options.committedLabelState ?? NO_COMMITTED_HOST_LABEL_STATE;
  // Redact complete http(s) and tcp URLs first so standalone hostname replacements
  // cannot break URL matching and leave alternate paths or query strings behind.
  let sanitized = text.replace(REDACTABLE_URL_RE, (match) =>
    context.streamUrl && match.startsWith(context.streamUrl)
      ? "<REDACTED_STREAM_URL>"
      : "<REDACTED_URL>",
  );

  let leadingPrefix = "";
  let bodyAtLineStart = startAtLineStart;
  let bodyAfterFieldPrefix = startAfterFieldPrefix;
  const leadingContinuation = redactLeadingCommittedHostLabelContinuation(
    sanitized,
    committedLabelState,
  );
  if (leadingContinuation) {
    leadingPrefix = leadingContinuation.prefix;
    sanitized = leadingContinuation.rest;
    bodyAtLineStart = isOffsetAtLineStart(leadingPrefix, leadingPrefix.length, startAtLineStart);
    bodyAfterFieldPrefix = isOffsetAfterFieldPrefix(
      leadingPrefix,
      leadingPrefix.length,
      startAfterFieldPrefix,
    );
  }

  sanitized =
    leadingPrefix +
    sanitized.replace(
      REDACTABLE_HOST_FIELD_RE,
      (match, label: string, openQuote: string, rawValue: string, offset: number, fullText: string) => {
        const { hostValue, trailingBracket, trailingColon } = splitHostValueSuffix(rawValue);
        const atLineStart = isOffsetAtLineStart(fullText, offset, bodyAtLineStart);
        const afterExplicitFieldPrefix = isOffsetAfterFieldPrefix(
          fullText,
          offset,
          bodyAfterFieldPrefix,
        );
        const followedByLineEndOrColon = isFollowedByLineEndOrColon(
          fullText,
          offset + match.length,
          trailingColon.length > 0 || trailingBracket.length > 0,
        );
        if (
          hostValue.length === 0 ||
          !shouldRedactHostFieldValue(
            label,
            openQuote,
            hostValue,
            atLineStart,
            afterExplicitFieldPrefix,
            followedByLineEndOrColon,
          )
        ) {
          return match;
        }
        return `${label}${openQuote}<REDACTED_HOST>${trailingBracket}${trailingColon}`;
      },
    );
  if (context.streamUrl) {
    sanitized = sanitized.replaceAll(context.streamUrl, "<REDACTED_STREAM_URL>");
  }
  if (context.tunerHost) {
    if (context.tunerHost.includes(":")) {
      sanitized = sanitized.replaceAll(`[${context.tunerHost}]`, "<REDACTED_TUNER_HOST>");
    }
    sanitized = sanitized.replaceAll(context.tunerHost, "<REDACTED_TUNER_HOST>");
  }
  return sanitized;
}
