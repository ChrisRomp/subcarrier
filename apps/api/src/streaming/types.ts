import type { Readable } from "node:stream";
import {
  DEFAULT_HLS_VARIANT,
  HDHR_TRANSCODE_PROFILES,
  HLS_VARIANTS,
  isHdhrTranscodeProfile,
  isHlsVariant,
  type HdhrTranscodeProfile,
  type HlsVariant,
} from "../sessions/types.js";

export {
  DEFAULT_HLS_VARIANT,
  HDHR_TRANSCODE_PROFILES,
  HLS_VARIANTS,
  isHdhrTranscodeProfile,
  isHlsVariant,
  type HdhrTranscodeProfile,
  type HlsVariant,
};

export const TRANSCODE_PROFILES = HDHR_TRANSCODE_PROFILES;

export type TranscodeProfile = HdhrTranscodeProfile;

export const TRANSCODE_HW_ACCEL_MODES = ["cpu", "auto", "vaapi", "qsv", "nvenc"] as const;
export type TranscodeHwAccelMode = (typeof TRANSCODE_HW_ACCEL_MODES)[number];

export type ResolvedTranscodeBackend = "cpu" | "vaapi" | "qsv" | "nvenc";

export const TRANSCODE_HW_FALLBACK_POLICIES = ["cpu", "fail"] as const;
export type TranscodeHwFallbackPolicy = (typeof TRANSCODE_HW_FALLBACK_POLICIES)[number];

export const DEFAULT_TRANSCODE_HW_DEVICE = "/dev/dri/renderD128";

const SAFE_HW_DEVICE_PATH_RE = /^\/dev(?:\/[A-Za-z0-9._-]+)+$/;

export function isValidHwDevicePath(raw: string): boolean {
  if (!SAFE_HW_DEVICE_PATH_RE.test(raw)) {
    return false;
  }
  const segments = raw.slice("/dev/".length).split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function resolveDefaultHwFallback(
  mode: TranscodeHwAccelMode,
): TranscodeHwFallbackPolicy {
  return mode === "cpu" || mode === "auto" ? "cpu" : "fail";
}

export type VaapiRateControlMode = "vbr" | "cqp";

export type TranscodeProbeFailureReason =
  | "device_unavailable"
  | "encoder_unavailable"
  | "probe_failed";

export interface VaapiResolvedOptions {
  readonly lowPower: boolean;
  readonly rateControl: VaapiRateControlMode;
}

export interface QsvResolvedOptions {
  readonly lowPower: boolean;
  readonly hwDecode?: boolean;
}

export interface ResolvedTranscodeProfile {
  readonly requested: TranscodeHwAccelMode;
  readonly active: ResolvedTranscodeBackend;
  readonly fallbackPolicy: TranscodeHwFallbackPolicy;
  readonly fallbackActive: boolean;
  readonly ready: boolean;
  readonly devicePath?: string;
  readonly vaapi?: VaapiResolvedOptions;
  readonly qsv?: QsvResolvedOptions;
  readonly reason?: TranscodeProbeFailureReason;
  /** Redacted diagnostic summary for server logs only; never expose in HTTP JSON. */
  readonly diagnostic?: string;
}

export interface PublicTranscodeStatus {
  readonly requested: TranscodeHwAccelMode;
  readonly active: ResolvedTranscodeBackend;
  readonly fallbackActive: boolean;
}

export function toPublicTranscodeStatus(
  profile: ResolvedTranscodeProfile,
): PublicTranscodeStatus {
  return {
    requested: profile.requested,
    active: profile.active,
    fallbackActive: profile.fallbackActive,
  };
}

export const DEFAULT_CPU_TRANSCODE_PROFILE: ResolvedTranscodeProfile = Object.freeze({
  requested: "cpu",
  active: "cpu",
  fallbackPolicy: "cpu",
  fallbackActive: false,
  ready: true,
});

export type StreamState = "starting" | "running" | "stopping" | "stopped" | "failed";

export interface StartStreamRequest {
  leaseId: string;
  tunerId: string;
  channel: string;
  transcodeProfile?: TranscodeProfile | null;
  variants?: readonly HlsVariant[];
}

export interface RetuneStreamRequest extends StartStreamRequest {
  expectedGenerationId?: string;
}

export interface StreamStatus {
  leaseId: string;
  generationId: string;
  tunerId: string;
  channel: string;
  transcodeProfile: TranscodeProfile | null;
  state: StreamState;
  generationDir: string;
  masterPlaylistPath: string;
  variants: readonly HlsVariant[];
  pid: number | null;
  startedAtMs: number;
  readyAtMs: number | null;
  stderrTail: string;
}

export interface ChildProcessLike {
  pid?: number;
  readonly killed: boolean;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (err: Error) => void): this;
  off(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: "error", listener: (err: Error) => void): this;
}

export interface SpawnOptionsLike {
  stdio: ["ignore", "ignore", "pipe"];
  shell: false;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsLike,
) => ChildProcessLike;

export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export interface FsHelpers {
  lstat(dirPath: string): Promise<{ uid: number; mode: number; isDirectory(): boolean }>;
  mkdir(dirPath: string, options: { recursive: false; mode: number }): Promise<void>;
  readFile(filePath: string, encoding: "utf8"): Promise<string>;
  stat(filePath: string): Promise<{ size: number; isFile(): boolean }>;
  rm(targetPath: string, options: { recursive: true; force: true }): Promise<void>;
}

export interface StreamLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface UnexpectedStreamExitEvent {
  leaseId: string;
  generationId: string;
  tunerId: string;
  channel: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ConfirmedStreamStopEvent {
  leaseId: string;
  generationId: string;
  tunerId: string;
  channel: string;
}

export interface FfmpegHlsManagerOptions {
  tunerBaseUrl: string;
  ffmpegPath?: string;
  hlsOutputRoot?: string;
  defaultTranscodeProfile?: TranscodeProfile | null;
  transcodeProfile?: ResolvedTranscodeProfile;
  resolveTranscodeProfile?: (signal?: AbortSignal) => Promise<ResolvedTranscodeProfile>;
  readinessTimeoutMs?: number;
  readinessPollIntervalMs?: number;
  stopGraceMs?: number;
  cleanupGraceMs?: number;
  maxStderrBytes?: number;
  spawn?: SpawnFn;
  clock?: Clock;
  fs?: FsHelpers;
  logger?: StreamLogger;
  randomHex?: () => string;
  onUnexpectedExit?: (event: UnexpectedStreamExitEvent) => void | Promise<void>;
  onConfirmedStop?: (event: ConfirmedStreamStopEvent) => void | Promise<void>;
}

export class StreamValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamValidationError";
  }
}

export class StreamConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamConflictError";
  }
}

export class StreamNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamNotFoundError";
  }
}

export class StreamReadinessError extends Error {
  readonly stderrTail: string;

  constructor(message: string, stderrTail = "") {
    super(message);
    this.name = "StreamReadinessError";
    this.stderrTail = stderrTail;
  }
}

export class StreamStopError extends Error {
  readonly pid: number | null;

  constructor(message: string, pid: number | null = null) {
    super(message);
    this.name = "StreamStopError";
    this.pid = pid;
  }
}

export class TranscodeUnavailableError extends Error {
  readonly requested: TranscodeHwAccelMode;
  readonly reason: TranscodeProbeFailureReason;

  constructor(
    message: string,
    requested: TranscodeHwAccelMode = "auto",
    reason: TranscodeProbeFailureReason = "probe_failed",
  ) {
    super(message);
    this.name = "TranscodeUnavailableError";
    this.requested = requested;
    this.reason = reason;
  }
}
