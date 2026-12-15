import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_HLS_OUTPUT_ROOT,
  FfmpegHlsManager,
  StreamConflictError,
  StreamReadinessError,
  buildFfmpegHlsArgs,
  type ChildProcessLike,
  type Clock,
  type FsHelpers,
  type SpawnOptionsLike,
  type StreamLogger,
  type TimerHandle,
  type UnexpectedStreamExitEvent,
} from "../../src/streaming/index.js";

const VALID_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  '#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
  "720p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=1790800,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"',
  "540p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=985600,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
  "360p/index.m3u8",
].join("\n");

const VALID_VARIANT = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  "#EXT-X-TARGETDURATION:2",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  "#EXTINF:2.002000,",
  "seg_00000.ts",
].join("\n");

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { dueMs: number; fn: () => void }>();

  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.timers.set(id, { dueMs: this.currentMs + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    if (typeof handle === "number") {
      this.timers.delete(handle);
    }
  }

  pendingCount(): number {
    return this.timers.size;
  }

  async advanceBy(ms: number): Promise<void> {
    const targetMs = this.currentMs + ms;
    while (true) {
      await flushMicrotasks();
      let earliestId: number | null = null;
      let earliestDue = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.dueMs <= targetMs && entry.dueMs < earliestDue) {
          earliestDue = entry.dueMs;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const entry = this.timers.get(earliestId);
      this.timers.delete(earliestId);
      if (entry) {
        this.currentMs = entry.dueMs;
        entry.fn();
      }
    }
    this.currentMs = targetMs;
    await flushMicrotasks();
  }
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

class FakeChildProcess extends EventEmitter implements ChildProcessLike {
  pid: number | undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stderr = new PassThrough();
  signalsReceived: Array<NodeJS.Signals | number | undefined> = [];
  ignoreSigterm = false;
  ignoreSigkill = false;
  forceKillReturnsFalse = false;

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalsReceived.push(signal);
    if (this.forceKillReturnsFalse || this.pid === undefined) {
      return false;
    }
    if (this.exitCode !== null || this.signalCode !== null) {
      return false;
    }
    this.killed = true;
    const effectiveSignal: NodeJS.Signals =
      typeof signal === "string" ? signal : "SIGTERM";
    if (effectiveSignal === "SIGTERM" && this.ignoreSigterm) {
      return true;
    }
    if (effectiveSignal === "SIGKILL" && this.ignoreSigkill) {
      return true;
    }
    queueMicrotask(() => {
      if (this.exitCode === null && this.signalCode === null) {
        this.signalCode = effectiveSignal;
        this.stderr.end();
        this.emit("exit", null, effectiveSignal);
      }
    });
    return true;
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.stderr.end();
    this.emit("exit", code, signal);
  }

  emitError(err: Error): void {
    this.emit("error", err);
  }
}

class MemoryFs implements FsHelpers {
  readonly dirs = new Set<string>();
  readonly files = new Map<string, string>();
  readonly removed: string[] = [];

  async mkdir(dirPath: string): Promise<void> {
    this.dirs.add(path.resolve(dirPath));
  }

  async readFile(filePath: string): Promise<string> {
    const resolved = path.resolve(filePath);
    const content = this.files.get(resolved);
    if (content === undefined) {
      const err = new Error(`ENOENT: ${resolved}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return content;
  }

  async stat(filePath: string): Promise<{ size: number; isFile(): boolean }> {
    const resolved = path.resolve(filePath);
    const content = this.files.get(resolved);
    if (content === undefined) {
      const err = new Error(`ENOENT: ${resolved}`) as NodeJS.ErrnoException;
      err.code = "ENOENT";
      throw err;
    }
    return {
      size: Buffer.byteLength(content, "utf8"),
      isFile: () => true,
    };
  }

  async rm(targetPath: string): Promise<void> {
    const resolved = path.resolve(targetPath);
    this.removed.push(resolved);
    const prefix = `${resolved}${path.sep}`;
    for (const dir of [...this.dirs]) {
      if (dir === resolved || dir.startsWith(prefix)) {
        this.dirs.delete(dir);
      }
    }
    for (const file of [...this.files.keys()]) {
      if (file === resolved || file.startsWith(prefix)) {
        this.files.delete(file);
      }
    }
  }

  writeFixtureFiles(generationDir: string): void {
    const resolved = path.resolve(generationDir);
    this.files.set(path.join(resolved, "master.m3u8"), VALID_MASTER);
    for (const variant of ["720p", "540p", "360p"]) {
      this.files.set(path.join(resolved, variant, "index.m3u8"), VALID_VARIANT);
      this.files.set(path.join(resolved, variant, "seg_00000.ts"), "mpegts-data");
    }
  }
}

interface SpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptionsLike;
  child: FakeChildProcess;
  generationDir: string;
}

function createHarness(overrides?: {
  onUnexpectedExit?: (event: UnexpectedStreamExitEvent) => void | Promise<void>;
}) {
  const clock = new FakeClock();
  const fs = new MemoryFs();
  const spawnCalls: SpawnCall[] = [];
  const logs: Array<{ level: string; message: string; meta?: Record<string, unknown> }> = [];
  let nextPid = 4100;
  let randCounter = 1;

  const logger: StreamLogger = {
    info(message, meta) {
      logs.push({ level: "info", message, meta });
    },
    warn(message, meta) {
      logs.push({ level: "warn", message, meta });
    },
    error(message, meta) {
      logs.push({ level: "error", message, meta });
    },
  };

  const manager = new FfmpegHlsManager({
    tunerBaseUrl: "http://192.168.77.42",
    ffmpegPath: "/usr/bin/ffmpeg-custom",
    readinessTimeoutMs: 5_000,
    readinessPollIntervalMs: 100,
    stopGraceMs: 2_000,
    cleanupGraceMs: 10_000,
    maxStderrBytes: 256,
    clock,
    fs,
    logger,
    onUnexpectedExit: overrides?.onUnexpectedExit,
    randomHex: () => `abcd000${randCounter++}`,
    spawn: (command, args, options) => {
      const child = new FakeChildProcess(nextPid++);
      const lastArg = args[args.length - 1] ?? "";
      const generationDir = path.dirname(path.dirname(lastArg));
      spawnCalls.push({ command, args, options, child, generationDir });
      return child;
    },
  });

  return { clock, fs, spawnCalls, logs, manager };
}

describe("FfmpegHlsManager", () => {
  it("spawns ffmpeg with exact verified args and no shell, and resolves only when master + variants + first segments exist", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness();

    let resolved = false;
    const startPromise = manager
      .start({ leaseId: "lease-1", tunerId: "tuner0", channel: "2.1" })
      .then((status) => {
        resolved = true;
        return status;
      });

    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0];

    expect(call.command).toBe("/usr/bin/ffmpeg-custom");
    expect(call.options).toEqual({ stdio: ["ignore", "ignore", "pipe"], shell: false });
    expect(call.generationDir.startsWith(`${DEFAULT_HLS_OUTPUT_ROOT}/gen-`)).toBe(true);
    expect(call.args).toEqual(
      buildFfmpegHlsArgs({
        streamUrl: "http://192.168.77.42:5004/tuner0/v2.1",
        generationDir: call.generationDir,
      }),
    );

    // Master alone is not enough for readiness.
    fs.files.set(path.join(call.generationDir, "master.m3u8"), VALID_MASTER);
    await clock.advanceBy(300);
    expect(resolved).toBe(false);

    // Writing all variant playlists + first segments resolves readiness.
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);

    const status = await startPromise;
    expect(resolved).toBe(true);
    expect(status).toMatchObject({
      leaseId: "lease-1",
      tunerId: "tuner0",
      channel: "2.1",
      transcodeProfile: null,
      state: "running",
      generationDir: call.generationDir,
      masterPlaylistPath: path.join(call.generationDir, "master.m3u8"),
      variants: ["720p", "540p", "360p"],
      pid: call.child.pid,
    });
    expect(manager.status("lease-1")).toEqual(status);
    expect(manager.status()).toEqual([status]);

    // Logs must never leak the private tuner IP or stream URL.
    expect(JSON.stringify(logs)).not.toContain("192.168.77.42");

    await manager.shutdown();
  });

  it("rolls back, kills child, removes generation dir, and redacts URLs on readiness timeout", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-timeout",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);

    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.stderr.write(
      "Connection timed out for http://192.168.77.42:5004/tuner0/v2.1?transcode=mobile\n",
    );

    await clock.advanceBy(5_000);
    await rejection;

    expect(call.child.signalsReceived).toContain("SIGTERM");
    expect(fs.removed).toContain(call.generationDir);
    expect(manager.status("lease-timeout")).toBeNull();
    expect(JSON.stringify(logs)).not.toContain("192.168.77.42");
  });

  it("fails immediately on premature exit with bounded redacted stderr", async () => {
    const { fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-exit",
      tunerId: "tuner1",
      channel: "5.1",
    });

    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.stderr.write("x".repeat(400));
    call.child.stderr.write(
      "\nFailed opening http://192.168.77.42:5004/tuner1/v5.1?transcode=mobile\n",
    );
    call.child.emitExit(1);

    let caught: unknown;
    try {
      await startPromise;
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StreamReadinessError);
    const readinessErr = caught as StreamReadinessError;
    expect(Buffer.byteLength(readinessErr.stderrTail, "utf8")).toBeLessThanOrEqual(256);
    expect(readinessErr.stderrTail).not.toContain("192.168.77.42");
    expect(readinessErr.stderrTail).toContain("<REDACTED_STREAM_URL>");
    expect(readinessErr.message).not.toContain("192.168.77.42");
    expect(fs.removed).toContain(call.generationDir);
    expect(manager.status("lease-exit")).toBeNull();
  });

  it("rejects concurrent start requests for the same leaseId and rejects start on an already-active lease", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const firstStart = manager.start({
      leaseId: "lease-dup",
      tunerId: "tuner0",
      channel: "2.1",
    });

    await flushMicrotasks();

    // Concurrent second start for the same lease must reject immediately.
    await expect(
      manager.start({
        leaseId: "lease-dup",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    expect(spawnCalls).toHaveLength(1);

    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    await firstStart;

    // Calling start again on an already-active lease also rejects.
    await expect(
      manager.start({
        leaseId: "lease-dup",
        tunerId: "tuner0",
        channel: "7.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    await manager.shutdown();
  });

  it("retunes by stopping old child before launching replacement on same tuner and cleans old dir after grace", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-retune",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    // Delay gen1 exit until SIGKILL so we can prove gen2 is NOT spawned before gen1 stops.
    gen1.child.ignoreSigterm = true;

    // Retune via update() alias to channel 4.1 on the same tuner.
    const retunePromise = manager.update({
      leaseId: "lease-retune",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();

    // gen1 must be stopping and gen2 must NOT have spawned yet.
    expect(gen1.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(spawnCalls).toHaveLength(1);
    expect(fs.removed).not.toContain(gen1.generationDir);

    // Concurrent retune on the same lease while in-flight must reject.
    await expect(
      manager.retune({
        leaseId: "lease-retune",
        tunerId: "tuner0",
        channel: "9.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    // Another lease attempting to start on tuner0 while retune is in-flight must reject.
    await expect(
      manager.start({
        leaseId: "lease-other",
        tunerId: "tuner0",
        channel: "7.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    // Advance stopGraceMs so gen1 exits via SIGKILL; only then should gen2 spawn.
    await clock.advanceBy(2_000);
    expect(gen1.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(spawnCalls).toHaveLength(2);
    const gen2 = spawnCalls[1];
    expect(gen2.generationDir).not.toBe(gen1.generationDir);

    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retunePromise;

    expect(status2.generationId).not.toBe(status1.generationId);
    expect(status2.channel).toBe("4.1");
    expect(manager.status("lease-retune")).toEqual(status2);

    // Old generation directory is preserved during the cleanup grace window (100ms elapsed during gen2 readiness).
    await clock.advanceBy(9_899);
    expect(fs.removed).not.toContain(gen1.generationDir);

    // Once grace elapses, old generation directory is deleted.
    await clock.advanceBy(1);
    expect(fs.removed).toContain(gen1.generationDir);

    await manager.shutdown();
  });

  it("leaves no active lease and cleans failed generation when retune replacement fails", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-rollback",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    // Trigger retune that stops gen1 first, then gen2 fails before becoming ready.
    const retunePromise = manager.retune({
      leaseId: "lease-rollback",
      tunerId: "tuner0",
      channel: "11.1",
    });
    await flushMicrotasks();
    expect(gen1.child.signalsReceived).toContain("SIGTERM");
    const gen2 = spawnCalls[1];
    gen2.child.emitExit(1);

    await expect(retunePromise).rejects.toThrow(StreamReadinessError);

    // Failed generation cleaned up immediately; old generation dir waits for cleanup grace; no active lease left.
    expect(fs.removed).toContain(gen2.generationDir);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(manager.status("lease-rollback")).toBeNull();

    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(gen1.generationDir);

    // Tuner0 is released and available for a fresh start.
    const restartPromise = manager.start({
      leaseId: "lease-fresh",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[2].generationDir);
    await clock.advanceBy(100);
    const freshStatus = await restartPromise;
    expect(freshStatus.tunerId).toBe("tuner0");

    await manager.shutdown();
  });

  it("enforces at most one active or starting generation per tuner", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startT0 = manager.start({
      leaseId: "lease-t0",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();

    // Another lease cannot start on tuner0 while lease-t0 is starting.
    await expect(
      manager.start({
        leaseId: "lease-t0-other",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);

    // Complete startup on tuner0.
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    await startT0;

    // Another lease still cannot start on tuner0 while lease-t0 is active.
    await expect(
      manager.start({
        leaseId: "lease-t0-other",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);

    // A different tuner (tuner1) can start concurrently.
    const startT1 = manager.start({
      leaseId: "lease-t1",
      tunerId: "tuner1",
      channel: "7.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await startT1;

    await manager.shutdown();
  });

  it("allows retune only on the same tuner and leaves the active stream running if tuner differs", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-same-tuner",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    await expect(
      manager.retune({
        leaseId: "lease-same-tuner",
        tunerId: "tuner1",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    expect(gen1.child.signalsReceived).toHaveLength(0);
    expect(spawnCalls).toHaveLength(1);
    expect(manager.status("lease-same-tuner")).toEqual(status1);

    await manager.shutdown();
  });

  it("escalates SIGTERM to SIGKILL after stopGraceMs and cleans up directory after cleanupGraceMs", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-stop",
      tunerId: "tuner1",
      channel: "7.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    let stopped = false;
    const stopPromise = manager.stop("lease-stop").then(() => {
      stopped = true;
    });
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(stopped).toBe(false);

    await clock.advanceBy(2_000);
    await stopPromise;

    expect(stopped).toBe(true);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.status("lease-stop")).toBeNull();

    // Directory is removed only after cleanupGraceMs.
    await clock.advanceBy(9_999);
    expect(fs.removed).not.toContain(call.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call.generationDir);

    // Stopping an unknown lease is a safe no-op.
    await expect(manager.stop("unknown-lease")).resolves.toBeUndefined();
  });

  it("handles unexpected exit of a running stream and schedules cleanup after grace", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-crash",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    call.child.emitExit(255);
    await flushMicrotasks();

    expect(manager.status("lease-crash")).toBeNull();
    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("resolves rollback without hanging when child emits async ENOENT error with pid undefined and no exit event", async () => {
    const clock = new FakeClock();
    const fs = new MemoryFs();
    let spawnedChild: FakeChildProcess | null = null;
    let spawnedDir = "";

    const manager = new FfmpegHlsManager({
      tunerBaseUrl: "http://192.168.77.42",
      ffmpegPath: "/nonexistent/ffmpeg",
      readinessTimeoutMs: 5_000,
      readinessPollIntervalMs: 100,
      stopGraceMs: 2_000,
      cleanupGraceMs: 10_000,
      clock,
      fs,
      randomHex: () => "enoent01",
      spawn: (_command, args) => {
        const child = new FakeChildProcess(undefined);
        spawnedChild = child;
        const lastArg = args[args.length - 1] ?? "";
        spawnedDir = path.dirname(path.dirname(lastArg));
        queueMicrotask(() => {
          const err = new Error("spawn /nonexistent/ffmpeg ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          child.emitError(err);
        });
        return child;
      },
    });

    const startPromise = manager.start({
      leaseId: "lease-enoent",
      tunerId: "tuner0",
      channel: "2.1",
    });

    await expect(startPromise).rejects.toThrow(StreamReadinessError);
    expect(spawnedChild).not.toBeNull();
    expect(fs.removed).toContain(spawnedDir);
    expect(manager.status("lease-enoent")).toBeNull();
  });

  it("resolves stop immediately when kill returns false and no exit event fires", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-kill-false",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    call.child.forceKillReturnsFalse = true;

    let resolved = false;
    const stopPromise = manager.stop("lease-kill-false").then(() => {
      resolved = true;
    });
    await flushMicrotasks();

    expect(resolved).toBe(true);
    await stopPromise;
    expect(manager.status("lease-kill-false")).toBeNull();
  });

  it("resolves stop after a hard timeout following SIGKILL when child never emits exit", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-unkillable",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    let resolved = false;
    const stopPromise = manager.stop("lease-unkillable").then(() => {
      resolved = true;
    });
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(resolved).toBe(false);

    // After stopGraceMs, SIGKILL is sent.
    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(resolved).toBe(false);

    // After hard timeout following SIGKILL, stop resolves even with no exit event.
    await clock.advanceBy(1_000);
    await stopPromise;
    expect(resolved).toBe(true);
    expect(manager.status("lease-unkillable")).toBeNull();
  });

  it("does not stop a newer generation when stop(leaseId, expectedGenerationId) receives a stale generationId", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const start1 = manager.start({
      leaseId: "lease-gen-guard",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await start1;

    const retune = manager.retune({
      leaseId: "lease-gen-guard",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    const gen2 = spawnCalls[1];
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retune;

    // Stale expectedGenerationId must be a no-op and leave gen2 running.
    await manager.stop("lease-gen-guard", status1.generationId);
    expect(gen2.child.signalsReceived).toHaveLength(0);
    expect(manager.status("lease-gen-guard")).toEqual(status2);

    // Matching expectedGenerationId stops gen2.
    await manager.stop("lease-gen-guard", status2.generationId);
    expect(gen2.child.signalsReceived).toContain("SIGTERM");
    expect(manager.status("lease-gen-guard")).toBeNull();
  });

  it("invokes onUnexpectedExit once only for unexpected active exit and not for stop, retune, shutdown, or startup failure", async () => {
    const events: UnexpectedStreamExitEvent[] = [];

    const { clock, fs, spawnCalls, manager } = createHarness({
      onUnexpectedExit: (event) => {
        events.push(event);
      },
    });

    // 1. Premature exit during startup must NOT invoke onUnexpectedExit.
    const failedStart = manager.start({
      leaseId: "lease-fail-start",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    spawnCalls[0].child.emitExit(1);
    await expect(failedStart).rejects.toThrow(StreamReadinessError);
    expect(events).toHaveLength(0);

    // 2. Active stream retuned intentionally must NOT invoke onUnexpectedExit.
    const startA = manager.start({
      leaseId: "lease-a",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await startA;

    const retuneA = manager.retune({
      leaseId: "lease-a",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    const gen2 = spawnCalls[2];
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retuneA;
    expect(events).toHaveLength(0);

    // 3. Unexpected crash of active stream invokes onUnexpectedExit exactly once.
    gen2.child.emitExit(255, null);
    gen2.child.emit("exit", 255, null);
    await flushMicrotasks();
    expect(events).toEqual([
      {
        leaseId: "lease-a",
        generationId: status2.generationId,
        tunerId: "tuner0",
        channel: "4.1",
        code: 255,
        signal: null,
      },
    ]);

    // 4. Intentional stop() must NOT invoke onUnexpectedExit.
    const startB = manager.start({
      leaseId: "lease-b",
      tunerId: "tuner1",
      channel: "7.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[3].generationDir);
    await clock.advanceBy(100);
    await startB;
    await manager.stop("lease-b");
    expect(events).toHaveLength(1);

    // 5. Intentional shutdown() must NOT invoke onUnexpectedExit.
    const startC = manager.start({
      leaseId: "lease-c",
      tunerId: "tuner1",
      channel: "9.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[4].generationDir);
    await clock.advanceBy(100);
    await startC;
    await manager.shutdown();
    expect(events).toHaveLength(1);
  });

  it("kills and cleans both active and starting generations on shutdown and rejects new starts and retunes", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    // 1. Bring lease-active to running state on tuner0.
    const activeStart = manager.start({
      leaseId: "lease-active",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const activeCall = spawnCalls[0];
    fs.writeFixtureFiles(activeCall.generationDir);
    await clock.advanceBy(100);
    await activeStart;

    // 2. Launch lease-starting on tuner1 and keep it in starting state.
    const startingPromise = manager.start({
      leaseId: "lease-starting",
      tunerId: "tuner1",
      channel: "5.1",
    });
    const startingRejection = expect(startingPromise).rejects.toThrow();
    await flushMicrotasks();
    const startingCall = spawnCalls[1];
    expect(spawnCalls).toHaveLength(2);

    // 3. Initiate shutdown; concurrent start and retune must reject.
    const shutdownPromise = manager.shutdown();

    await expect(
      manager.start({
        leaseId: "lease-during-shutdown",
        tunerId: "tuner2",
        channel: "7.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    await expect(
      manager.retune({
        leaseId: "lease-active",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    await shutdownPromise;
    await startingRejection;

    expect(spawnCalls).toHaveLength(2);
    expect(activeCall.child.signalsReceived).toContain("SIGTERM");
    expect(startingCall.child.signalsReceived).toContain("SIGTERM");
    expect(fs.removed).toContain(activeCall.generationDir);
    expect(fs.removed).toContain(startingCall.generationDir);
    expect(manager.status()).toEqual([]);

    // Post-shutdown starts and retunes continue to reject.
    await expect(
      manager.start({
        leaseId: "lease-after-shutdown",
        tunerId: "tuner0",
        channel: "2.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    await expect(
      manager.retune({
        leaseId: "lease-active",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
  });

  it("aborts an in-flight retune without spawning a replacement when shutdown starts while previous generation is stopping", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-retune-sd",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    gen1.child.ignoreSigterm = true;
    const retunePromise = manager.retune({
      leaseId: "lease-retune-sd",
      tunerId: "tuner0",
      channel: "4.1",
    });
    const retuneRejection = expect(retunePromise).rejects.toThrow(StreamConflictError);
    await flushMicrotasks();

    const shutdownPromise = manager.shutdown();
    await clock.advanceBy(2_000);
    await shutdownPromise;
    await retuneRejection;

    expect(spawnCalls).toHaveLength(1);
    expect(fs.removed).toContain(gen1.generationDir);
    expect(manager.status()).toEqual([]);
  });

  it("enforces expectedGenerationId on retune and rejects stale generation without disrupting active stream", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const start1 = manager.start({
      leaseId: "lease-retune-guard",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await start1;

    // Stale expectedGenerationId rejects and leaves gen1 running.
    await expect(
      manager.retune({
        leaseId: "lease-retune-guard",
        tunerId: "tuner0",
        channel: "4.1",
        expectedGenerationId: "gen-stale-0000",
      }),
    ).rejects.toThrow(StreamConflictError);

    expect(gen1.child.signalsReceived).toHaveLength(0);
    expect(spawnCalls).toHaveLength(1);
    expect(manager.status("lease-retune-guard")).toEqual(status1);

    // Matching expectedGenerationId succeeds.
    const retune2 = manager.retune({
      leaseId: "lease-retune-guard",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    await flushMicrotasks();
    const gen2 = spawnCalls[1];
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retune2;
    expect(status2.channel).toBe("4.1");
    expect(status2.generationId).not.toBe(status1.generationId);

    // Reusing status1.generationId after retune rejects and leaves gen2 running.
    await expect(
      manager.retune({
        leaseId: "lease-retune-guard",
        tunerId: "tuner0",
        channel: "7.1",
        expectedGenerationId: status1.generationId,
      }),
    ).rejects.toThrow(StreamConflictError);

    expect(gen2.child.signalsReceived).toHaveLength(0);
    expect(spawnCalls).toHaveLength(2);
    expect(manager.status("lease-retune-guard")).toEqual(status2);

    await manager.shutdown();
  });

  it("catches async rejections from onUnexpectedExit without unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { clock, fs, spawnCalls, logs, manager } = createHarness({
        onUnexpectedExit: async () => {
          throw new Error("async callback boom");
        },
      });

      const startPromise = manager.start({
        leaseId: "lease-async-cb",
        tunerId: "tuner0",
        channel: "2.1",
      });
      await flushMicrotasks();
      const call = spawnCalls[0];
      fs.writeFixtureFiles(call.generationDir);
      await clock.advanceBy(100);
      await startPromise;

      call.child.emitExit(1);
      await flushMicrotasks();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toHaveLength(0);
      expect(manager.status("lease-async-cb")).toBeNull();
      expect(
        logs.some((entry) => entry.level === "warn" && entry.message.includes("onUnexpectedExit")),
      ).toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("handles active child error event without uncaught emitter error, logs redacted error, purges lease, and invokes onUnexpectedExit once", async () => {
    const events: UnexpectedStreamExitEvent[] = [];
    const { clock, fs, spawnCalls, logs, manager } = createHarness({
      onUnexpectedExit: (event) => {
        events.push(event);
      },
    });

    const startPromise = manager.start({
      leaseId: "lease-active-err",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    expect(() => {
      call.child.emitError(new Error("EPIPE on http://192.168.77.42:5004/tuner0/v2.1"));
    }).not.toThrow();

    // Subsequent exit event must not double-invoke onUnexpectedExit.
    call.child.emitExit(1);
    await flushMicrotasks();

    expect(manager.status("lease-active-err")).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      leaseId: "lease-active-err",
      generationId: status.generationId,
      tunerId: "tuner0",
      channel: "2.1",
    });
    expect(
      logs.some((entry) => entry.level === "error" && entry.message.includes("error")),
    ).toBe(true);
    expect(JSON.stringify(logs)).not.toContain("192.168.77.42");

    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("does not let shutdown miss a generation in the microtask between readiness and active registration", async () => {
    const clock = new FakeClock();
    const fs = new MemoryFs();
    const spawnCalls: SpawnCall[] = [];
    let shutdownPromise: Promise<void> | null = null;
    const managerRef: { current: FfmpegHlsManager | null } = { current: null };

    const manager = new FfmpegHlsManager({
      tunerBaseUrl: "http://192.168.77.42",
      ffmpegPath: "/usr/bin/ffmpeg-custom",
      readinessTimeoutMs: 5_000,
      readinessPollIntervalMs: 100,
      stopGraceMs: 2_000,
      cleanupGraceMs: 10_000,
      clock,
      fs,
      randomHex: () => "race0001",
      logger: {
        info(message) {
          if (message === "ffmpeg stream generation ready") {
            queueMicrotask(() => {
              shutdownPromise = managerRef.current?.shutdown() ?? null;
            });
          }
        },
        warn() {},
        error() {},
      },
      spawn: (command, args, options) => {
        const child = new FakeChildProcess(5100);
        const lastArg = args[args.length - 1] ?? "";
        const generationDir = path.dirname(path.dirname(lastArg));
        spawnCalls.push({ command, args, options, child, generationDir });
        return child;
      },
    });
    managerRef.current = manager;

    const startPromise = manager.start({
      leaseId: "lease-shutdown-race",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);

    await startPromise.catch(() => undefined);
    expect(shutdownPromise).not.toBeNull();
    await shutdownPromise;

    expect(call.child.signalsReceived).toContain("SIGTERM");
    expect(fs.removed).toContain(call.generationDir);
    expect(manager.status()).toEqual([]);
  });

  it("rejects with StreamReadinessError and cleans up listeners if child exits right after readiness", async () => {
    const events: UnexpectedStreamExitEvent[] = [];
    const { clock, fs, spawnCalls, manager } = createHarness({
      onUnexpectedExit: (event) => {
        events.push(event);
      },
    });

    const startPromise = manager.start({
      leaseId: "lease-exit-race",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();
    const call = spawnCalls[0];

    // Hook child.off("exit", ...) so the child exits right as waitForReadiness cleans up its listener.
    const originalOff = call.child.off.bind(call.child);
    let injected = false;
    call.child.off = ((event: string, listener: (...args: unknown[]) => void) => {
      const result = originalOff(event as "exit", listener as () => void);
      if (event === "exit" && !injected) {
        injected = true;
        call.child.emitExit(null, "SIGKILL");
      }
      return result;
    }) as typeof call.child.off;

    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await rejection;
    await flushMicrotasks();

    expect(manager.status("lease-exit-race")).toBeNull();
    expect(events).toEqual([]);
    expect(fs.removed).toContain(call.generationDir);
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);
  });

  it("keeps tuner busy and defers directory cleanup until child stops after active child error event", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-err-tuner-busy",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    // Emit process error while child is still alive (ignores SIGTERM)
    call.child.emitError(new Error("EPIPE"));
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(manager.status("lease-err-tuner-busy")).toBeNull();

    // Tuner0 must stay busy while stopChildProcess is still settling
    await expect(
      manager.start({
        leaseId: "lease-reuse-too-early",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);

    // Advance stopGraceMs (2_000ms) -> SIGKILL settles stopChildProcess
    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // Cleanup timer must have started ONLY after stop settled (10_000ms from now, not from error time)
    await clock.advanceBy(9_999);
    expect(fs.removed).not.toContain(call.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call.generationDir);

    // Tuner0 is now free and accepts a fresh start
    const nextStart = manager.start({
      leaseId: "lease-reuse-ok",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    const nextStatus = await nextStart;
    expect(nextStatus.tunerId).toBe("tuner0");

    await manager.shutdown();
  });

  it("awaits stopping child and removes directory during shutdown after active child error event", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-err-shutdown",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    // Emit error while child stays alive (ignoring SIGTERM)
    call.child.emitError(new Error("EPIPE"));
    await flushMicrotasks();
    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);

    // Initiate shutdown while child is still stopping
    let shutdownResolved = false;
    const shutdownPromise = manager.shutdown().then(() => {
      shutdownResolved = true;
    });
    await flushMicrotasks();

    // Shutdown must wait for the errored child to actually stop
    expect(shutdownResolved).toBe(false);
    expect(fs.removed).not.toContain(call.generationDir);

    await clock.advanceBy(2_000);
    await shutdownPromise;

    expect(shutdownResolved).toBe(true);
    expect(call.child.signalsReceived).toContain("SIGKILL");
    expect(fs.removed).toContain(call.generationDir);
  });

  it("rejects stop(leaseId, expectedGenerationId) with StreamConflictError while start, retune, or stop is in-flight", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    // 1. In-flight start
    const startPromise = manager.start({
      leaseId: "lease-stop-race",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();

    await expect(
      manager.stop("lease-stop-race", "gen-any-0001"),
    ).rejects.toThrow(StreamConflictError);

    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    // 2. In-flight retune (while gen1 is stopping)
    gen1.child.ignoreSigterm = true;
    const retunePromise = manager.retune({
      leaseId: "lease-stop-race",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    await flushMicrotasks();

    await expect(
      manager.stop("lease-stop-race", status1.generationId),
    ).rejects.toThrow(StreamConflictError);
    await expect(
      manager.stop("lease-stop-race", "gen-stale-9999"),
    ).rejects.toThrow(StreamConflictError);

    await clock.advanceBy(2_000);
    const gen2 = spawnCalls[1];
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retunePromise;

    // 3. In-flight stop
    gen2.child.ignoreSigterm = true;
    const stopPromise = manager.stop("lease-stop-race", status2.generationId);
    await flushMicrotasks();

    await expect(
      manager.stop("lease-stop-race", status2.generationId),
    ).rejects.toThrow(StreamConflictError);

    await clock.advanceBy(2_000);
    await stopPromise;
    expect(manager.status("lease-stop-race")).toBeNull();
  });

  it("retains exact retired generation status through retune stop, replacement readiness, and cleanup grace", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-retune-drain",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    expect(manager.status("lease-retune-drain", status1.generationId)).toEqual(status1);

    // Hold gen1 in stopping state until SIGKILL so we can inspect during stop + readiness.
    gen1.child.ignoreSigterm = true;
    const retunePromise = manager.retune({
      leaseId: "lease-retune-drain",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    await flushMicrotasks();

    // Immediately after retune begins: active status is null, but exact old generation is still statusable.
    expect(manager.status("lease-retune-drain")).toBeNull();
    expect(manager.status()).toEqual([]);
    expect(manager.status("lease-retune-drain", status1.generationId)).toMatchObject({
      leaseId: "lease-retune-drain",
      generationId: status1.generationId,
      generationDir: gen1.generationDir,
      channel: "2.1",
      state: "stopping",
    });
    expect(manager.status("other-lease", status1.generationId)).toBeNull();
    expect(manager.status("lease-retune-drain", "gen-unknown-0001")).toBeNull();

    // Advance stopGraceMs so gen1 finishes stopping and gen2 spawns (still waiting for readiness).
    await clock.advanceBy(2_000);
    expect(spawnCalls).toHaveLength(2);
    const gen2 = spawnCalls[1];

    expect(manager.status("lease-retune-drain")).toBeNull();
    expect(manager.status("lease-retune-drain", status1.generationId)).toMatchObject({
      leaseId: "lease-retune-drain",
      generationId: status1.generationId,
      generationDir: gen1.generationDir,
      channel: "2.1",
      state: "stopped",
    });

    // Bring gen2 to readiness: both new active and old retired generations are statusable by exact id.
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retunePromise;

    expect(manager.status("lease-retune-drain")).toEqual(status2);
    expect(manager.status()).toEqual([status2]);
    expect(manager.status("lease-retune-drain", status2.generationId)).toEqual(status2);
    expect(manager.status("lease-retune-drain", status1.generationId)).toMatchObject({
      leaseId: "lease-retune-drain",
      generationId: status1.generationId,
      generationDir: gen1.generationDir,
      channel: "2.1",
      state: "stopped",
    });

    // Old generation remains statusable right up to cleanup grace expiry.
    await clock.advanceBy(9_899);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(manager.status("lease-retune-drain", status1.generationId)).not.toBeNull();

    // Once cleanup removes directory, old generation lookup is removed while new generation stays active.
    await clock.advanceBy(1);
    expect(fs.removed).toContain(gen1.generationDir);
    expect(manager.status("lease-retune-drain", status1.generationId)).toBeNull();
    expect(manager.status("lease-retune-drain", status2.generationId)).toEqual(status2);

    // Stopping gen2 also retains retired status during cleanup grace, and shutdown clears it.
    await manager.stop("lease-retune-drain", status2.generationId);
    expect(manager.status("lease-retune-drain")).toBeNull();
    expect(manager.status("lease-retune-drain", status2.generationId)).toMatchObject({
      leaseId: "lease-retune-drain",
      generationId: status2.generationId,
      generationDir: gen2.generationDir,
      state: "stopped",
    });

    await manager.shutdown();
    expect(manager.status("lease-retune-drain", status2.generationId)).toBeNull();
    expect(fs.removed).toContain(gen2.generationDir);
  });
});
