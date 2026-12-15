import { spawn as nodeSpawn } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_HLS_OUTPUT_ROOT,
  HLS_VARIANTS,
  buildFfmpegHlsArgs,
  buildTunerStreamUrl,
  createGenerationId,
  redactSensitiveText,
  resolveGenerationDir,
  validateLeaseId,
  validateTranscodeProfile,
  validateTunerId,
} from "./ffmpeg-command.js";
import { checkGenerationReady } from "./readiness.js";
import { BoundedStderrBuffer, DEFAULT_MAX_STDERR_BYTES } from "./stderr-buffer.js";
import {
  StreamConflictError,
  StreamNotFoundError,
  StreamReadinessError,
  StreamValidationError,
  type ChildProcessLike,
  type Clock,
  type FfmpegHlsManagerOptions,
  type FsHelpers,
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
  mkdir: async (dirPath, options) => {
    await mkdir(dirPath, options);
  },
  readFile: (filePath, encoding) => readFile(filePath, encoding),
  stat: (filePath) => stat(filePath),
  rm: (targetPath, options) => rm(targetPath, options),
};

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

  private readonly activeLeases = new Map<string, ActiveGeneration>();
  private readonly retiredGenerations = new Map<string, ActiveGeneration>();
  private readonly startingGenerations = new Set<ActiveGeneration>();
  private readonly stoppingGenerations = new Set<ActiveGeneration>();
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

    // Eagerly validate tunerBaseUrl format at construction time.
    buildTunerStreamUrl({
      tunerBaseUrl: this.tunerBaseUrl,
      tunerId: "tuner0",
      channel: "1",
      transcodeProfile: this.defaultTranscodeProfile,
    });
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

    // Validate target channel/profile before stopping the currently running generation.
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
      } finally {
        this.stoppingGenerations.delete(previous);
      }
      previous.state = "stopped";
      if (this.shuttingDown) {
        this.releaseRetiredGeneration(previous);
        await this.removeDirectorySafe(previous.generationDir);
        throw new StreamConflictError("Stream manager is shutting down.");
      }
      this.scheduleDirectoryCleanup(previous);

      const next = await this.launchGeneration(leaseId, request);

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
    const record = this.activeLeases.get(validLeaseId);
    if (expectedGenerationId !== undefined) {
      if (!record || record.generationId !== expectedGenerationId) {
        return;
      }
    }
    if (!record) {
      return;
    }

    this.inFlightLeases.add(validLeaseId);
    this.inFlightTuners.add(record.tunerId);
    try {
      this.activeLeases.delete(validLeaseId);
      record.stopping = true;
      record.state = "stopping";
      this.retainRetiredGeneration(record);
      this.stoppingGenerations.add(record);
      try {
        await this.stopChildProcess(record.child);
      } finally {
        this.stoppingGenerations.delete(record);
      }
      record.state = "stopped";
      this.scheduleDirectoryCleanup(record);

      this.logger.info("stream stopped", {
        leaseId: validLeaseId,
        generationId: record.generationId,
      });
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

  async shutdown(): Promise<void> {
    this.shuttingDown = true;

    const active = [...this.activeLeases.values()];
    this.activeLeases.clear();
    this.retiredGenerations.clear();

    const starting = [...this.startingGenerations];
    this.startingGenerations.clear();

    const stopping = [...this.stoppingGenerations];

    for (const record of starting) {
      record.stopping = true;
      record.abortReadiness?.();
    }

    await Promise.all([
      ...active.map(async (record) => {
        record.stopping = true;
        record.state = "stopping";
        await this.stopChildProcess(record.child);
        record.state = "stopped";
        await this.removeDirectorySafe(record.generationDir);
      }),
      ...starting.map(async (record) => {
        record.stopping = true;
        record.state = "stopping";
        await this.stopChildProcess(record.child);
        record.state = "stopped";
        await this.removeDirectorySafe(record.generationDir);
      }),
      ...stopping.map(async (record) => {
        await this.stopChildProcess(record.child);
        await this.removeDirectorySafe(record.generationDir);
      }),
    ]);

    const pending = [...this.pendingCleanups];
    this.pendingCleanups.clear();
    await Promise.all(
      pending.map(async (entry) => {
        this.clock.clearTimeout(entry.timer);
        await this.removeDirectorySafe(entry.dirPath);
      }),
    );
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
    return false;
  }

  private async launchGeneration(
    leaseId: string,
    request: StartStreamRequest,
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

    const startedAtMs = this.clock.now();
    this.generationSeq += 1;
    const generationId = createGenerationId({
      nowMs: startedAtMs,
      sequence: this.generationSeq,
      randomHex: this.randomHex?.(),
    });
    const generationDir = resolveGenerationDir(this.hlsOutputRoot, generationId);

    await this.fsHelpers.mkdir(generationDir, { recursive: true, mode: 0o770 });
    for (const variant of HLS_VARIANTS) {
      await this.fsHelpers.mkdir(path.join(generationDir, variant), {
        recursive: true,
        mode: 0o770,
      });
    }

    if (this.shuttingDown) {
      await this.removeDirectorySafe(generationDir);
      throw new StreamConflictError("Stream manager is shutting down.");
    }

    const args = buildFfmpegHlsArgs({ streamUrl, generationDir });
    const redactContext = { streamUrl, tunerHost };
    const stderrBuffer = new BoundedStderrBuffer(this.maxStderrBytes, redactContext);

    this.logger.info("starting ffmpeg stream generation", {
      leaseId,
      generationId,
      tunerId: request.tunerId,
      channel: request.channel,
      transcodeProfile,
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
      await this.stopChildProcess(record.child);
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
        void checkGenerationReady(record.generationDir, this.fsHelpers).then(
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
          void this.stopChildProcess(record.child).finally(() => {
            this.stoppingGenerations.delete(record);
            this.inFlightTuners.delete(record.tunerId);
            if (!this.shuttingDown) {
              this.scheduleDirectoryCleanup(record);
            } else {
              this.releaseRetiredGeneration(record);
            }
          });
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

    return new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: TimerHandle | null = null;
      let hardTimeoutTimer: TimerHandle | null = null;

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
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
        resolve();
      };

      const onExit = () => finish();
      const onError = () => finish();

      child.once("exit", onExit);
      child.once("error", onError);

      killTimer = this.clock.setTimeout(() => {
        if (settled) {
          return;
        }
        try {
          const sentKill = child.kill("SIGKILL");
          if (!sentKill) {
            finish();
            return;
          }
          hardTimeoutTimer = this.clock.setTimeout(() => {
            finish();
          }, DEFAULT_SIGKILL_TIMEOUT_MS);
        } catch {
          finish();
        }
      }, this.stopGraceMs);

      try {
        const sent = child.kill("SIGTERM");
        if (!sent) {
          finish();
        }
      } catch {
        finish();
      }
    });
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
      await this.fsHelpers.rm(dirPath, { recursive: true, force: true });
    } catch {
      this.logger.warn("failed to remove hls generation directory", { dirPath });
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
      variants: HLS_VARIANTS,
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
