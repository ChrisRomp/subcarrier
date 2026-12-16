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
  mkdir(dirPath: string, options: { recursive: true; mode?: number }): Promise<void>;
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
