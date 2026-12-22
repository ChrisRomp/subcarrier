import { spawn as nodeSpawn } from "node:child_process";
import { lstat, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_HLS_OUTPUT_ROOT,
  buildFfmpegHlsArgs,
  buildTunerStreamUrl,
  createGenerationId,
  redactSensitiveText,
  resolveGenerationDir,
  validateHlsVariants,
  validateLeaseId,
  validateTranscodeProfile,
  validateTunerId,
} from "./ffmpeg-command.js";
import { checkGenerationReady } from "./readiness.js";
import { BoundedStderrBuffer, DEFAULT_MAX_STDERR_BYTES } from "./stderr-buffer.js";
import {
  DEFAULT_CPU_TRANSCODE_PROFILE,
  StreamConflictError,
  StreamNotFoundError,
  StreamReadinessError,
  StreamStopError,
  StreamValidationError,
  TranscodeUnavailableError,
  type ChildProcessLike,
  type Clock,
  type ConfirmedStreamStopEvent,
  type FfmpegHlsManagerOptions,
  type FsHelpers,
  type HlsVariant,
  type ResolvedTranscodeBackend,
  type ResolvedTranscodeProfile,
  type RetuneStreamRequest,
  type SpawnFn,
  type StartStreamRequest,
  type StreamLogger,
  type StreamState,
  type StreamStatus,
  type TimerHandle,
  type TranscodeProfile,
  type UnexpectedStreamExitEvent,
} from "./types.js";

const DEFAULT_FFMPEG_PATH = "ffmpeg";
const DEFAULT_READINESS_TIMEOUT_MS = 15_000;
const DEFAULT_READINESS_POLL_INTERVAL_MS = 100;
const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_SIGKILL_TIMEOUT_MS = 1_000;
const DEFAULT_LINGERING_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_MAX_LINGERING_RETRY_INTERVAL_MS = 60_000;
const DEFAULT_CLEANUP_GRACE_MS = 15_000;

const defaultSpawn: SpawnFn = (command, args, options) =>
  nodeSpawn(command, [...args], {
    stdio: options.stdio,
    shell: false,
  }) as unknown as ChildProcessLike;

const defaultClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const defaultFs: FsHelpers = {
  lstat: (dirPath) => lstat(dirPath),
  mkdir: (dirPath, options) => mkdir(dirPath, options),
  readFile: (filePath, encoding) => readFile(filePath, encoding),
  stat: (filePath) => stat(filePath),
  rm: (targetPath, options) => rm(targetPath, options),
};

const PRIVATE_DIRECTORY = { recursive: false, mode: 0o700 } as const;

async function inspectDirectory(fs: FsHelpers, dir: string, createIfMissing: boolean) {
  try {
    return await fs.lstat(dir);
  } catch (err) {
    if (!createIfMissing || (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  try {
    await fs.mkdir(dir, PRIVATE_DIRECTORY);
  } catch (err) {
    // Another start may have created it. Never assume who won the race.
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return fs.lstat(dir);
}

async function checkOutputPath(
  fs: FsHelpers,
  root: string,
  operation: { action: "allocate" } | { action: "cleanup"; generationDir: string },
): Promise<void> {
  const uid = process.geteuid?.();
  if (uid === undefined) {
    throw new StreamValidationError("Cannot verify HLS output directory ownership.");
  }

  // Check parents before descending. A sticky shared parent (e.g. /tmp) protects
  // its entries only if both the parent and the next component have trusted owners.
  const directories: string[] = [];
  for (let dir = root; ; dir = path.dirname(dir)) {
    directories.push(dir);
    if (dir === path.dirname(dir)) break;
  }
  directories.reverse();
  if (operation.action === "cleanup") {
    const { generationDir } = operation;
    if (resolveGenerationDir(root, path.basename(generationDir)) !== generationDir) {
      throw new StreamValidationError("Invalid HLS cleanup target.");
    }
    directories.push(generationDir);
  }
  for (const dir of directories) {
    const info = await inspectDirectory(fs, dir, operation.action === "allocate");
    const requirePrivate =
      dir === root || (operation.action === "cleanup" && dir === operation.generationDir);
    const trusted = requirePrivate
      ? info.uid === uid && (info.mode & 0o777) === 0o700
      : (info.uid === 0 || info.uid === uid) &&
        ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0);
    if (!info.isDirectory() || !trusted) {
      throw new StreamValidationError("Unsafe HLS output directory or ancestor.");
    }
  }
}

const noopLogger: StreamLogger = {
  info() {},
  warn() {},
  error() {},
};

interface ActiveGeneration {
  leaseId: string;
  generationId: string;
  tunerId: string;
  channel: string;
  transcodeProfile: TranscodeProfile | null;
  hwBackend: ResolvedTranscodeBackend;
  fallbackActive: boolean;
  variants: readonly HlsVariant[];
  state: StreamState;
  generationDir: string;
  masterPlaylistPath: string;
  child: ChildProcessLike;
  stderrBuffer: BoundedStderrBuffer;
  startedAtMs: number;
  readyAtMs: number | null;
  stopping: boolean;
  redactContext: { streamUrl: string; tunerHost: string };
  abortReadiness?: () => void;
}

interface PendingCleanup {
  dirPath: string;
  timer: TimerHandle;
}

interface LingeringWatcher {
  onExit: () => void;
  onError: (err: Error) => void;
  retryTimer: TimerHandle | null;
  retryAttempts: number;
  retryInFlight: boolean;
}

function assertPositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new StreamValidationError(`${name} must be a positive integer.`);
  }
  return value;
}

function assertNonNegativeInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new StreamValidationError(`${name} must be a non-negative integer.`);
  }
  return value;
}

const FALLBACK_HLS_CAPABILITY_URL_RE = /(^|[\s"'=(])\/hls\/[^/\s"'?]+\/[^/\s"'?]+/g;
const FALLBACK_GENERATION_PATH_RE =
  /[^\s"'=:;,()]*[/\\]gen-[A-Za-z0-9_-]+(?:[/\\][^\s"'=:;,()]*)?/g;
const FALLBACK_GENERATION_ID_RE = /\bgen-[A-Za-z0-9_-]+\b/g;

function redactFallbackDiagnostic(text: string, leaseId: string): string {
  let sanitized = text
    .replace(FALLBACK_HLS_CAPABILITY_URL_RE, "$1/hls/<REDACTED_LEASE>/<REDACTED_GENERATION>")
    .replace(FALLBACK_GENERATION_PATH_RE, "<REDACTED_GENERATION_PATH>")
    .replace(FALLBACK_GENERATION_ID_RE, "<REDACTED_GENERATION_ID>");
  if (leaseId.length > 0) {
    sanitized = sanitized.replaceAll(leaseId, "<REDACTED_LEASE_ID>");
  }
  return sanitized;
}

export class FfmpegHlsManager {
  private readonly tunerBaseUrl: string;
  private readonly ffmpegPath: string;
  private readonly hlsOutputRoot: string;
  private readonly defaultTranscodeProfile: TranscodeProfile | null;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollIntervalMs: number;
  private readonly stopGraceMs: number;
  private readonly cleanupGraceMs: number;
  private readonly maxStderrBytes: number;
  private readonly spawnFn: SpawnFn;
  private readonly clock: Clock;
  private readonly fsHelpers: FsHelpers;
  private readonly logger: StreamLogger;
  private readonly randomHex?: () => string;
  private readonly onUnexpectedExit?: (event: UnexpectedStreamExitEvent) => void | Promise<void>;
  private readonly onConfirmedStop?: (event: ConfirmedStreamStopEvent) => void | Promise<void>;
  private readonly resolveTranscodeProfileFn?: (
    signal?: AbortSignal,
  ) => Promise<ResolvedTranscodeProfile>;
  private resolvedTranscodeProfile: ResolvedTranscodeProfile | null;
  private transcodeProfilePromise: Promise<ResolvedTranscodeProfile> | null = null;
  private transcodeProbeAbortController: AbortController | null = null;

  private readonly activeLeases = new Map<string, ActiveGeneration>();
  private readonly retiredGenerations = new Map<string, ActiveGeneration>();
  private readonly startingGenerations = new Set<ActiveGeneration>();
  private readonly stoppingGenerations = new Set<ActiveGeneration>();
  private readonly lingeringWatchers = new Map<ActiveGeneration, LingeringWatcher>();
  private readonly sigkillEscalated = new WeakSet<ChildProcessLike>();
  private readonly inFlightLeases = new Set<string>();
  private readonly inFlightTuners = new Set<string>();
  private readonly pendingCleanups = new Set<PendingCleanup>();
  private shuttingDown = false;
  private generationSeq = 0;

  constructor(options: FfmpegHlsManagerOptions) {
    this.tunerBaseUrl = options.tunerBaseUrl;
    this.ffmpegPath = (options.ffmpegPath ?? DEFAULT_FFMPEG_PATH).trim();
    if (!this.ffmpegPath) {
      throw new StreamValidationError("ffmpegPath must not be empty.");
    }
    this.hlsOutputRoot = path.resolve(options.hlsOutputRoot ?? DEFAULT_HLS_OUTPUT_ROOT);
    this.defaultTranscodeProfile = validateTranscodeProfile(options.defaultTranscodeProfile);
    this.readinessTimeoutMs = assertPositiveInt(
      "readinessTimeoutMs",
      options.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
    );
    this.readinessPollIntervalMs = assertPositiveInt(
      "readinessPollIntervalMs",
      options.readinessPollIntervalMs ?? DEFAULT_READINESS_POLL_INTERVAL_MS,
    );
    this.stopGraceMs = assertPositiveInt(
      "stopGraceMs",
      options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
    );
    this.cleanupGraceMs = assertNonNegativeInt(
      "cleanupGraceMs",
      options.cleanupGraceMs ?? DEFAULT_CLEANUP_GRACE_MS,
    );
    this.maxStderrBytes = assertPositiveInt(
      "maxStderrBytes",
      options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES,
    );

    this.spawnFn = options.spawn ?? defaultSpawn;
    this.clock = options.clock ?? defaultClock;
    this.fsHelpers = options.fs ?? defaultFs;
    this.logger = options.logger ?? noopLogger;
    this.randomHex = options.randomHex;
    this.onUnexpectedExit = options.onUnexpectedExit;
    this.onConfirmedStop = options.onConfirmedStop;
    this.resolveTranscodeProfileFn = options.resolveTranscodeProfile;
    this.resolvedTranscodeProfile =
      options.transcodeProfile ??
      (options.resolveTranscodeProfile ? null : DEFAULT_CPU_TRANSCODE_PROFILE);

    // Eagerly validate tunerBaseUrl format at construction time.
    buildTunerStreamUrl({
      tunerBaseUrl: this.tunerBaseUrl,
      tunerId: "tuner0",
      channel: "1",
      transcodeProfile: this.defaultTranscodeProfile,
    });
  }

  getTranscodeProfile(): ResolvedTranscodeProfile | null {
    const base = this.resolvedTranscodeProfile;
    if (base === null) {
      return null;
    }
    if (base.active === "cpu" || this.activeLeases.size === 0) {
      return base;
    }
    const activeGenerations = [...this.activeLeases.values()];
    const anyFallback = activeGenerations.some((record) => record.fallbackActive);
    if (!anyFallback) {
      return base;
    }
    const allCpu = activeGenerations.every((record) => record.hwBackend === "cpu");
    if (allCpu) {
      return {
        requested: base.requested,
        active: "cpu",
        fallbackPolicy: base.fallbackPolicy,
        fallbackActive: true,
        ready: base.ready,
        ...(base.devicePath !== undefined ? { devicePath: base.devicePath } : {}),
        ...(base.reason !== undefined ? { reason: base.reason } : {}),
      };
    }
    return {
      ...base,
      fallbackActive: true,
    };
  }

  async ensureTranscodeProfile(): Promise<ResolvedTranscodeProfile> {
    if (this.resolvedTranscodeProfile !== null) {
      return this.resolvedTranscodeProfile;
    }
    if (!this.resolveTranscodeProfileFn) {
      this.resolvedTranscodeProfile = DEFAULT_CPU_TRANSCODE_PROFILE;
      return this.resolvedTranscodeProfile;
    }
    if (this.shuttingDown) {
      throw new StreamConflictError("Stream manager is shutting down.");
    }
    if (!this.transcodeProfilePromise) {
      const abortController = new AbortController();
      this.transcodeProbeAbortController = abortController;
      this.transcodeProfilePromise = this.resolveTranscodeProfileFn(abortController.signal)
        .then((profile) => {
          if (this.transcodeProbeAbortController === abortController) {
            this.transcodeProbeAbortController = null;
          }
          if (this.shuttingDown || abortController.signal.aborted) {
            this.transcodeProfilePromise = null;
            throw new StreamConflictError("Stream manager is shutting down.");
          }
          this.resolvedTranscodeProfile = profile;
          return profile;
        })
        .catch((err) => {
          if (this.transcodeProbeAbortController === abortController) {
            this.transcodeProbeAbortController = null;
          }
          this.transcodeProfilePromise = null;
          throw err;
        });
    }
    return this.transcodeProfilePromise;
  }

  async start(request: StartStreamRequest): Promise<StreamStatus> {
    if (this.shuttingDown) {
      throw new StreamConflictError("Stream manager is shutting down.");
    }
    const leaseId = validateLeaseId(request.leaseId);
    const tunerId = validateTunerId(request.tunerId);
    if (this.inFlightLeases.has(leaseId)) {
      throw new StreamConflictError(`Stream operation already in progress for lease "${leaseId}".`);
    }
    if (this.activeLeases.has(leaseId)) {
      throw new StreamConflictError(`Stream is already active for lease "${leaseId}".`);
    }
    if (this.isTunerBusy(tunerId)) {
      throw new StreamConflictError(`Tuner "${tunerId}" already has an active or starting stream.`);
    }

    this.inFlightLeases.add(leaseId);
    this.inFlightTuners.add(tunerId);
    try {
      const generation = await this.launchGeneration(leaseId, request);
      return this.toStatus(generation);
    } finally {
      this.inFlightLeases.delete(leaseId);
      this.inFlightTuners.delete(tunerId);
    }
  }

  async retune(request: RetuneStreamRequest): Promise<StreamStatus> {
    if (this.shuttingDown) {
      throw new StreamConflictError("Stream manager is shutting down.");
    }
    const leaseId = validateLeaseId(request.leaseId);
    const tunerId = validateTunerId(request.tunerId);
    if (this.inFlightLeases.has(leaseId)) {
      throw new StreamConflictError(`Stream operation already in progress for lease "${leaseId}".`);
    }
    const previous = this.activeLeases.get(leaseId);
    if (!previous) {
      throw new StreamNotFoundError(`No active stream found for lease "${leaseId}".`);
    }
    if (
      request.expectedGenerationId !== undefined &&
      previous.generationId !== request.expectedGenerationId
    ) {
      throw new StreamConflictError(
        `Generation mismatch for lease "${leaseId}": expected "${request.expectedGenerationId}", active is "${previous.generationId}".`,
      );
    }
    if (tunerId !== previous.tunerId) {
      throw new StreamConflictError(
        `Cannot retune lease "${leaseId}" from tuner "${previous.tunerId}" to "${tunerId}"; retune is only allowed on the same tuner.`,
      );
    }

    // Validate target channel/profile/variants before stopping the currently running generation.
    const effectiveProfile =
      request.transcodeProfile === undefined
        ? this.defaultTranscodeProfile
        : request.transcodeProfile;
    buildTunerStreamUrl({
      tunerBaseUrl: this.tunerBaseUrl,
      tunerId,
      channel: request.channel,
      transcodeProfile: effectiveProfile,
    });
    validateHlsVariants(request.variants);

    this.inFlightLeases.add(leaseId);
    this.inFlightTuners.add(tunerId);
    try {
      // Stop the previous FFmpeg process before launching the replacement on the same tuner.
      this.activeLeases.delete(leaseId);
      previous.stopping = true;
      previous.state = "stopping";
      this.retainRetiredGeneration(previous);
      this.stoppingGenerations.add(previous);
      try {
        await this.stopChildProcess(previous.child);
        this.stoppingGenerations.delete(previous);
      } catch (err) {
        this.retainLingeringStop(previous, err);
        throw err;
      }
      previous.state = "stopped";
      if (this.shuttingDown) {
        this.releaseRetiredGeneration(previous);
        await this.removeDirectorySafe(previous.generationDir);
        throw new StreamConflictError("Stream manager is shutting down.");
      }

      let next: ActiveGeneration;
      try {
        next = await this.launchGeneration(leaseId, request);
      } catch (err) {
        if (this.shuttingDown) {
          this.releaseRetiredGeneration(previous);
          await this.removeDirectorySafe(previous.generationDir);
        } else {
          this.scheduleDirectoryCleanup(previous);
        }
        throw err;
      }

      this.scheduleDirectoryCleanup(previous);

      this.logger.info("stream retuned", {
        leaseId,
        previousGenerationId: previous.generationId,
        generationId: next.generationId,
        tunerId: next.tunerId,
        channel: next.channel,
      });

      return this.toStatus(next);
    } finally {
      this.inFlightLeases.delete(leaseId);
      this.inFlightTuners.delete(tunerId);
    }
  }

  update(request: RetuneStreamRequest): Promise<StreamStatus> {
    return this.retune(request);
  }

  async stop(leaseId: string, expectedGenerationId?: string): Promise<void> {
    const validLeaseId = validateLeaseId(leaseId);
    if (this.inFlightLeases.has(validLeaseId)) {
      throw new StreamConflictError(
        `Stream operation already in progress for lease "${validLeaseId}".`,
      );
    }
    const activeRecord = this.activeLeases.get(validLeaseId);
    const stoppingRecord = [...this.stoppingGenerations].find(
      (candidate) =>
        candidate.leaseId === validLeaseId &&
        (expectedGenerationId === undefined || candidate.generationId === expectedGenerationId),
    );
    const record =
      activeRecord &&
      (expectedGenerationId === undefined || activeRecord.generationId === expectedGenerationId)
        ? activeRecord
        : stoppingRecord;
    if (!record) {
      return;
    }
    const isActive = record === activeRecord;

    this.inFlightLeases.add(validLeaseId);
    this.inFlightTuners.add(record.tunerId);
    try {
      if (isActive) {
        this.activeLeases.delete(validLeaseId);
        record.stopping = true;
        record.state = "stopping";
        this.retainRetiredGeneration(record);
        this.stoppingGenerations.add(record);
      }
      this.cancelLingeringRetryTimer(record);
      try {
        await this.stopChildProcess(record.child);
      } catch (err) {
        this.retainLingeringStop(record, err);
        throw err;
      }

      this.clearLingeringWatcher(record);
      if (this.stoppingGenerations.delete(record)) {
        record.state = "stopped";
        this.scheduleDirectoryCleanup(record);
        this.logger.info("stream stopped", {
          leaseId: validLeaseId,
          generationId: record.generationId,
        });
      }
    } finally {
      this.inFlightLeases.delete(validLeaseId);
      this.inFlightTuners.delete(record.tunerId);
    }
  }

  status(): StreamStatus[];
  status(leaseId: string): StreamStatus | null;
  status(leaseId: string, generationId: string): StreamStatus | null;
  status(leaseId?: string, generationId?: string): StreamStatus | StreamStatus[] | null {
    if (leaseId !== undefined) {
      const active = this.activeLeases.get(leaseId);
      if (generationId !== undefined) {
        if (active && active.generationId === generationId) {
          return this.toStatus(active);
        }
        const retired = this.retiredGenerations.get(this.retiredKey(leaseId, generationId));
        return retired ? this.toStatus(retired) : null;
      }
      return active ? this.toStatus(active) : null;
    }
    return [...this.activeLeases.values()].map((record) => this.toStatus(record));
  }

  getOccupiedTuners(): string[] {
    const occupied = new Set<string>(this.inFlightTuners);
    for (const record of this.activeLeases.values()) {
      occupied.add(record.tunerId);
    }
    for (const record of this.startingGenerations) {
      occupied.add(record.tunerId);
    }
    for (const record of this.stoppingGenerations) {
      occupied.add(record.tunerId);
    }
    return [...occupied];
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;

    const inFlightProbe = this.transcodeProfilePromise;
    if (this.transcodeProbeAbortController) {
      this.transcodeProbeAbortController.abort();
      this.transcodeProbeAbortController = null;
    }

    for (const record of this.lingeringWatchers.keys()) {
      this.cancelLingeringRetryTimer(record);
    }

    const active = [...this.activeLeases.values()];
    this.activeLeases.clear();
    const retired = [...this.retiredGenerations.values()];
    this.retiredGenerations.clear();

    const starting = [...this.startingGenerations];
    this.startingGenerations.clear();

    const stopping = [...this.stoppingGenerations];

    for (const record of starting) {
      record.stopping = true;
      record.abortReadiness?.();
    }

    const stopResults = await Promise.allSettled([
      ...active.map(async (record) => {
        record.stopping = true;
        record.state = "stopping";
        this.stoppingGenerations.add(record);
        try {
          await this.stopChildProcess(record.child);
        } catch (err) {
          this.retainLingeringStop(record, err);
          throw err;
        }
        this.stoppingGenerations.delete(record);
        record.state = "stopped";
        await this.removeDirectorySafe(record.generationDir);
      }),
      ...starting.map(async (record) => {
        record.stopping = true;
        record.state = "stopping";
        this.stoppingGenerations.add(record);
        try {
          await this.stopChildProcess(record.child);
        } catch (err) {
          this.retainLingeringStop(record, err);
          throw err;
        }
        this.stoppingGenerations.delete(record);
        record.state = "stopped";
        await this.removeDirectorySafe(record.generationDir);
      }),
      ...stopping.map(async (record) => {
        try {
          await this.stopChildProcess(record.child);
        } catch (err) {
          this.retainLingeringStop(record, err);
          throw err;
        }
        this.clearLingeringWatcher(record);
        this.stoppingGenerations.delete(record);
        record.state = "stopped";
        await this.removeDirectorySafe(record.generationDir);
      }),
    ]);

    const pending = [...this.pendingCleanups];
    this.pendingCleanups.clear();
    const pendingDirs = new Set(pending.map((entry) => entry.dirPath));
    const stoppingSet = new Set(stopping);
    const unscheduledRetiredDirs = retired
      .filter((record) => !stoppingSet.has(record) && !pendingDirs.has(record.generationDir))
      .map((record) => record.generationDir);

    await Promise.all([
      ...pending.map(async (entry) => {
        this.clock.clearTimeout(entry.timer);
        await this.removeDirectorySafe(entry.dirPath);
      }),
      ...unscheduledRetiredDirs.map(async (dirPath) => {
        await this.removeDirectorySafe(dirPath);
      }),
      ...(inFlightProbe ? [inFlightProbe.catch(() => undefined)] : []),
    ]);

    const firstFailure = stopResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (firstFailure) {
      throw firstFailure.reason;
    }
  }

  private isTunerBusy(tunerId: string): boolean {
    if (this.inFlightTuners.has(tunerId)) {
      return true;
    }
    for (const record of this.activeLeases.values()) {
      if (record.tunerId === tunerId) {
        return true;
      }
    }
    for (const record of this.stoppingGenerations) {
      if (record.tunerId === tunerId) {
        return true;
      }
    }
    return false;
  }

  private hasStoppingGenerationForTuner(tunerId: string): boolean {
    for (const record of this.stoppingGenerations) {
      if (record.tunerId === tunerId) {
        return true;
      }
    }
    return false;
  }

  private async launchGeneration(
    leaseId: string,
    request: StartStreamRequest,
  ): Promise<ActiveGeneration> {
    const resolvedProfile = await this.ensureTranscodeProfile();
    if (!resolvedProfile.ready) {
      throw new TranscodeUnavailableError(
        `Hardware transcoding backend (${resolvedProfile.requested}) is unavailable.`,
        resolvedProfile.requested,
        resolvedProfile.reason ?? "probe_failed",
      );
    }

    let lastError: unknown;
    try {
      return await this.launchGenerationAttempt(leaseId, request, resolvedProfile);
    } catch (err) {
      lastError = err;
    }

    if (
      resolvedProfile.active === "qsv" &&
      resolvedProfile.qsv?.hwDecode !== false &&
      lastError instanceof StreamReadinessError &&
      !this.shuttingDown &&
      !this.hasStoppingGenerationForTuner(request.tunerId)
    ) {
      const qsvSwDecodeProfile: ResolvedTranscodeProfile = {
        ...resolvedProfile,
        qsv: {
          lowPower: resolvedProfile.qsv?.lowPower ?? false,
          hwDecode: false,
        },
      };
      this.logger.warn(
        "qsv hardware decode failed before readiness; retrying with software decode and qsv encoding",
        {
          leaseId,
          tunerId: request.tunerId,
          channel: request.channel,
          error: redactFallbackDiagnostic(lastError.message, leaseId),
          stderrTail: redactFallbackDiagnostic(lastError.stderrTail, leaseId),
        },
      );
      try {
        return await this.launchGenerationAttempt(leaseId, request, qsvSwDecodeProfile);
      } catch (retryErr) {
        lastError = retryErr;
      }
    }

    if (
      resolvedProfile.active === "cpu" ||
      resolvedProfile.fallbackPolicy !== "cpu" ||
      !(lastError instanceof StreamReadinessError) ||
      this.shuttingDown ||
      this.hasStoppingGenerationForTuner(request.tunerId)
    ) {
      throw lastError;
    }

    const cpuFallbackProfile: ResolvedTranscodeProfile = {
      requested: resolvedProfile.requested,
      active: "cpu",
      fallbackPolicy: resolvedProfile.fallbackPolicy,
      fallbackActive: true,
      ready: true,
      devicePath: resolvedProfile.devicePath,
      reason: resolvedProfile.reason,
    };
    this.logger.warn("hardware transcode failed before readiness; retrying with cpu fallback", {
      leaseId,
      tunerId: request.tunerId,
      channel: request.channel,
      failedBackend: resolvedProfile.active,
      error: redactFallbackDiagnostic(lastError.message, leaseId),
      stderrTail: redactFallbackDiagnostic(lastError.stderrTail, leaseId),
    });
    return this.launchGenerationAttempt(leaseId, request, cpuFallbackProfile);
  }

  private async launchGenerationAttempt(
    leaseId: string,
    request: StartStreamRequest,
    resolvedTranscodeProfile: ResolvedTranscodeProfile,
  ): Promise<ActiveGeneration> {
    const effectiveProfile =
      request.transcodeProfile === undefined
        ? this.defaultTranscodeProfile
        : request.transcodeProfile;

    const { streamUrl, tunerHost, transcodeProfile } = buildTunerStreamUrl({
      tunerBaseUrl: this.tunerBaseUrl,
      tunerId: request.tunerId,
      channel: request.channel,
      transcodeProfile: effectiveProfile,
    });
    const variants = validateHlsVariants(request.variants);

    const startedAtMs = this.clock.now();
    this.generationSeq += 1;
    const generationId = createGenerationId({
      nowMs: startedAtMs,
      sequence: this.generationSeq,
      randomHex: this.randomHex?.(),
    });
    const generationDir = resolveGenerationDir(this.hlsOutputRoot, generationId);

    const args = buildFfmpegHlsArgs({
      streamUrl,
      generationDir,
      variants,
      transcodeProfile: resolvedTranscodeProfile,
    });

    await checkOutputPath(this.fsHelpers, this.hlsOutputRoot, { action: "allocate" });
    // A collision must fail outside rollback: we don't own an existing generation.
    await this.fsHelpers.mkdir(generationDir, PRIVATE_DIRECTORY);
    try {
      for (const variant of variants) {
        await this.fsHelpers.mkdir(path.join(generationDir, variant), PRIVATE_DIRECTORY);
      }
      if (this.shuttingDown) {
        throw new StreamConflictError("Stream manager is shutting down.");
      }
    } catch (err) {
      await this.removeDirectorySafe(generationDir);
      throw err;
    }

    const redactContext = { streamUrl, tunerHost };
    const stderrBuffer = new BoundedStderrBuffer(this.maxStderrBytes, redactContext);

    this.logger.info("starting ffmpeg stream generation", {
      leaseId,
      generationId,
      tunerId: request.tunerId,
      channel: request.channel,
      transcodeProfile,
      hwBackend: resolvedTranscodeProfile.active,
      fallbackActive: resolvedTranscodeProfile.fallbackActive,
      variants,
    });

    let child: ChildProcessLike;
    try {
      child = this.spawnFn(this.ffmpegPath, args, {
        stdio: ["ignore", "ignore", "pipe"],
        shell: false,
      });
    } catch (err) {
      await this.removeDirectorySafe(generationDir);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const sanitizedMessage = redactSensitiveText(rawMessage, redactContext);
      throw new StreamReadinessError(`Failed to spawn FFmpeg: ${sanitizedMessage}`);
    }

    child.stderr?.on("data", (chunk: string | Buffer) => {
      stderrBuffer.append(chunk);
    });

    const record: ActiveGeneration = {
      leaseId,
      generationId,
      tunerId: request.tunerId,
      channel: request.channel,
      transcodeProfile,
      hwBackend: resolvedTranscodeProfile.active,
      fallbackActive: resolvedTranscodeProfile.fallbackActive,
      variants,
      state: "starting",
      generationDir,
      masterPlaylistPath: path.join(generationDir, "master.m3u8"),
      child,
      stderrBuffer,
      startedAtMs,
      readyAtMs: null,
      stopping: false,
      redactContext,
    };

    this.startingGenerations.add(record);
    try {
      await this.waitForReadiness(record);
      if (this.shuttingDown || record.stopping) {
        throw new StreamConflictError("Stream manager is shutting down.");
      }
      if (record.child.exitCode !== null || record.child.signalCode !== null) {
        throw this.createExitedAfterReadinessError(record);
      }
      record.state = "running";
      record.readyAtMs = this.clock.now();
      this.activeLeases.set(leaseId, record);
      const detachIfAlreadyExited = this.attachUnexpectedExitHandler(record);
      if (detachIfAlreadyExited) {
        detachIfAlreadyExited();
        this.activeLeases.delete(leaseId);
        throw this.createExitedAfterReadinessError(record);
      }
      this.startingGenerations.delete(record);
      this.logger.info("ffmpeg stream generation ready", {
        leaseId,
        generationId,
        tunerId: record.tunerId,
        channel: record.channel,
        startupMs: record.readyAtMs - record.startedAtMs,
      });
      return record;
    } catch (err) {
      record.stopping = true;
      record.state = "failed";
      this.stoppingGenerations.add(record);
      try {
        await this.stopChildProcess(record.child);
        this.stoppingGenerations.delete(record);
      } catch (stopErr) {
        this.retainLingeringStop(record, stopErr);
        throw err;
      }
      await this.removeDirectorySafe(record.generationDir);
      this.logger.warn("ffmpeg stream generation failed and rolled back", {
        leaseId,
        generationId,
        tunerId: record.tunerId,
        channel: record.channel,
      });
      throw err;
    } finally {
      this.startingGenerations.delete(record);
    }
  }

  private waitForReadiness(record: ActiveGeneration): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let pollTimer: TimerHandle | null = null;
      let timeoutTimer: TimerHandle | null = null;

      const cleanup = () => {
        if (pollTimer !== null) {
          this.clock.clearTimeout(pollTimer);
          pollTimer = null;
        }
        if (timeoutTimer !== null) {
          this.clock.clearTimeout(timeoutTimer);
          timeoutTimer = null;
        }
        record.abortReadiness = undefined;
        record.child.off("exit", onExit);
        record.child.off("error", onError);
      };

      record.abortReadiness = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new StreamConflictError("Stream manager is shutting down."));
      };

      const fail = (message: string) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const sanitizedMessage = redactSensitiveText(message, record.redactContext);
        reject(new StreamReadinessError(sanitizedMessage, record.stderrBuffer.toString()));
      };

      const succeed = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        fail(
          `FFmpeg exited before HLS readiness (generation=${record.generationId}, code=${String(code)}, signal=${String(signal)}).`,
        );
      };

      const onError = (err: Error) => {
        fail(`FFmpeg process error before HLS readiness: ${err.message}`);
      };

      if (record.child.exitCode !== null || record.child.signalCode !== null) {
        onExit(record.child.exitCode, record.child.signalCode);
        return;
      }

      record.child.on("exit", onExit);
      record.child.on("error", onError);

      timeoutTimer = this.clock.setTimeout(() => {
        fail(
          `Timed out after ${this.readinessTimeoutMs}ms waiting for HLS readiness (generation=${record.generationId}).`,
        );
      }, this.readinessTimeoutMs);

      const poll = () => {
        if (settled) {
          return;
        }
        void checkGenerationReady(record.generationDir, this.fsHelpers, record.variants).then(
          (ready) => {
            if (settled) {
              return;
            }
            if (ready) {
              succeed();
              return;
            }
            pollTimer = this.clock.setTimeout(poll, this.readinessPollIntervalMs);
          },
          () => {
            if (!settled) {
              pollTimer = this.clock.setTimeout(poll, this.readinessPollIntervalMs);
            }
          },
        );
      };

      poll();
    });
  }

  private attachUnexpectedExitHandler(record: ActiveGeneration): (() => void) | null {
    let notified = false;

    const notifyUnexpectedExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
      err?: Error,
    ) => {
      if (record.stopping || notified || this.shuttingDown) {
        return;
      }
      if (this.activeLeases.get(record.leaseId) !== record) {
        return;
      }
      notified = true;
      record.child.off("exit", onExit);
      record.child.off("error", onError);
      this.activeLeases.delete(record.leaseId);
      record.state = err ? "failed" : "stopped";
      this.retainRetiredGeneration(record);

      let deferCleanupUntilStopped = false;
      if (err) {
        const sanitizedError = redactSensitiveText(err.message, record.redactContext);
        this.logger.error("ffmpeg active stream emitted process error", {
          leaseId: record.leaseId,
          generationId: record.generationId,
          error: sanitizedError,
        });
        if (record.child.exitCode === null && record.child.signalCode === null) {
          deferCleanupUntilStopped = true;
          record.stopping = true;
          this.stoppingGenerations.add(record);
          this.inFlightTuners.add(record.tunerId);
          void this.stopChildProcess(record.child).then(
            () => {
              this.stoppingGenerations.delete(record);
              this.inFlightTuners.delete(record.tunerId);
              if (!this.shuttingDown) {
                this.scheduleDirectoryCleanup(record);
              } else {
                this.releaseRetiredGeneration(record);
              }
            },
            (stopErr: unknown) => {
              this.inFlightTuners.delete(record.tunerId);
              this.retainLingeringStop(record, stopErr);
            },
          );
        }
      } else {
        this.logger.warn("ffmpeg stream exited unexpectedly", {
          leaseId: record.leaseId,
          generationId: record.generationId,
          code,
          signal,
        });
      }

      if (!deferCleanupUntilStopped) {
        this.scheduleDirectoryCleanup(record);
      }
      if (this.onUnexpectedExit) {
        try {
          const result = this.onUnexpectedExit({
            leaseId: record.leaseId,
            generationId: record.generationId,
            tunerId: record.tunerId,
            channel: record.channel,
            code,
            signal,
          });
          if (result && typeof (result as Promise<void>).then === "function") {
            void Promise.resolve(result).catch(() => {
              this.logger.warn("onUnexpectedExit callback rejected", {
                leaseId: record.leaseId,
                generationId: record.generationId,
              });
            });
          }
        } catch {
          this.logger.warn("onUnexpectedExit callback threw an error", {
            leaseId: record.leaseId,
            generationId: record.generationId,
          });
        }
      }
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      record.child.off("error", onError);
      notifyUnexpectedExit(code, signal);
    };

    const onError = (err: Error) => {
      notifyUnexpectedExit(record.child.exitCode, record.child.signalCode, err);
    };

    record.child.once("exit", onExit);
    record.child.once("error", onError);

    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      return () => {
        record.child.off("exit", onExit);
        record.child.off("error", onError);
      };
    }
    return null;
  }

  private createExitedAfterReadinessError(record: ActiveGeneration): StreamReadinessError {
    const message = redactSensitiveText(
      `FFmpeg exited immediately after HLS readiness (generation=${record.generationId}, code=${String(record.child.exitCode)}, signal=${String(record.child.signalCode)}).`,
      record.redactContext,
    );
    return new StreamReadinessError(message, record.stderrBuffer.toString());
  }

  private stopChildProcess(child: ChildProcessLike): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let killTimer: TimerHandle | null = null;
      let hardTimeoutTimer: TimerHandle | null = null;
      let signalingFailed = false;

      const cleanup = () => {
        if (killTimer !== null) {
          this.clock.clearTimeout(killTimer);
          killTimer = null;
        }
        if (hardTimeoutTimer !== null) {
          this.clock.clearTimeout(hardTimeoutTimer);
          hardTimeoutTimer = null;
        }
        child.off("exit", onExit);
        child.off("error", onError);
      };

      const resolveStop = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      };

      const rejectStop = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        const detail = signalingFailed ? " (process signaling failed)" : "";
        reject(
          new StreamStopError(
            `Timed out waiting for FFmpeg process exit (pid=${String(child.pid ?? "unknown")})${detail}.`,
            child.pid ?? null,
          ),
        );
      };

      const isExited = () => child.exitCode !== null || child.signalCode !== null;

      const onExit = () => resolveStop();
      const onError = () => {
        signalingFailed = true;
      };

      const escalateToSigkill = () => {
        if (settled) {
          return;
        }
        if (isExited()) {
          resolveStop();
          return;
        }
        this.sigkillEscalated.add(child);
        try {
          const sentKill = child.kill("SIGKILL");
          if (!sentKill) {
            signalingFailed = true;
          }
        } catch {
          signalingFailed = true;
        }
        if (isExited()) {
          resolveStop();
          return;
        }
        hardTimeoutTimer = this.clock.setTimeout(() => {
          if (settled) {
            return;
          }
          if (isExited()) {
            resolveStop();
            return;
          }
          rejectStop();
        }, DEFAULT_SIGKILL_TIMEOUT_MS);
      };

      child.once("exit", onExit);
      child.on("error", onError);

      if (this.sigkillEscalated.has(child)) {
        escalateToSigkill();
        return;
      }

      killTimer = this.clock.setTimeout(escalateToSigkill, this.stopGraceMs);

      try {
        const sentTerm = child.kill("SIGTERM");
        if (!sentTerm) {
          signalingFailed = true;
        }
      } catch {
        signalingFailed = true;
      }
      if (isExited()) {
        resolveStop();
      }
    });
  }

  private retainLingeringStop(record: ActiveGeneration, err: unknown): void {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const sanitizedError = redactSensitiveText(rawMessage, record.redactContext);
    this.logger.error("failed to confirm ffmpeg process exit; keeping tuner reserved", {
      leaseId: record.leaseId,
      generationId: record.generationId,
      tunerId: record.tunerId,
      error: sanitizedError,
    });

    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      this.finalizeLingeringExit(record);
      return;
    }

    let watcher = this.lingeringWatchers.get(record);
    if (!watcher) {
      const onExit = () => {
        this.finalizeLingeringExit(record);
      };
      const onError = (lateErr: Error) => {
        const sanitizedLateError = redactSensitiveText(lateErr.message, record.redactContext);
        this.logger.error("lingering ffmpeg process emitted error", {
          leaseId: record.leaseId,
          generationId: record.generationId,
          tunerId: record.tunerId,
          error: sanitizedLateError,
        });
      };
      watcher = {
        onExit,
        onError,
        retryTimer: null,
        retryAttempts: 0,
        retryInFlight: false,
      };
      this.lingeringWatchers.set(record, watcher);
      record.child.once("exit", onExit);
      record.child.on("error", onError);
    }

    this.scheduleLingeringRetry(record, watcher);
  }

  private getLingeringRetryDelayMs(retryAttempts: number): number {
    const exponent = Math.min(retryAttempts, 4);
    return Math.min(
      DEFAULT_LINGERING_RETRY_INTERVAL_MS * 2 ** exponent,
      DEFAULT_MAX_LINGERING_RETRY_INTERVAL_MS,
    );
  }

  private scheduleLingeringRetry(record: ActiveGeneration, watcher: LingeringWatcher): void {
    if (
      !this.shuttingDown &&
      this.stoppingGenerations.has(record) &&
      watcher.retryTimer === null &&
      !watcher.retryInFlight
    ) {
      const delayMs = this.getLingeringRetryDelayMs(watcher.retryAttempts);
      watcher.retryTimer = this.clock.setTimeout(() => {
        void this.runLingeringRetry(record);
      }, delayMs);
    }
  }

  private async runLingeringRetry(record: ActiveGeneration): Promise<void> {
    const watcher = this.lingeringWatchers.get(record);
    if (!watcher) {
      return;
    }
    watcher.retryTimer = null;
    if (this.shuttingDown || !this.stoppingGenerations.has(record)) {
      return;
    }
    if (record.child.exitCode !== null || record.child.signalCode !== null) {
      this.finalizeLingeringExit(record);
      return;
    }
    if (watcher.retryInFlight) {
      return;
    }
    if (this.inFlightLeases.has(record.leaseId)) {
      this.scheduleLingeringRetry(record, watcher);
      return;
    }

    watcher.retryAttempts += 1;
    watcher.retryInFlight = true;
    try {
      await this.stopChildProcess(record.child);
      watcher.retryInFlight = false;
      this.finalizeLingeringExit(record);
    } catch (retryErr) {
      watcher.retryInFlight = false;
      this.retainLingeringStop(record, retryErr);
    }
  }

  private cancelLingeringRetryTimer(record: ActiveGeneration): void {
    const watcher = this.lingeringWatchers.get(record);
    if (!watcher || watcher.retryTimer === null) {
      return;
    }
    this.clock.clearTimeout(watcher.retryTimer);
    watcher.retryTimer = null;
  }

  private clearLingeringWatcher(record: ActiveGeneration): void {
    const watcher = this.lingeringWatchers.get(record);
    if (!watcher) {
      return;
    }
    if (watcher.retryTimer !== null) {
      this.clock.clearTimeout(watcher.retryTimer);
      watcher.retryTimer = null;
    }
    this.lingeringWatchers.delete(record);
    record.child.off("exit", watcher.onExit);
    record.child.off("error", watcher.onError);
  }

  private finalizeLingeringExit(record: ActiveGeneration): void {
    this.clearLingeringWatcher(record);
    if (!this.stoppingGenerations.delete(record)) {
      return;
    }
    record.state = "stopped";
    if (!this.shuttingDown) {
      this.scheduleDirectoryCleanup(record);
    } else {
      this.releaseRetiredGeneration(record);
      void this.removeDirectorySafe(record.generationDir);
    }
    if (this.onConfirmedStop) {
      try {
        const result = this.onConfirmedStop({
          leaseId: record.leaseId,
          generationId: record.generationId,
          tunerId: record.tunerId,
          channel: record.channel,
        });
        if (result && typeof (result as Promise<void>).then === "function") {
          void Promise.resolve(result).catch(() => {
            this.logger.warn("onConfirmedStop callback rejected", {
              leaseId: record.leaseId,
              generationId: record.generationId,
            });
          });
        }
      } catch {
        this.logger.warn("onConfirmedStop callback threw an error", {
          leaseId: record.leaseId,
          generationId: record.generationId,
        });
      }
    }
  }

  private retiredKey(leaseId: string, generationId: string): string {
    return `${leaseId}\0${generationId}`;
  }

  private retainRetiredGeneration(record: ActiveGeneration): void {
    this.retiredGenerations.set(this.retiredKey(record.leaseId, record.generationId), record);
  }

  private releaseRetiredGeneration(record: ActiveGeneration): void {
    this.retiredGenerations.delete(this.retiredKey(record.leaseId, record.generationId));
  }

  private scheduleDirectoryCleanup(record: ActiveGeneration): void {
    const retiredKey = this.retiredKey(record.leaseId, record.generationId);
    if (this.shuttingDown || this.cleanupGraceMs === 0) {
      this.retiredGenerations.delete(retiredKey);
      void this.removeDirectorySafe(record.generationDir);
      return;
    }

    const entry: PendingCleanup = {
      dirPath: record.generationDir,
      timer: this.clock.setTimeout(() => {
        this.pendingCleanups.delete(entry);
        this.retiredGenerations.delete(retiredKey);
        void this.removeDirectorySafe(record.generationDir);
      }, this.cleanupGraceMs),
    };
    this.pendingCleanups.add(entry);
  }

  private async removeDirectorySafe(dirPath: string): Promise<void> {
    try {
      await checkOutputPath(this.fsHelpers, this.hlsOutputRoot, {
        action: "cleanup",
        generationDir: dirPath,
      });
      await this.fsHelpers.rm(dirPath, { recursive: true, force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("failed to remove hls generation directory");
      }
    }
  }

  private toStatus(record: ActiveGeneration): StreamStatus {
    return {
      leaseId: record.leaseId,
      generationId: record.generationId,
      tunerId: record.tunerId,
      channel: record.channel,
      transcodeProfile: record.transcodeProfile,
      state: record.state,
      generationDir: record.generationDir,
      masterPlaylistPath: record.masterPlaylistPath,
      variants: record.variants,
      pid: record.child.pid ?? null,
      startedAtMs: record.startedAtMs,
      readyAtMs: record.readyAtMs,
      stderrTail: record.stderrBuffer.toString(),
    };
  }
}

export function createFfmpegHlsManager(options: FfmpegHlsManagerOptions): FfmpegHlsManager {
  return new FfmpegHlsManager(options);
}
