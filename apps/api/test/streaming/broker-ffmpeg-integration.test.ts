import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { TunerBroker, type StreamDriver } from "../../src/sessions/index.js";
import {
  FfmpegHlsManager,
  FfmpegStreamDriver,
  StreamConflictError,
  createFfmpegStreamDriver,
  type ChildProcessLike,
  type Clock,
  type FsHelpers,
  type SpawnOptionsLike,
  type TimerHandle,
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

async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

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

class FakeChildProcess extends EventEmitter implements ChildProcessLike {
  pid: number | undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stderr = new PassThrough();
  signalsReceived: Array<NodeJS.Signals | number | undefined> = [];
  forceKillReturnsFalse = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalsReceived.push(signal);
    if (this.forceKillReturnsFalse || this.exitCode !== null || this.signalCode !== null) {
      return false;
    }
    this.killed = true;
    const effectiveSignal: NodeJS.Signals =
      typeof signal === "string" ? signal : "SIGTERM";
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
}

class MemoryFs implements FsHelpers {
  readonly dirs = new Set<string>();
  readonly files = new Map<string, string>();
  readonly removed: string[] = [];

  async lstat() {
    return { uid: process.geteuid!(), mode: 0o700, isDirectory: () => true };
  }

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
  streamUrl: string;
}

function createIntegrationHarness() {
  const clock = new FakeClock();
  const fs = new MemoryFs();
  const spawnCalls: SpawnCall[] = [];
  let nextPid = 6000;
  let randCounter = 1;
  let idCounter = 1;
  const brokerRef: { current: TunerBroker | null } = { current: null };

  const manager = new FfmpegHlsManager({
    tunerBaseUrl: "http://192.168.50.10",
    ffmpegPath: "/usr/bin/ffmpeg",
    readinessTimeoutMs: 5_000,
    readinessPollIntervalMs: 100,
    stopGraceMs: 2_000,
    cleanupGraceMs: 10_000,
    clock,
    fs,
    randomHex: () => `int000${randCounter++}`,
    onUnexpectedExit: (event) => brokerRef.current?.handleStreamExit(event.leaseId, event.generationId),
    onConfirmedStop: (event) => brokerRef.current?.handleConfirmedStop(event.leaseId, event.generationId),
    spawn: (command, args, options) => {
      const child = new FakeChildProcess(nextPid++);
      const lastArg = args[args.length - 1] ?? "";
      const generationDir = path.dirname(path.dirname(lastArg));
      const inputIdx = args.indexOf("-i");
      const streamUrl = inputIdx >= 0 ? (args[inputIdx + 1] ?? "") : "";
      spawnCalls.push({ command, args, options, child, generationDir, streamUrl });
      return child;
    },
  });

  const driver: StreamDriver = createFfmpegStreamDriver(manager);
  expect(driver).toBeInstanceOf(FfmpegStreamDriver);

  const broker = new TunerBroker({
    tunerIds: ["tuner0", "tuner1"],
    driver,
    clock,
    idleGraceMs: 5_000,
    heartbeatTimeoutMs: 30_000,
    createId: () => `id-${idCounter++}`,
    createToken: () => `tok-${idCounter++}`,
  });
  brokerRef.current = broker;

  return { clock, fs, spawnCalls, manager, driver, broker };
}

describe("TunerBroker + FfmpegStreamDriver + FfmpegHlsManager integration", () => {
  it("enforces generation-checked retune and stop through FfmpegStreamDriver", async () => {
    const { clock, fs, spawnCalls, manager, driver } = createIntegrationHarness();

    const startPromise = driver.start({
      leaseId: "lease-direct",
      tunerId: "tuner0",
      channelId: "2.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const gen1 = await startPromise;

    expect(spawnCalls[0].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v2.1");

    // Stale previousGeneration rejects and leaves gen1 active.
    await expect(
      driver.retune({
        leaseId: "lease-direct",
        tunerId: "tuner0",
        channelId: "4.1",
        previousGeneration: "gen-stale-999",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);
    expect(manager.status("lease-direct")?.generationId).toBe(gen1.generation);

    // Matching previousGeneration retunes cleanly with the requested single HLS variant.
    const retunePromise = driver.retune({
      leaseId: "lease-direct",
      tunerId: "tuner0",
      channelId: "4.1",
      quality: "540p",
      previousGeneration: gen1.generation,
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    const gen2 = await retunePromise;

    expect(gen2.generation).not.toBe(gen1.generation);
    expect(spawnCalls[1].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v4.1");
    expect(spawnCalls[1].args).toContain("v:0,a:0,name:540p");
    expect(manager.status("lease-direct")?.variants).toEqual(["540p"]);

    // Stale stop is a safe no-op.
    await driver.stop({
      leaseId: "lease-direct",
      tunerId: "tuner0",
      generation: gen1.generation,
    });
    expect(manager.status("lease-direct")?.generationId).toBe(gen2.generation);

    // Matching stop terminates gen2.
    await driver.stop({
      leaseId: "lease-direct",
      tunerId: "tuner0",
      generation: gen2.generation,
    });
    expect(manager.status("lease-direct")).toBeNull();

    await manager.shutdown();
  });

  it("keeps a broker lease until a retried FFmpeg stop confirms process exit", async () => {
    const { clock, fs, spawnCalls, manager, broker } = createIntegrationHarness();

    const tunePromise = broker.tune({ channelId: "2.1" });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const tuned = await tunePromise;
    expect(tuned.ok).toBe(true);
    if (!tuned.ok) {
      throw new Error("Expected initial tune to succeed");
    }

    const child = spawnCalls[0].child;
    child.forceKillReturnsFalse = true;
    await broker.leave(tuned.session.viewerToken);

    // The first grace stop exhausts SIGTERM + SIGKILL without confirming exit.
    await clock.advanceBy(8_000);
    expect(manager.status(tuned.session.leaseId, tuned.session.generation)?.state).toBe(
      "stopping",
    );
    expect(child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // The broker's retry must call the manager again and wait for a real exit.
    child.forceKillReturnsFalse = false;
    await clock.advanceBy(5_000);
    expect(child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);

    const replacementPromise = broker.tune({ channelId: "2.1" });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await expect(replacementPromise).resolves.toMatchObject({ ok: true });

    await manager.shutdown();
    broker.dispose();
  });

  it("handles start, same-channel follower join, controller retune on same explicit tuner, and idle stop", async () => {
    const { clock, fs, spawnCalls, manager, broker } = createIntegrationHarness();

    // 1. Start stream for channel 2.1.
    const tune1Promise = broker.tune({ channelId: "2.1" });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v2.1");

    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const tune1 = await tune1Promise;
    expect(tune1.ok).toBe(true);
    if (!tune1.ok) {
      throw new Error("Expected tune1 to succeed");
    }
    expect(tune1.session.role).toBe("controller");
    expect(tune1.session.tunerId).toBe("tuner0");
    expect(tune1.session.generation).toBe(manager.status(tune1.session.leaseId)?.generationId);

    // 2. Same-channel join reuses the existing lease and FFmpeg process.
    const tune2 = await broker.tune({ channelId: "2.1" });
    expect(tune2.ok).toBe(true);
    if (!tune2.ok) {
      throw new Error("Expected tune2 to succeed");
    }
    expect(spawnCalls).toHaveLength(1);
    expect(tune2.session.role).toBe("follower");
    expect(tune2.session.leaseId).toBe(tune1.session.leaseId);
    expect(tune2.session.tunerId).toBe("tuner0");
    expect(tune2.session.generation).toBe(tune1.session.generation);

    // 3. Controller retunes on the same explicit tuner0 to channel 4.1.
    const retunePromise = broker.changeChannel(tune1.session.viewerToken, "4.1");
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0].child.signalsReceived).toContain("SIGTERM");
    expect(spawnCalls[1].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v4.1");

    // While gen2 is starting, active lease status is null, but exact gen1 remains statusable for HLS drain.
    expect(manager.status(tune1.session.leaseId)).toBeNull();
    expect(manager.status(tune1.session.leaseId, tune1.session.generation)).toMatchObject({
      leaseId: tune1.session.leaseId,
      generationId: tune1.session.generation,
      generationDir: spawnCalls[0].generationDir,
      state: "stopped",
    });

    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    const retuned = await retunePromise;
    expect(retuned.ok).toBe(true);
    if (!retuned.ok) {
      throw new Error("Expected retune to succeed");
    }
    expect(retuned.session.leaseId).toBe(tune1.session.leaseId);
    expect(retuned.session.tunerId).toBe("tuner0");
    expect(retuned.session.channelId).toBe("4.1");
    expect(retuned.session.generation).not.toBe(tune1.session.generation);
    expect(retuned.session.generation).toBe(manager.status(tune1.session.leaseId)?.generationId);
    expect(manager.status(tune1.session.leaseId, retuned.session.generation)?.state).toBe("running");
    expect(manager.status(tune1.session.leaseId, tune1.session.generation)?.state).toBe("stopped");

    // Quality change to "540p" and "360p" retunes FFmpeg to encode only the selected HLS variant.
    const q1Promise = broker.changeQuality(tune1.session.viewerToken, "540p");
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(3);
    expect(spawnCalls[2].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v4.1");
    expect(spawnCalls[2].args).toContain("v:0,a:0,name:540p");
    expect(spawnCalls[2].args).not.toContain("-b:v:1");
    fs.writeFixtureFiles(spawnCalls[2].generationDir);
    await clock.advanceBy(100);
    const q1 = await q1Promise;
    expect(q1.ok).toBe(true);
    expect(manager.status(tune1.session.leaseId)?.variants).toEqual(["540p"]);

    // Requesting the same quality is a no-op and does not restart FFmpeg.
    const sameQuality = await broker.changeQuality(tune1.session.viewerToken, "540p");
    expect(sameQuality.ok).toBe(true);
    expect(spawnCalls).toHaveLength(3);

    const q2Promise = broker.changeQuality(tune1.session.viewerToken, "360p");
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(4);
    expect(spawnCalls[3].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v4.1");
    expect(spawnCalls[3].args).toContain("v:0,a:0,name:360p");
    expect(spawnCalls[3].args).not.toContain("-b:v:1");
    fs.writeFixtureFiles(spawnCalls[3].generationDir);
    await clock.advanceBy(100);
    const q2 = await q2Promise;
    expect(q2.ok).toBe(true);
    if (!q2.ok) {
      throw new Error("Expected q2 to succeed");
    }
    expect(manager.status(tune1.session.leaseId)?.variants).toEqual(["360p"]);

    // 4. Both viewers leave -> after idleGraceMs, broker stops FFmpeg generation.
    await broker.leave(tune1.session.viewerToken);
    await broker.leave(tune2.session.viewerToken);
    expect(manager.status(tune1.session.leaseId)).not.toBeNull();

    await clock.advanceBy(5_000);
    expect(spawnCalls[3].child.signalsReceived).toContain("SIGTERM");
    expect(manager.status(tune1.session.leaseId)).toBeNull();
    expect(manager.status(tune1.session.leaseId, q2.session.generation)).toMatchObject({
      leaseId: tune1.session.leaseId,
      generationId: q2.session.generation,
      generationDir: spawnCalls[3].generationDir,
      state: "stopped",
    });
    expect(broker.getSnapshot().leases).toHaveLength(0);

    // After cleanupGraceMs, HLS generation directory and retired lookup are removed.
    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(spawnCalls[3].generationDir);
    expect(manager.status(tune1.session.leaseId, q2.session.generation)).toBeNull();

    broker.dispose();
    await manager.shutdown();
  });

  it("invokes broker.handleStreamExit on unexpected FFmpeg exit and frees the tuner", async () => {
    const { clock, fs, spawnCalls, manager, broker } = createIntegrationHarness();

    const tunePromise = broker.tune({ channelId: "7.1" });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const tune = await tunePromise;
    expect(tune.ok).toBe(true);
    if (!tune.ok) {
      throw new Error("Expected tune to succeed");
    }

    // Simulate unexpected FFmpeg crash.
    spawnCalls[0].child.emitExit(255);
    await flushMicrotasks();

    expect(manager.status(tune.session.leaseId)).toBeNull();
    expect(broker.getSnapshot().leases).toHaveLength(0);
    expect(broker.getSession(tune.session.viewerToken)).toBeUndefined();

    // Tuner0 is free again for a new tune.
    const nextTunePromise = broker.tune({ channelId: "9.1" });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v9.1");
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    const nextTune = await nextTunePromise;
    expect(nextTune.ok).toBe(true);
    if (nextTune.ok) {
      expect(nextTune.session.tunerId).toBe("tuner0");
    }

    broker.dispose();
    await manager.shutdown();
  });

  it("releases a stopPending broker lease immediately when a lingering FFmpeg exit is confirmed without waiting for retry backoff", async () => {
    const { clock, fs, spawnCalls, manager, broker } = createIntegrationHarness();
    broker.setTunerIds(["tuner0"]);

    const tunePromise = broker.tune({ channelId: "2.1" });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const tuned = await tunePromise;
    expect(tuned.ok).toBe(true);
    if (!tuned.ok) {
      throw new Error("Expected initial tune to succeed");
    }

    const child = spawnCalls[0].child;
    child.forceKillReturnsFalse = true;
    await broker.leave(tuned.session.viewerToken);

    // Grace stop times out (5s idleGrace + 2s stopGrace + 1s SIGKILL timeout), leaving lease stopPending.
    await clock.advanceBy(8_000);
    expect(manager.status(tuned.session.leaseId, tuned.session.generation)?.state).toBe(
      "stopping",
    );
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(await broker.tune({ channelId: "4.1" })).toEqual({ ok: false, reason: "busy" });

    // Late FFmpeg exit before broker's retry timer fires immediately releases the broker lease.
    child.emitExit(null, "SIGKILL");
    await flushMicrotasks();

    expect(manager.status(tuned.session.leaseId, tuned.session.generation)?.state).toBe(
      "stopped",
    );
    expect(manager.getOccupiedTuners()).toEqual([]);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    // Tuner0 is immediately reusable without waiting for the 5s broker retry timer.
    const nextTunePromise = broker.tune({ channelId: "4.1" });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1].streamUrl).toBe("http://192.168.50.10:5004/tuner0/v4.1");
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    const nextTune = await nextTunePromise;
    expect(nextTune.ok).toBe(true);
    if (nextTune.ok) {
      expect(nextTune.session.tunerId).toBe("tuner0");
      expect(nextTune.session.channelId).toBe("4.1");
    }

    broker.dispose();
    await manager.shutdown();
  });
});
