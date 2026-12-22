import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HLS_OUTPUT_ROOT,
  FfmpegHlsManager,
  StreamConflictError,
  StreamReadinessError,
  StreamStopError,
  TranscodeUnavailableError,
  buildFfmpegHlsArgs,
  createGenerationId,
  type ChildProcessLike,
  type Clock,
  type FsHelpers,
  type ResolvedTranscodeProfile,
  type SpawnOptionsLike,
  type StreamLogger,
  type TimerHandle,
  type ConfirmedStreamStopEvent,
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

async function flushMicrotasks(rounds = 32): Promise<void> {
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
  forceKillThrows = false;

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signalsReceived.push(signal);
    if (this.forceKillThrows) {
      throw new Error("EPERM: kill failed");
    }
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

  async lstat(dirPath: string) {
    return {
      uid: process.geteuid!(),
      mode: dirPath === "/tmp" ? 0o1777 : 0o700,
      isDirectory: () => true,
    };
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
}

function createHarness(overrides?: {
  onUnexpectedExit?: (event: UnexpectedStreamExitEvent) => void | Promise<void>;
  onConfirmedStop?: (event: ConfirmedStreamStopEvent) => void | Promise<void>;
  cleanupGraceMs?: number;
  transcodeProfile?: ResolvedTranscodeProfile;
  resolveTranscodeProfile?: (signal?: AbortSignal) => Promise<ResolvedTranscodeProfile>;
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
    cleanupGraceMs: overrides?.cleanupGraceMs ?? 10_000,
    maxStderrBytes: 256,
    clock,
    fs,
    logger,
    onUnexpectedExit: overrides?.onUnexpectedExit,
    onConfirmedStop: overrides?.onConfirmedStop,
    transcodeProfile: overrides?.transcodeProfile,
    resolveTranscodeProfile: overrides?.resolveTranscodeProfile,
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

describe("HLS output directories", () => {
  const request = { leaseId: "lease-1", tunerId: "tuner0", channel: "2.1" };
  let base: string;
  let root: string;
  let manager: FfmpegHlsManager;
  const spawn = vi.fn((_command: string, args: readonly string[]) => {
    const dir = path.dirname(path.dirname(args.at(-1)!));
    writeFileSync(path.join(dir, "master.m3u8"), VALID_MASTER);
    writeFileSync(path.join(dir, "720p/index.m3u8"), VALID_VARIANT);
    writeFileSync(path.join(dir, "720p/seg_00000.ts"), "mpegts-data");
    return new FakeChildProcess(4100);
  });

  beforeEach(async () => {
    base = await mkdtemp(path.join(await realpath(tmpdir()), "subcarrier-hls-"));
    root = path.join(base, "service", "hls");
    spawn.mockClear();
    manager = new FfmpegHlsManager({
      tunerBaseUrl: "http://tuner.test",
      hlsOutputRoot: root,
      clock: new FakeClock(0),
      randomHex: () => "fixture",
      spawn,
    });
  });

  afterEach(async () => {
    await manager.shutdown();
    await rm(base, { recursive: true, force: true });
  });

  it("creates private output under a sticky parent and cleans only the ready generation", async () => {
    await chmod(base, 0o1777);
    const status = await manager.start(request);
    expect(status.state).toBe("running");
    expect(status.generationDir).toBe(path.join(root, status.generationId));
    const { generationDir } = status;
    for (const dir of [path.dirname(root), root, generationDir, path.join(generationDir, "720p")]) {
      const info = await lstat(dir);
      expect(info.isDirectory()).toBe(true);
      expect(info.uid).toBe(process.geteuid!());
      expect(info.mode & 0o777).toBe(0o700);
    }
    await manager.shutdown();
    expect(await readdir(root)).toEqual([]);
  });

  it("shares a new private root across simultaneous starts without sharing generations", async () => {
    const [first, second] = await Promise.all([
      manager.start(request),
      manager.start({ ...request, leaseId: "lease-2", tunerId: "tuner1" }),
    ]);
    expect(first.generationId).not.toBe(second.generationId);
    expect((await readdir(root)).sort()).toEqual([first.generationId, second.generationId].sort());
    await manager.shutdown();
    expect(await readdir(root)).toEqual([]);
  });

  it("does not recreate missing output during cleanup", async () => {
    await manager.start(request);
    await rm(root, { recursive: true });
    await manager.shutdown();
    expect(await readdir(path.dirname(root))).toEqual([]);
  });

  it("never adopts or removes an existing generation on a name collision", async () => {
    const id = createGenerationId({ nowMs: 0, sequence: 1, randomHex: "fixture" });
    const dir = path.join(root, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await expect(manager.start(request)).rejects.toMatchObject({ code: "EEXIST" });
    expect(spawn).not.toHaveBeenCalled();
    await manager.shutdown();
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(["ancestor", "root"])("rechecks the %s before allocation and shutdown cleanup", async (part) => {
    const first = await manager.start(request);
    await chmod(part === "root" ? root : base, 0o770);
    await expect(manager.start({ ...request, leaseId: "lease-2", tunerId: "tuner1" }))
      .rejects.toThrow(/unsafe HLS output/i);
    expect(spawn).toHaveBeenCalledTimes(1);
    await manager.shutdown();
    expect(await readdir(root)).toEqual([first.generationId]);
    expect(manager.getOccupiedTuners()).toEqual([]);
  });

  it("skips unsafe retired output but still removes the active generation at shutdown", async () => {
    const first = await manager.start(request);
    const next = await manager.retune({ ...request, channel: "4.1" });
    expect(manager.status(request.leaseId, first.generationId)).not.toBeNull();
    expect(manager.status(request.leaseId)?.generationId).toBe(next.generationId);
    await chmod(first.generationDir, 0o750);
    await manager.shutdown();
    expect(manager.status(request.leaseId, first.generationId)).toBeNull();
    expect(await readdir(root)).toEqual([first.generationId]);
  });

  it("refuses a writable non-sticky ancestor before creating any descendants", async () => {
    await chmod(base, 0o770);
    await expect(manager.start(request)).rejects.toThrow(/unsafe HLS output/i);
    expect(spawn).not.toHaveBeenCalled();
    expect(await readdir(base)).toEqual([]);
  });

  it("rejects a non-private mounted root without changing its permissions", async () => {
    await mkdir(root, { recursive: true });
    await chmod(root, 0o750);
    await expect(manager.start(request)).rejects.toThrow(/unsafe HLS output/i);
    expect(spawn).not.toHaveBeenCalled();
    expect((await lstat(root)).mode & 0o777).toBe(0o750);
    expect(await readdir(root)).toEqual([]);
  });

  it.each(["parent", "root"])("requires a real directory rather than a linked %s", async (part) => {
    const storage = path.join(base, "storage");
    await mkdir(storage, { mode: 0o700 });
    if (part === "root") await mkdir(path.dirname(root));
    await symlink(storage, part === "root" ? root : path.dirname(root), "dir");
    await expect(manager.start(request)).rejects.toThrow(/unsafe HLS output/i);
    expect(spawn).not.toHaveBeenCalled();
    expect(await readdir(storage)).toEqual([]);
  });
});

describe("FfmpegHlsManager", () => {
  it("rolls back only the newly allocated generation if variant creation fails", async () => {
    const { manager, fs, spawnCalls } = createHarness();
    const mkdir = fs.mkdir.bind(fs);
    fs.mkdir = async (dir) => {
      if (dir.endsWith("/720p")) throw new Error("variant unavailable");
      return mkdir(dir);
    };
    await expect(manager.start({ leaseId: "lease-1", tunerId: "tuner0", channel: "2.1" }))
      .rejects.toThrow("variant unavailable");
    expect(spawnCalls).toHaveLength(0);
    expect(fs.removed).toHaveLength(1);
    expect(path.dirname(fs.removed[0])).toBe(DEFAULT_HLS_OUTPUT_ROOT);
    expect(fs.dirs.size).toBe(0);
  });

  it.each([path.dirname(DEFAULT_HLS_OUTPUT_ROOT), DEFAULT_HLS_OUTPUT_ROOT])(
    "rejects foreign ownership of %s even with owner-only permissions",
    async (foreign) => {
      const { manager, fs, spawnCalls } = createHarness();
      const local = await fs.lstat(foreign);
      fs.lstat = async (dir) => dir === foreign ? { ...local, uid: local.uid + 1 } : local;
      await expect(manager.start({ leaseId: "lease-1", tunerId: "tuner0", channel: "2.1" }))
        .rejects.toThrow(/unsafe HLS output/i);
      expect(spawnCalls).toHaveLength(0);
      expect(fs.dirs.size).toBe(0);
      expect(fs.removed).toEqual([]);
    },
  );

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

    // Writing the requested variant playlist + first segment resolves readiness.
    fs.files.set(path.join(call.generationDir, "720p", "index.m3u8"), VALID_VARIANT);
    fs.files.set(path.join(call.generationDir, "720p", "seg_00000.ts"), "ts-bytes");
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
      variants: ["720p"],
      pid: call.child.pid,
    });
    expect(manager.status("lease-1")).toEqual(status);
    expect(manager.status()).toEqual([status]);

    // Logs must never leak the private tuner IP or stream URL.
    expect(JSON.stringify(logs)).not.toContain("192.168.77.42");

    await manager.shutdown();
  });

  it("spawns ffmpeg for a single requested variant and only checks readiness for that variant", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-540",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["540p"],
    });

    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(1);
    const call = spawnCalls[0];
    expect(call.args).toEqual(
      buildFfmpegHlsArgs({
        streamUrl: "http://192.168.77.42:5004/tuner0/v2.1",
        generationDir: call.generationDir,
        variants: ["540p"],
      }),
    );

    fs.files.set(path.join(call.generationDir, "master.m3u8"), VALID_MASTER);
    fs.files.set(path.join(call.generationDir, "540p", "index.m3u8"), VALID_VARIANT);
    fs.files.set(path.join(call.generationDir, "540p", "seg_00000.ts"), "ts-bytes");
    await clock.advanceBy(100);

    const status = await startPromise;
    expect(status.variants).toEqual(["540p"]);
    expect(fs.dirs.has(path.join(call.generationDir, "540p"))).toBe(true);
    expect(fs.dirs.has(path.join(call.generationDir, "720p"))).toBe(false);
    expect(fs.dirs.has(path.join(call.generationDir, "360p"))).toBe(false);

    // Invalid variants during retune reject without tearing down the active generation.
    await expect(
      manager.retune({
        leaseId: "lease-540",
        tunerId: "tuner0",
        channel: "2.1",
        variants: [],
      }),
    ).rejects.toThrow(/at least one/i);
    expect(manager.status("lease-540")?.generationId).toBe(status.generationId);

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

    // Old generation directory is preserved for the full cleanup grace window starting after gen2 readiness.
    await clock.advanceBy(9_999);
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

  it("does not resolve stop when kill returns false on a live child and rejects with StreamStopError after hard timeout", async () => {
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

    let settled = false;
    const stopPromise = manager.stop("lease-kill-false");
    const rejection = expect(stopPromise).rejects.toThrow(StreamStopError);
    void stopPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flushMicrotasks();

    // Must not resolve immediately when kill("SIGTERM") returns false on a live child.
    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(settled).toBe(false);

    // After stopGraceMs, SIGKILL is attempted; still must not settle before hard timeout.
    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(settled).toBe(false);

    // After hard timeout following SIGKILL, stop rejects with StreamStopError.
    await clock.advanceBy(1_000);
    await rejection;
    expect(settled).toBe(true);
    expect(manager.status("lease-kill-false")).toBeNull();
  });

  it("does not resolve stop when kill throws on a live child and rejects with StreamStopError after hard timeout", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-kill-throws",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    await startPromise;

    call.child.forceKillThrows = true;

    let settled = false;
    const stopPromise = manager.stop("lease-kill-throws");
    const rejection = expect(stopPromise).rejects.toThrow(StreamStopError);
    void stopPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(settled).toBe(false);

    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(settled).toBe(false);

    await clock.advanceBy(1_000);
    await rejection;
    expect(settled).toBe(true);
  });

  it("does not resolve stop on a live child error event and resolves only when exit is confirmed", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-stop-error-then-exit",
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
    const stopPromise = manager.stop("lease-stop-error-then-exit").then(() => {
      resolved = true;
    });
    await flushMicrotasks();

    // Emit an error while child is still live — must not resolve stop or throw uncaught.
    expect(() => {
      call.child.emitError(new Error("EPIPE while stopping"));
    }).not.toThrow();
    await flushMicrotasks();
    expect(resolved).toBe(false);

    // Still not resolved after SIGKILL is sent.
    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(resolved).toBe(false);

    // Confirmed exit before hard timeout resolves stop.
    call.child.emitExit(null, "SIGKILL");
    await stopPromise;
    expect(resolved).toBe(true);
    expect(manager.status("lease-stop-error-then-exit")).toBeNull();
  });

  it("rejects stop with StreamStopError after a hard timeout following SIGKILL when child never emits exit", async () => {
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

    let settled = false;
    const stopPromise = manager.stop("lease-unkillable");
    const rejection = expect(stopPromise).rejects.toThrow(StreamStopError);
    void stopPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM"]);
    expect(settled).toBe(false);

    // After stopGraceMs, SIGKILL is sent.
    await clock.advanceBy(2_000);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(settled).toBe(false);

    // After hard timeout following SIGKILL, stop rejects with StreamStopError.
    await clock.advanceBy(1_000);
    await rejection;
    expect(settled).toBe(true);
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

    // Old generation remains statusable for the full cleanup grace window after gen2 readiness.
    await clock.advanceBy(9_999);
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

  it("keeps tuner busy and avoids premature cleanup when stop fails to confirm exit, and releases tuner if child exits later", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-stuck-stop",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    call.child.forceKillReturnsFalse = true;

    const stopPromise = manager.stop("lease-stuck-stop");
    const rejection = expect(stopPromise).rejects.toThrow(StreamStopError);
    await flushMicrotasks();

    // Live child error during failed stop must not prematurely resolve.
    call.child.emitError(new Error("EPIPE while stuck"));
    await clock.advanceBy(3_000);
    await rejection;

    // Retired generation remains in stopping state and directory is NOT cleaned prematurely.
    expect(manager.status("lease-stuck-stop", status1.generationId)?.state).toBe("stopping");
    await clock.advanceBy(10_000);
    expect(fs.removed).not.toContain(call.generationDir);

    // Tuner0 must remain reserved so no new stream overlaps the lingering FFmpeg process.
    await expect(
      manager.start({
        leaseId: "lease-overlap",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);

    // A different tuner (tuner1) is unaffected.
    const t1Start = manager.start({
      leaseId: "lease-other-tuner",
      tunerId: "tuner1",
      channel: "7.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await t1Start;

    // If the lingering child finally exits later, tuner0 is freed and cleanup runs after grace.
    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();

    const retryStart = manager.start({
      leaseId: "lease-after-late-exit",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(3);
    fs.writeFixtureFiles(spawnCalls[2].generationDir);
    await clock.advanceBy(100);
    await retryStart;

    await clock.advanceBy(9_899);
    expect(fs.removed).not.toContain(call.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call.generationDir);

    await manager.shutdown();
  });

  it("retries a lingering stop and waits for the child exit before freeing the tuner", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-retry-stuck-stop",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    call.child.forceKillReturnsFalse = true;
    const firstStop = manager.stop("lease-retry-stuck-stop", status.generationId);
    const firstRejection = expect(firstStop).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await firstRejection;

    call.child.forceKillReturnsFalse = false;
    call.child.ignoreSigkill = true;
    let retrySettled = false;
    const retryStop = manager
      .stop("lease-retry-stuck-stop", status.generationId)
      .then(() => {
        retrySettled = true;
      });
    await flushMicrotasks();

    expect(retrySettled).toBe(false);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);
    await expect(
      manager.start({
        leaseId: "lease-still-reserved",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    call.child.emitExit(null, "SIGKILL");
    await retryStop;
    expect(retrySettled).toBe(true);

    const replacement = manager.start({
      leaseId: "lease-replacement-after-retry",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await replacement;

    await manager.shutdown();
  });

  it("keeps tuner busy, skips replacement spawn, and avoids premature cleanup when retune fails to confirm old child exit", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-stuck-retune",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    gen1.child.ignoreSigterm = true;
    gen1.child.ignoreSigkill = true;
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    const retunePromise = manager.retune({
      leaseId: "lease-stuck-retune",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    const rejection = expect(retunePromise).rejects.toThrow(StreamStopError);
    await flushMicrotasks();

    await clock.advanceBy(3_000);
    await rejection;

    // Replacement must never have been spawned.
    expect(spawnCalls).toHaveLength(1);
    // Old directory must not be cleaned prematurely.
    await clock.advanceBy(10_000);
    expect(fs.removed).not.toContain(gen1.generationDir);
    // Tuner0 must still be reserved.
    await expect(
      manager.start({
        leaseId: "lease-after-stuck-retune",
        tunerId: "tuner0",
        channel: "9.1",
      }),
    ).rejects.toThrow(StreamConflictError);
  });

  it("keeps tuner busy and avoids premature cleanup without unhandled rejection when active child error stop fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const { clock, fs, spawnCalls, logs, manager } = createHarness();

      const startPromise = manager.start({
        leaseId: "lease-err-stuck",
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

      call.child.emitError(new Error("EPIPE"));
      await flushMicrotasks();

      // Advance past stopGraceMs + SIGKILL watchdog + cleanupGraceMs.
      await clock.advanceBy(3_000);
      await clock.advanceBy(10_000);
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toHaveLength(0);
      expect(fs.removed).not.toContain(call.generationDir);
      expect(
        logs.some((entry) => entry.level === "error" && entry.message.includes("exit")),
      ).toBe(true);

      await expect(
        manager.start({
          leaseId: "lease-after-err-stuck",
          tunerId: "tuner0",
          channel: "4.1",
        }),
      ).rejects.toThrow(StreamConflictError);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("starts old retired generation drain grace only after replacement readiness, even when replacement startup exceeds cleanupGraceMs", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness({ cleanupGraceMs: 1_000 });

    const startPromise = manager.start({
      leaseId: "lease-slow-retune",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    const retunePromise = manager.retune({
      leaseId: "lease-slow-retune",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    const gen2 = spawnCalls[1];

    // Advance 2_500ms (> cleanupGraceMs of 1_000ms) while gen2 is still starting.
    await clock.advanceBy(2_500);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(manager.status("lease-slow-retune", status1.generationId)).toMatchObject({
      generationId: status1.generationId,
      state: "stopped",
    });

    // Now bring gen2 to readiness.
    fs.writeFixtureFiles(gen2.generationDir);
    await clock.advanceBy(100);
    const status2 = await retunePromise;
    expect(status2.channel).toBe("4.1");

    // Full cleanupGraceMs (1_000ms) must run starting from gen2 readiness.
    await clock.advanceBy(999);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(manager.status("lease-slow-retune", status1.generationId)).not.toBeNull();

    await clock.advanceBy(1);
    expect(fs.removed).toContain(gen1.generationDir);
    expect(manager.status("lease-slow-retune", status1.generationId)).toBeNull();

    await manager.shutdown();
  });

  it("schedules old retired generation cleanup immediately before propagating replacement failure, not at stop time", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness({ cleanupGraceMs: 1_000 });

    const startPromise = manager.start({
      leaseId: "lease-slow-fail-retune",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const gen1 = spawnCalls[0];
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;

    const retunePromise = manager.retune({
      leaseId: "lease-slow-fail-retune",
      tunerId: "tuner0",
      channel: "4.1",
      expectedGenerationId: status1.generationId,
    });
    const rejection = expect(retunePromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();
    const gen2 = spawnCalls[1];

    // Wait longer than cleanupGraceMs before replacement fails.
    await clock.advanceBy(2_000);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(manager.status("lease-slow-fail-retune", status1.generationId)).not.toBeNull();

    // Now replacement fails.
    gen2.child.emitExit(1);
    await rejection;

    expect(fs.removed).toContain(gen2.generationDir);
    expect(fs.removed).not.toContain(gen1.generationDir);

    // Full cleanupGraceMs (1_000ms) starts at failure time.
    await clock.advanceBy(999);
    expect(fs.removed).not.toContain(gen1.generationDir);

    await clock.advanceBy(1);
    expect(fs.removed).toContain(gen1.generationDir);
    expect(manager.status("lease-slow-fail-retune", status1.generationId)).toBeNull();

    await manager.shutdown();
  });

  it("retains lingering stop cleanup when shutdown rejects after hard timeout and removes generation dirs on late exit", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    // 1. Active generation on tuner0 that ignores SIGTERM and SIGKILL.
    const activeStart = manager.start({
      leaseId: "lease-sd-active",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const activeCall = spawnCalls[0];
    fs.writeFixtureFiles(activeCall.generationDir);
    await clock.advanceBy(100);
    await activeStart;
    activeCall.child.ignoreSigterm = true;
    activeCall.child.ignoreSigkill = true;

    // 2. Already-stopping generation on tuner2 (via active child error) that ignores SIGTERM and SIGKILL.
    const stoppingStart = manager.start({
      leaseId: "lease-sd-stopping",
      tunerId: "tuner2",
      channel: "7.1",
    });
    await flushMicrotasks();
    const stoppingCall = spawnCalls[1];
    fs.writeFixtureFiles(stoppingCall.generationDir);
    await clock.advanceBy(100);
    await stoppingStart;
    stoppingCall.child.ignoreSigterm = true;
    stoppingCall.child.ignoreSigkill = true;
    stoppingCall.child.emitError(new Error("EPIPE before shutdown"));
    await flushMicrotasks();

    // 3. Starting generation on tuner1 that ignores SIGTERM and SIGKILL.
    const startingPromise = manager.start({
      leaseId: "lease-sd-starting",
      tunerId: "tuner1",
      channel: "5.1",
    });
    const startingRejection = expect(startingPromise).rejects.toThrow();
    await flushMicrotasks();
    const startingCall = spawnCalls[2];
    startingCall.child.ignoreSigterm = true;
    startingCall.child.ignoreSigkill = true;

    // Shutdown must reject after hard timeout (stopGraceMs + SIGKILL watchdog).
    const shutdownPromise = manager.shutdown();
    const shutdownRejection = expect(shutdownPromise).rejects.toThrow(StreamStopError);

    await clock.advanceBy(3_000);
    await shutdownRejection;
    await startingRejection;

    // Generation directories must NOT be removed while children are still alive.
    expect(fs.removed).not.toContain(activeCall.generationDir);
    expect(fs.removed).not.toContain(startingCall.generationDir);
    expect(fs.removed).not.toContain(stoppingCall.generationDir);

    // Once each child exits later, its generation directory is cleaned up.
    activeCall.child.emitExit(null, "SIGKILL");
    startingCall.child.emitExit(null, "SIGKILL");
    stoppingCall.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();

    expect(fs.removed).toContain(activeCall.generationDir);
    expect(fs.removed).toContain(startingCall.generationDir);
    expect(fs.removed).toContain(stoppingCall.generationDir);
  });

  it("keeps tuner reserved and generation dir until late exit when readiness rollback cannot confirm stop, preserving the original readiness error", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-rollback-stuck",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    // Trigger readiness timeout (5_000ms) followed by rollback stop hard timeout (2_000ms + 1_000ms).
    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rejection;

    // Stop failure must be logged, directory kept, and tuner0 kept reserved.
    expect(
      logs.some(
        (entry) =>
          entry.level === "error" &&
          entry.message.includes("failed to confirm ffmpeg process exit"),
      ),
    ).toBe(true);

    await clock.advanceBy(10_000);
    expect(fs.removed).not.toContain(call.generationDir);

    await expect(
      manager.start({
        leaseId: "lease-overlap-rollback",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);
    expect(spawnCalls).toHaveLength(1);

    // Late exit releases tuner0 and schedules directory cleanup.
    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();

    const replacement = manager.start({
      leaseId: "lease-after-rollback-exit",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await replacement;

    await clock.advanceBy(9_899);
    expect(fs.removed).not.toContain(call.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call.generationDir);

    await manager.shutdown();
  });

  it("omits raw child error and kill error text from StreamStopError and uses a generic process signaling failed marker", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness();

    // Case 1: child emits an error event containing a synthetic secret and private URL during stop.
    const start1 = manager.start({
      leaseId: "lease-stop-secret-event",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call1 = spawnCalls[0];
    call1.child.ignoreSigterm = true;
    call1.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call1.generationDir);
    await clock.advanceBy(100);
    await start1;

    const stop1 = manager.stop("lease-stop-secret-event");
    let caught1: unknown;
    const settled1 = stop1.catch((err) => {
      caught1 = err;
    });
    await flushMicrotasks();

    call1.child.emitError(
      new Error("EPIPE secret-token-987654 http://192.168.77.42:5004/tuner0/v2.1"),
    );
    await clock.advanceBy(3_000);
    await settled1;

    expect(caught1).toBeInstanceOf(StreamStopError);
    const stopErr1 = caught1 as StreamStopError;
    expect(stopErr1.message).toContain("process signaling failed");
    expect(stopErr1.message).not.toContain("secret-token-987654");
    expect(stopErr1.message).not.toContain("192.168.77.42");
    expect(stopErr1.message).not.toContain("EPIPE");

    // Case 2: child.kill() throws an error containing a synthetic secret during stop.
    const start2 = manager.start({
      leaseId: "lease-stop-secret-kill",
      tunerId: "tuner1",
      channel: "5.1",
    });
    await flushMicrotasks();
    const call2 = spawnCalls[1];
    fs.writeFixtureFiles(call2.generationDir);
    await clock.advanceBy(100);
    await start2;

    call2.child.kill = () => {
      throw new Error("EPERM kill-secret-554433");
    };

    const stop2 = manager.stop("lease-stop-secret-kill");
    let caught2: unknown;
    const settled2 = stop2.catch((err) => {
      caught2 = err;
    });
    await flushMicrotasks();
    await clock.advanceBy(3_000);
    await settled2;

    expect(caught2).toBeInstanceOf(StreamStopError);
    const stopErr2 = caught2 as StreamStopError;
    expect(stopErr2.message).toContain("process signaling failed");
    expect(stopErr2.message).not.toContain("kill-secret-554433");
    expect(stopErr2.message).not.toContain("EPERM");

    // Neither secret nor private tuner host may appear in manager logs.
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain("secret-token-987654");
    expect(serializedLogs).not.toContain("kill-secret-554433");
    expect(serializedLogs).not.toContain("192.168.77.42");
  });

  it("registers only one late-exit listener across repeated failed stop and shutdown attempts for a lingering generation", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-idempotent-lingering",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    const baselineExitListeners = call.child.listenerCount("exit");
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    // 1st failed stop registers one late-exit listener.
    const stop1 = manager.stop("lease-idempotent-lingering", status.generationId);
    const rej1 = expect(stop1).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej1;
    expect(call.child.listenerCount("exit")).toBe(baselineExitListeners + 1);

    // 2nd and 3rd failed stops must NOT accumulate additional late-exit listeners.
    const stop2 = manager.stop("lease-idempotent-lingering", status.generationId);
    const rej2 = expect(stop2).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej2;
    expect(call.child.listenerCount("exit")).toBe(baselineExitListeners + 1);

    const stop3 = manager.stop("lease-idempotent-lingering", status.generationId);
    const rej3 = expect(stop3).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej3;
    expect(call.child.listenerCount("exit")).toBe(baselineExitListeners + 1);

    // Failed shutdown on the same lingering generation also must not add another listener.
    const shutdownPromise = manager.shutdown();
    const shutdownRej = expect(shutdownPromise).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await shutdownRej;
    expect(call.child.listenerCount("exit")).toBe(baselineExitListeners + 1);

    // Late exit fires cleanup and leaves zero exit listeners.
    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("keeps a single redacting error listener on a lingering child after stop timeout until exit", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness();

    // Readiness rollback leaves no active unexpected-exit listener on the child.
    const startPromise = manager.start({
      leaseId: "lease-late-error",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rejection;

    expect(call.child.listenerCount("exit")).toBe(1);
    expect(call.child.listenerCount("error")).toBe(1);

    // Repeated late errors after stop timeout must not throw uncaught or leak private URLs.
    expect(() => {
      call.child.emitError(
        new Error("EPIPE late-1 on http://192.168.77.42:5004/tuner0/v2.1"),
      );
      call.child.emitError(
        new Error("EIO late-2 on http://192.168.77.42:5004/tuner0/v2.1"),
      );
    }).not.toThrow();

    expect(call.child.listenerCount("error")).toBe(1);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain("192.168.77.42");
    expect(serializedLogs).toContain("<REDACTED_STREAM_URL>");

    // Once the lingering child finally exits, both exit and error listeners are removed.
    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);

    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("keeps only one lingering exit and one lingering error watcher across repeated failed stops and shutdown", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-one-watcher",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    const baselineExit = call.child.listenerCount("exit");
    const baselineError = call.child.listenerCount("error");
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    const stop1 = manager.stop("lease-one-watcher", status.generationId);
    const rej1 = expect(stop1).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej1;
    expect(call.child.listenerCount("exit")).toBe(baselineExit + 1);
    expect(call.child.listenerCount("error")).toBe(baselineError + 1);

    const stop2 = manager.stop("lease-one-watcher", status.generationId);
    const rej2 = expect(stop2).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej2;
    expect(call.child.listenerCount("exit")).toBe(baselineExit + 1);
    expect(call.child.listenerCount("error")).toBe(baselineError + 1);

    const shutdownPromise = manager.shutdown();
    const shutdownRej = expect(shutdownPromise).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await shutdownRej;
    expect(call.child.listenerCount("exit")).toBe(baselineExit + 1);
    expect(call.child.listenerCount("error")).toBe(baselineError + 1);

    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("skips SIGTERM grace and retries SIGKILL directly with bounded watchdog on an already SIGKILL-escalated child", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-escalated-retry",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call = spawnCalls[0];
    fs.writeFixtureFiles(call.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    // 1st stop runs full SIGTERM grace (2_000ms) + SIGKILL watchdog (1_000ms).
    const stop1 = manager.stop("lease-escalated-retry", status.generationId);
    const rej1 = expect(stop1).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await rej1;
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // 2nd stop must skip SIGTERM and immediately retry SIGKILL with bounded 1_000ms watchdog.
    let stop2Settled = false;
    const stop2 = manager.stop("lease-escalated-retry", status.generationId);
    const rej2 = expect(stop2).rejects.toThrow(StreamStopError);
    void stop2.then(
      () => {
        stop2Settled = true;
      },
      () => {
        stop2Settled = true;
      },
    );
    await flushMicrotasks();

    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);
    await clock.advanceBy(999);
    expect(stop2Settled).toBe(false);
    await clock.advanceBy(1);
    await rej2;
    expect(stop2Settled).toBe(true);

    // 3rd stop when SIGKILL now succeeds resolves immediately without waiting stopGraceMs.
    call.child.ignoreSigkill = false;
    await manager.stop("lease-escalated-retry", status.generationId);
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL", "SIGKILL"]);

    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call.generationDir);
  });

  it("arms a manager-owned background retry after failed readiness rollback that frees the tuner and cleans the directory when the child becomes killable", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-bg-retry-rollback",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    // Readiness timeout (5_000ms) + rollback stop timeout (2_000ms + 1_000ms).
    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rejection;

    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    await expect(
      manager.start({
        leaseId: "lease-still-blocked",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    // Child becomes killable; no caller invokes stop(), manager-owned background retry handles it.
    call.child.ignoreSigkill = false;
    await clock.advanceBy(5_000);

    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);

    // Tuner0 is now free without any broker/caller stop() retry.
    const nextStart = manager.start({
      leaseId: "lease-after-bg-retry",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await nextStart;

    // Directory is cleaned up after cleanupGraceMs.
    await clock.advanceBy(9_900);
    expect(fs.removed).toContain(call.generationDir);

    await manager.shutdown();
  });

  it("continues manager-owned background retries with capped exponential backoff on an unkillable child while keeping a single timer and tuner reserved until late exit or shutdown", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-bg-retry-backoff",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rejection;

    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(clock.pendingCount()).toBe(1);

    // Verify capped exponential backoff schedule: 5s, 10s, 20s, 40s, 60s, 60s.
    const expectedDelays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000];
    let expectedSignalCount = 2;
    for (const delayMs of expectedDelays) {
      await clock.advanceBy(delayMs - 1);
      expect(call.child.signalsReceived).toHaveLength(expectedSignalCount);
      await clock.advanceBy(1);
      expectedSignalCount += 1;
      expect(call.child.signalsReceived).toHaveLength(expectedSignalCount);
      // Let the 1_000ms SIGKILL watchdog reject and arm the next single retry timer.
      await clock.advanceBy(1_000);
      expect(clock.pendingCount()).toBe(1);
    }

    // Tuner0 remains reserved and directory is preserved until actual exit.
    expect(fs.removed).not.toContain(call.generationDir);
    await expect(
      manager.start({
        leaseId: "lease-backoff-still-reserved",
        tunerId: "tuner0",
        channel: "4.1",
      }),
    ).rejects.toThrow(StreamConflictError);

    // Late exit clears the retry timer, releases tuner0, and cleans up directory after grace.
    call.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);
    expect(manager.getOccupiedTuners()).toEqual([]);

    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call.generationDir);
    expect(clock.pendingCount()).toBe(0);
  });

  it("continues capped-backoff retries past five failed attempts and frees tuner and schedules cleanup once the child becomes killable", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const startPromise = manager.start({
      leaseId: "lease-bg-retry-late-killable",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    const call = spawnCalls[0];
    call.child.ignoreSigterm = true;
    call.child.ignoreSigkill = true;

    // Readiness timeout (5_000ms) + rollback stop timeout (2_000ms + 1_000ms).
    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rejection;
    expect(call.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // Exhaust 5 failed background retries (5s, 10s, 20s, 40s, 60s) + 1_000ms watchdog each.
    for (const delayMs of [5_000, 10_000, 20_000, 40_000, 60_000]) {
      await clock.advanceBy(delayMs);
      await clock.advanceBy(1_000);
    }
    expect(call.child.signalsReceived).toHaveLength(7);
    expect(clock.pendingCount()).toBe(1);
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    // Retry #6 still fires at the 60_000ms cap while child remains unkillable.
    await clock.advanceBy(59_999);
    expect(call.child.signalsReceived).toHaveLength(7);
    await clock.advanceBy(1);
    expect(call.child.signalsReceived).toHaveLength(8);
    await clock.advanceBy(1_000);
    expect(clock.pendingCount()).toBe(1);

    // Child now becomes killable before retry #7 (still capped at 60_000ms).
    call.child.ignoreSigkill = false;
    await clock.advanceBy(59_999);
    expect(call.child.signalsReceived).toHaveLength(8);
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    await clock.advanceBy(1);
    expect(call.child.signalsReceived).toHaveLength(9);
    expect(call.child.listenerCount("exit")).toBe(0);
    expect(call.child.listenerCount("error")).toBe(0);
    expect(manager.getOccupiedTuners()).toEqual([]);

    // Tuner0 is now free for a new stream.
    const nextStart = manager.start({
      leaseId: "lease-after-late-killable",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await nextStart;

    // Directory cleanup was scheduled upon exit (10_000ms grace; 100ms elapsed during nextStart).
    await clock.advanceBy(9_899);
    expect(fs.removed).not.toContain(call.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call.generationDir);

    await manager.shutdown();
    expect(clock.pendingCount()).toBe(0);
  });

  it("exposes occupied tuner IDs across starting, active, and lingering stopping generations until confirmed exit", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    expect(manager.getOccupiedTuners()).toEqual([]);

    // Starting generation on tuner0 that will fail readiness and linger in stopping.
    const start0 = manager.start({
      leaseId: "lease-occ-0",
      tunerId: "tuner0",
      channel: "2.1",
    });
    const rej0 = expect(start0).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();
    const call0 = spawnCalls[0];
    call0.child.ignoreSigterm = true;
    call0.child.ignoreSigkill = true;

    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    await clock.advanceBy(5_000);
    await clock.advanceBy(3_000);
    await rej0;

    // Manager-only lingering stopping reservation still reports tuner0 as occupied.
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    // Active generation on tuner1 is also reported.
    const start1 = manager.start({
      leaseId: "lease-occ-1",
      tunerId: "tuner1",
      channel: "4.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await start1;

    expect(new Set(manager.getOccupiedTuners())).toEqual(new Set(["tuner0", "tuner1"]));

    // Late exit of lingering tuner0 removes only tuner0.
    call0.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(manager.getOccupiedTuners()).toEqual(["tuner1"]);

    await manager.shutdown();
    expect(manager.getOccupiedTuners()).toEqual([]);
  });

  it("reschedules a lingering background retry when the same leaseId has an in-flight start on another tuner, without consuming retry attempts", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    // 1. Start lease A on tuner0 and trigger a lingering stop failure.
    const firstStart = manager.start({
      leaseId: "lease-reschedule",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call0 = spawnCalls[0];
    call0.child.ignoreSigterm = true;
    call0.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call0.generationDir);
    await clock.advanceBy(100);
    const status0 = await firstStart;

    const firstStop = manager.stop("lease-reschedule", status0.generationId);
    const firstStopRej = expect(firstStop).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await firstStopRej;

    expect(call0.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    // 2. Advance 4_000ms (1_000ms before the 5_000ms background retry fires), then start
    // a second stream using the same leaseId on tuner1 with readiness delayed.
    await clock.advanceBy(4_000);
    const secondStart = manager.start({
      leaseId: "lease-reschedule",
      tunerId: "tuner1",
      channel: "4.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(2);
    const call1 = spawnCalls[1];

    // 3. Fire the background retry at t+5_000ms while secondStart holds inFlightLeases.
    await clock.advanceBy(1_000);
    expect(call0.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);
    expect(manager.getOccupiedTuners()).toEqual(expect.arrayContaining(["tuner0", "tuner1"]));

    // 4. Make old child killable and let secondStart settle.
    call0.child.ignoreSigkill = false;
    fs.writeFixtureFiles(call1.generationDir);
    await clock.advanceBy(100);
    const status1 = await secondStart;
    expect(status1.tunerId).toBe("tuner1");
    expect(clock.pendingCount()).toBe(1);

    // 5. After the rescheduled retry interval elapses (4_900ms remaining), retry fires,
    // kills old child, frees tuner0, and schedules old generation dir cleanup.
    await clock.advanceBy(4_900);
    expect(call0.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL", "SIGKILL"]);
    expect(call0.child.listenerCount("exit")).toBe(0);
    expect(call0.child.listenerCount("error")).toBe(0);
    expect(manager.getOccupiedTuners()).toEqual(["tuner1"]);

    // Old directory is removed after cleanupGraceMs (10_000ms).
    await clock.advanceBy(9_999);
    expect(fs.removed).not.toContain(call0.generationDir);
    await clock.advanceBy(1);
    expect(fs.removed).toContain(call0.generationDir);

    // Tuner0 is free for a new stream while lease-reschedule continues running on tuner1.
    const thirdStart = manager.start({
      leaseId: "lease-after-rescheduled-retry",
      tunerId: "tuner0",
      channel: "7.1",
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(3);
    fs.writeFixtureFiles(spawnCalls[2].generationDir);
    await clock.advanceBy(100);
    await thirdStart;

    await manager.shutdown();
  });

  it("does not advance lingering retry backoff attempts when deferred by an in-flight lease operation and stops retrying on shutdown", async () => {
    const { clock, fs, spawnCalls, manager } = createHarness();

    const firstStart = manager.start({
      leaseId: "lease-reschedule-bounds",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    const call0 = spawnCalls[0];
    call0.child.ignoreSigterm = true;
    call0.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call0.generationDir);
    await clock.advanceBy(100);
    const status0 = await firstStart;

    const firstStop = manager.stop("lease-reschedule-bounds", status0.generationId);
    const firstStopRej = expect(firstStop).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await firstStopRej;
    expect(call0.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // Defer the first background retry while a new start for the same lease is in-flight on tuner1.
    await clock.advanceBy(4_000);
    const secondStart = manager.start({
      leaseId: "lease-reschedule-bounds",
      tunerId: "tuner1",
      channel: "4.1",
    });
    await flushMicrotasks();
    await clock.advanceBy(1_000);
    expect(call0.child.signalsReceived).toEqual(["SIGTERM", "SIGKILL"]);

    // Settle secondStart while keeping call0 unkillable.
    fs.writeFixtureFiles(spawnCalls[1].generationDir);
    await clock.advanceBy(100);
    await secondStart;
    expect(clock.pendingCount()).toBe(1);

    // Because deferring did not consume attempt 0, the rescheduled retry still fires at 5_000ms
    // (4_900ms remaining after the 100ms readiness advance), followed by 10_000ms and 20_000ms.
    await clock.advanceBy(4_899);
    expect(call0.child.signalsReceived).toHaveLength(2);
    await clock.advanceBy(1);
    expect(call0.child.signalsReceived).toHaveLength(3);
    await clock.advanceBy(1_000);
    expect(clock.pendingCount()).toBe(1);

    await clock.advanceBy(9_999);
    expect(call0.child.signalsReceived).toHaveLength(3);
    await clock.advanceBy(1);
    expect(call0.child.signalsReceived).toHaveLength(4);
    await clock.advanceBy(1_000);
    expect(clock.pendingCount()).toBe(1);

    expect(manager.getOccupiedTuners()).toEqual(expect.arrayContaining(["tuner0", "tuner1"]));

    // Shutdown cancels the lingering retry timer and does not re-arm it if shutdown stop fails.
    const shutdownPromise = manager.shutdown();
    const shutdownRej = expect(shutdownPromise).rejects.toThrow(StreamStopError);
    await clock.advanceBy(1_000);
    await shutdownRej;
    expect(clock.pendingCount()).toBe(0);

    const signalsAfterShutdown = call0.child.signalsReceived.length;
    await clock.advanceBy(120_000);
    expect(call0.child.signalsReceived).toHaveLength(signalsAfterShutdown);
    expect(clock.pendingCount()).toBe(0);

    call0.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
  });

  it("invokes onConfirmedStop once when a lingering stop confirms late exit and not on normal stop", async () => {
    const confirmedEvents: ConfirmedStreamStopEvent[] = [];
    const { clock, fs, spawnCalls, manager } = createHarness({
      onConfirmedStop: (event) => {
        confirmedEvents.push(event);
      },
    });

    // Normal stop should NOT invoke onConfirmedStop.
    const normalStart = manager.start({
      leaseId: "lease-normal-stop",
      tunerId: "tuner0",
      channel: "2.1",
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0].generationDir);
    await clock.advanceBy(100);
    const normalStatus = await normalStart;

    await manager.stop("lease-normal-stop", normalStatus.generationId);
    await flushMicrotasks();
    expect(confirmedEvents).toEqual([]);

    // Lingering stop that later confirms exit MUST invoke onConfirmedStop exactly once.
    const lingeringStart = manager.start({
      leaseId: "lease-lingering-confirm",
      tunerId: "tuner0",
      channel: "4.1",
    });
    await flushMicrotasks();
    const call1 = spawnCalls[1];
    call1.child.ignoreSigterm = true;
    call1.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call1.generationDir);
    await clock.advanceBy(100);
    const lingeringStatus = await lingeringStart;

    const failedStop = manager.stop("lease-lingering-confirm", lingeringStatus.generationId);
    const failedStopRej = expect(failedStop).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await failedStopRej;
    expect(confirmedEvents).toEqual([]);
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    // Late exit confirms stop -> callback invoked once with expected payload.
    call1.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(confirmedEvents).toEqual([
      {
        leaseId: "lease-lingering-confirm",
        generationId: lingeringStatus.generationId,
        tunerId: "tuner0",
        channel: "4.1",
      },
    ]);
    expect(manager.getOccupiedTuners()).toEqual([]);

    // Duplicate exit emission must not invoke onConfirmedStop a second time.
    call1.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(confirmedEvents).toHaveLength(1);

    await manager.shutdown();
  });

  it("catches rejections from onConfirmedStop without disrupting lingering exit cleanup", async () => {
    const { clock, fs, spawnCalls, logs, manager } = createHarness({
      onConfirmedStop: async () => {
        throw new Error("callback exploded");
      },
    });

    const startPromise = manager.start({
      leaseId: "lease-callback-reject",
      tunerId: "tuner0",
      channel: "7.1",
    });
    await flushMicrotasks();
    const call0 = spawnCalls[0];
    call0.child.ignoreSigterm = true;
    call0.child.ignoreSigkill = true;
    fs.writeFixtureFiles(call0.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;

    const failedStop = manager.stop("lease-callback-reject", status.generationId);
    const failedStopRej = expect(failedStop).rejects.toThrow(StreamStopError);
    await clock.advanceBy(3_000);
    await failedStopRej;

    call0.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();

    expect(manager.getOccupiedTuners()).toEqual([]);
    expect(manager.status("lease-callback-reject", status.generationId)?.state).toBe("stopped");
    expect(
      logs.some((entry) => entry.level === "warn" && entry.message.includes("onConfirmedStop")),
    ).toBe(true);

    // Cleanup timer still runs normally.
    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(call0.generationDir);

    await manager.shutdown();
  });

  it("spawns FFmpeg with h264_vaapi args when initialized with a ready vaapi profile and reports it via getTranscodeProfile()", async () => {
    const vaapiProfile: ResolvedTranscodeProfile = {
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: true, rateControl: "vbr" },
    };
    const { clock, fs, spawnCalls, manager } = createHarness({
      transcodeProfile: vaapiProfile,
    });

    expect(manager.getTranscodeProfile()).toEqual(vaapiProfile);

    const startPromise = manager.start({
      leaseId: "lease-vaapi",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["720p"],
    });
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toContain("h264_vaapi");
    expect(spawnCalls[0]!.args).toContain("vaapi=va:/dev/dri/renderD128");
    expect(spawnCalls[0]!.args).not.toContain("libx264");

    fs.writeFixtureFiles(spawnCalls[0]!.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;
    expect(status.state).toBe("running");

    await manager.shutdown();
  });

  it("rejects immediately with TranscodeUnavailableError without spawning or creating directories when profile.ready is false", async () => {
    const unreadyProfile: ResolvedTranscodeProfile = {
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      devicePath: "/dev/dri/renderD128",
      reason: "device_unavailable",
      diagnostic: "missing render node",
    };
    const { fs, spawnCalls, manager } = createHarness({
      transcodeProfile: unreadyProfile,
    });

    await expect(
      manager.start({
        leaseId: "lease-unready",
        tunerId: "tuner0",
        channel: "2.1",
      }),
    ).rejects.toThrow(TranscodeUnavailableError);

    expect(spawnCalls).toHaveLength(0);
    expect(fs.dirs.size).toBe(0);

    await manager.shutdown();
  });

  it("retries once with CPU fallback when hardware FFmpeg exits before readiness and fallbackPolicy is cpu", async () => {
    const vaapiFallbackProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { clock, fs, spawnCalls, logs, manager } = createHarness({
      transcodeProfile: vaapiFallbackProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-hw-fallback",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    await flushMicrotasks();

    // First attempt is VA-API and crashes before readiness.
    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("h264_vaapi");
    firstCall.child.stderr.write("VA-API encode failed on http://192.168.77.42:5004/tuner0/v5.1\n");
    firstCall.child.emitExit(1, null);
    await flushMicrotasks();

    // Failed HW generation dir was cleaned up and a single CPU retry was spawned.
    expect(fs.removed).toContain(firstCall.generationDir);
    expect(spawnCalls).toHaveLength(2);
    const retryCall = spawnCalls[1]!;
    expect(retryCall.args).toContain("libx264");
    expect(retryCall.args).not.toContain("h264_vaapi");
    expect(retryCall.generationDir).not.toBe(firstCall.generationDir);

    // Warning logged with redacted stderr diagnostics and without sensitive stream URLs.
    const warnLog = logs.find(
      (entry) => entry.level === "warn" && entry.message.includes("cpu fallback"),
    );
    expect(warnLog).toBeDefined();
    expect(warnLog?.meta?.stderrTail).toContain("VA-API encode failed");
    expect(JSON.stringify(warnLog)).not.toContain("192.168.77.42");

    // CPU retry becomes ready -> start resolves cleanly.
    fs.writeFixtureFiles(retryCall.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;
    expect(status.state).toBe("running");
    expect(status.generationDir).toBe(retryCall.generationDir);

    // Effective profile reports active CPU fallback while the fallback stream is running,
    // while startup capability remains cached for subsequent launches.
    expect(manager.getTranscodeProfile()).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackActive: true,
      ready: true,
    });
    expect(await manager.ensureTranscodeProfile()).toEqual(vaapiFallbackProfile);

    await manager.stop("lease-hw-fallback");
    expect(manager.getTranscodeProfile()).toEqual(vaapiFallbackProfile);

    await manager.shutdown();
  });

  it("retries with CPU fallback on retune when hardware replacement exits before readiness, preserving retired cleanup and tuner reservation", async () => {
    const vaapiFallbackProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { clock, fs, spawnCalls, logs, manager } = createHarness({
      transcodeProfile: vaapiFallbackProfile,
    });

    // Initial HW generation becomes ready on tuner0.
    const startPromise = manager.start({
      leaseId: "lease-retune-hw-fallback",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["720p"],
    });
    await flushMicrotasks();
    expect(spawnCalls).toHaveLength(1);
    const gen1 = spawnCalls[0]!;
    expect(gen1.args).toContain("h264_vaapi");
    fs.writeFixtureFiles(gen1.generationDir);
    await clock.advanceBy(100);
    const status1 = await startPromise;
    expect(manager.getTranscodeProfile()).toEqual(vaapiFallbackProfile);

    // Retune on tuner0: gen1 stops, HW replacement gen2 fails pre-readiness, CPU retry gen3 succeeds.
    const retunePromise = manager.retune({
      leaseId: "lease-retune-hw-fallback",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
      expectedGenerationId: status1.generationId,
    });
    await flushMicrotasks();

    expect(gen1.child.signalsReceived).toContain("SIGTERM");
    expect(spawnCalls).toHaveLength(2);
    const gen2 = spawnCalls[1]!;
    expect(gen2.args).toContain("h264_vaapi");
    expect(gen2.generationDir).not.toBe(gen1.generationDir);

    // Fail the HW replacement before readiness -> triggers single CPU fallback retry (gen3).
    gen2.child.stderr.write(
      `VA-API retune decode error on http://192.168.77.42:5004/tuner0/v5.1 writing ${gen2.generationDir}/720p/seg_00001.ts\n`,
    );
    gen2.child.emitExit(1, null);
    await flushMicrotasks();

    expect(fs.removed).toContain(gen2.generationDir);
    expect(fs.removed).not.toContain(gen1.generationDir);
    expect(spawnCalls).toHaveLength(3);
    const gen3 = spawnCalls[2]!;
    expect(gen3.args).toContain("libx264");
    expect(gen3.args).not.toContain("h264_vaapi");
    expect(gen3.generationDir).not.toBe(gen1.generationDir);
    expect(gen3.generationDir).not.toBe(gen2.generationDir);

    // Bring CPU retry gen3 to readiness.
    fs.writeFixtureFiles(gen3.generationDir);
    await clock.advanceBy(100);
    const status3 = await retunePromise;

    expect(status3.state).toBe("running");
    expect(status3.channel).toBe("5.1");
    expect(status3.tunerId).toBe("tuner0");
    expect(status3.generationId).not.toBe(status1.generationId);
    expect(status3.generationDir).toBe(gen3.generationDir);
    expect(manager.status("lease-retune-hw-fallback")).toEqual(status3);
    expect(manager.getOccupiedTuners()).toEqual(["tuner0"]);

    // Effective profile reports CPU fallback while gen3 is active.
    expect(manager.getTranscodeProfile()).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackActive: true,
      ready: true,
    });
    const warnLog = logs.find(
      (entry) => entry.level === "warn" && entry.message.includes("cpu fallback"),
    );
    expect(warnLog).toBeDefined();
    const warnError = String(warnLog?.meta?.error ?? "");
    const warnStderr = String(warnLog?.meta?.stderrTail ?? "");
    expect(warnError).toContain("<REDACTED_GENERATION_ID>");
    expect(warnError).not.toMatch(/\bgen-[A-Za-z0-9_-]+\b/);
    expect(warnStderr).not.toContain("192.168.77.42");
    expect(warnStderr).not.toContain(gen2.generationDir);
    expect(warnStderr).not.toMatch(/\bgen-[A-Za-z0-9_-]+\b/);
    expect(warnStderr).toContain("<REDACTED_GENERATION_PATH>");

    // Retired gen1 remains accessible during cleanupGraceMs (10_000ms), then is cleaned up.
    expect(manager.status("lease-retune-hw-fallback", status1.generationId)).toMatchObject({
      generationId: status1.generationId,
      state: "stopped",
    });
    await clock.advanceBy(10_000);
    expect(fs.removed).toContain(gen1.generationDir);
    expect(manager.status("lease-retune-hw-fallback", status1.generationId)).toBeNull();
    expect(manager.status("lease-retune-hw-fallback")).toEqual(status3);

    // Stopping the fallback stream releases tuner0 and restores the startup hardware profile.
    await manager.stop("lease-retune-hw-fallback");
    expect(manager.getOccupiedTuners()).toEqual([]);
    expect(manager.getTranscodeProfile()).toEqual(vaapiFallbackProfile);

    await manager.shutdown();
  });

  it("reports fallbackActive=true during mixed HW + CPU-fallback streams and active=cpu once only fallback remains", async () => {
    const vaapiFallbackProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { clock, fs, spawnCalls, manager } = createHarness({
      transcodeProfile: vaapiFallbackProfile,
    });

    // Stream A runs on VA-API.
    const startA = manager.start({
      leaseId: "lease-hw-ok",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["720p"],
    });
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[0]!.generationDir);
    await clock.advanceBy(100);
    await startA;
    expect(manager.getTranscodeProfile()).toEqual(vaapiFallbackProfile);

    // Stream B fails VA-API and falls back to CPU.
    const startB = manager.start({
      leaseId: "lease-cpu-fb",
      tunerId: "tuner1",
      channel: "5.1",
      variants: ["720p"],
    });
    await flushMicrotasks();
    spawnCalls[1]!.child.emitExit(1, null);
    await flushMicrotasks();
    fs.writeFixtureFiles(spawnCalls[2]!.generationDir);
    await clock.advanceBy(100);
    await startB;

    // Mixed state: HW is still active on tuner0, but fallbackActive is true.
    expect(manager.getTranscodeProfile()).toMatchObject({
      requested: "auto",
      active: "vaapi",
      fallbackActive: true,
      ready: true,
    });

    // Once the HW stream stops, only the CPU fallback stream remains active.
    await manager.stop("lease-hw-ok");
    expect(manager.getTranscodeProfile()).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackActive: true,
      ready: true,
    });

    await manager.shutdown();
  });

  it("does NOT retry with CPU when hardware FFmpeg exits before readiness and fallbackPolicy is fail", async () => {
    const strictVaapiProfile: ResolvedTranscodeProfile = {
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { fs, spawnCalls, manager } = createHarness({
      transcodeProfile: strictVaapiProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-strict-fail",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("h264_vaapi");
    firstCall.child.emitExit(1, null);
    await rejection;

    expect(spawnCalls).toHaveLength(1);
    expect(fs.removed).toContain(firstCall.generationDir);

    await manager.shutdown();
  });

  it("retries QSV with software decode while preserving h264_qsv encoding even when fallbackPolicy is fail", async () => {
    const strictQsvProfile: ResolvedTranscodeProfile = {
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      qsv: { lowPower: true },
    };
    const { clock, fs, spawnCalls, logs, manager } = createHarness({
      transcodeProfile: strictQsvProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-qsv-sw-retry",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    await flushMicrotasks();

    // First attempt uses VA-API hardware decode + QSV encode and fails before readiness.
    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("-hwaccel");
    expect(firstCall.args).toContain("h264_qsv");
    firstCall.child.stderr.write(
      "VA-API decode failed on http://192.168.77.42:5004/tuner0/v5.1\n",
    );
    firstCall.child.emitExit(1, null);
    await flushMicrotasks();

    // Retries once with software decode while keeping QSV encoding and low_power setting.
    expect(fs.removed).toContain(firstCall.generationDir);
    expect(spawnCalls).toHaveLength(2);
    const retryCall = spawnCalls[1]!;
    expect(retryCall.args).not.toContain("-hwaccel");
    expect(retryCall.args).not.toContain("-extra_hw_frames");
    expect(retryCall.args).toContain("h264_qsv");
    expect(retryCall.args).toContain("-low_power");

    const warnLog = logs.find(
      (entry) =>
        entry.level === "warn" &&
        entry.message.includes("retrying with software decode and qsv encoding"),
    );
    expect(warnLog).toBeDefined();
    expect(warnLog?.meta?.stderrTail).toContain("VA-API decode failed");
    expect(JSON.stringify(warnLog)).not.toContain("192.168.77.42");

    fs.writeFixtureFiles(retryCall.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;
    expect(status.state).toBe("running");
    expect(status.generationDir).toBe(retryCall.generationDir);
    expect(manager.getTranscodeProfile()).toEqual(strictQsvProfile);

    await manager.shutdown();
  });

  it("rejects without CPU fallback when both QSV hw-decode and sw-decode attempts fail and fallbackPolicy is fail", async () => {
    const strictQsvProfile: ResolvedTranscodeProfile = {
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      qsv: { lowPower: false },
    };
    const { fs, spawnCalls, manager } = createHarness({
      transcodeProfile: strictQsvProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-qsv-strict-fail",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    spawnCalls[0]!.child.emitExit(1, null);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1]!.args).not.toContain("-hwaccel");
    expect(spawnCalls[1]!.args).toContain("h264_qsv");
    spawnCalls[1]!.child.emitExit(1, null);
    await rejection;

    // Did not fall back to CPU libx264 because fallbackPolicy is fail.
    expect(spawnCalls).toHaveLength(2);
    expect(fs.removed).toContain(spawnCalls[0]!.generationDir);
    expect(fs.removed).toContain(spawnCalls[1]!.generationDir);

    await manager.shutdown();
  });

  it("falls back to CPU after QSV hw-decode and sw-decode attempts both fail when fallbackPolicy is cpu", async () => {
    const autoQsvProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "qsv",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      qsv: { lowPower: false },
    };
    const { clock, fs, spawnCalls, manager } = createHarness({
      transcodeProfile: autoQsvProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-qsv-cpu-fallback",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    await flushMicrotasks();

    // Attempt 1: QSV + VA-API hw decode fails.
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toContain("-hwaccel");
    expect(spawnCalls[0]!.args).toContain("h264_qsv");
    spawnCalls[0]!.child.emitExit(1, null);
    await flushMicrotasks();

    // Attempt 2: QSV + software decode fails.
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[1]!.args).not.toContain("-hwaccel");
    expect(spawnCalls[1]!.args).toContain("h264_qsv");
    spawnCalls[1]!.child.emitExit(1, null);
    await flushMicrotasks();

    // Attempt 3: CPU fallback succeeds.
    expect(spawnCalls).toHaveLength(3);
    expect(spawnCalls[2]!.args).toContain("libx264");
    expect(spawnCalls[2]!.args).not.toContain("h264_qsv");
    fs.writeFixtureFiles(spawnCalls[2]!.generationDir);
    await clock.advanceBy(100);
    const status = await startPromise;
    expect(status.state).toBe("running");
    expect(manager.getTranscodeProfile()).toMatchObject({
      requested: "auto",
      active: "cpu",
      fallbackActive: true,
      ready: true,
    });

    await manager.shutdown();
  });

  it("caches a single-flight resolveTranscodeProfile() probe across concurrent start() calls", async () => {
    let probeCalls = 0;
    let resolveProbe!: (profile: ResolvedTranscodeProfile) => void;
    const probePromise = new Promise<ResolvedTranscodeProfile>((resolve) => {
      resolveProbe = resolve;
    });

    const { clock, fs, spawnCalls, manager } = createHarness({
      resolveTranscodeProfile: () => {
        probeCalls += 1;
        return probePromise;
      },
    });

    expect(manager.getTranscodeProfile()).toBeNull();

    const start0 = manager.start({
      leaseId: "lease-a",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["720p"],
    });
    const start1 = manager.start({
      leaseId: "lease-b",
      tunerId: "tuner1",
      channel: "4.1",
      variants: ["720p"],
    });
    await flushMicrotasks();

    expect(probeCalls).toBe(1);
    expect(spawnCalls).toHaveLength(0);

    const resolvedProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "nvenc",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
    };
    resolveProbe(resolvedProfile);
    await flushMicrotasks();

    expect(probeCalls).toBe(1);
    expect(manager.getTranscodeProfile()).toEqual(resolvedProfile);
    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]!.args).toContain("h264_nvenc");
    expect(spawnCalls[1]!.args).toContain("h264_nvenc");

    fs.writeFixtureFiles(spawnCalls[0]!.generationDir);
    fs.writeFixtureFiles(spawnCalls[1]!.generationDir);
    await clock.advanceBy(100);

    const [status0, status1] = await Promise.all([start0, start1]);
    expect(status0.state).toBe("running");
    expect(status1.state).toBe("running");

    // Subsequent ensureTranscodeProfile() reuses the cached result without re-probing.
    expect(await manager.ensureTranscodeProfile()).toEqual(resolvedProfile);
    expect(probeCalls).toBe(1);

    await manager.shutdown();
  });

  it("does NOT spawn CPU fallback when hardware readiness times out and the child ignores termination (keeps tuner reserved until exit)", async () => {
    const vaapiFallbackProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { clock, spawnCalls, manager } = createHarness({
      transcodeProfile: vaapiFallbackProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-hw-lingering",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("h264_vaapi");
    firstCall.child.ignoreSigterm = true;
    firstCall.child.ignoreSigkill = true;

    // Trigger readiness timeout (5_000ms), then grace (2_000ms) + hard SIGKILL timeout (5_000ms) so the stop lingers.
    await clock.advanceBy(5_000);
    await clock.advanceBy(2_000);
    await clock.advanceBy(5_000);
    await rejection;

    // No CPU replacement should have been spawned while the lingering child still holds tuner0.
    expect(spawnCalls).toHaveLength(1);
    expect(manager.getOccupiedTuners()).toContain("tuner0");

    // Once the lingering hardware process finally exits, the tuner reservation is released.
    firstCall.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(manager.getOccupiedTuners()).not.toContain("tuner0");

    await manager.shutdown();
  });

  it("does NOT spawn CPU fallback when shutdown starts while rolling back a failed hardware launch", async () => {
    const vaapiFallbackProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const { clock, spawnCalls, manager } = createHarness({
      transcodeProfile: vaapiFallbackProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-hw-shutdown",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("h264_vaapi");
    firstCall.child.ignoreSigterm = true;

    // Readiness times out (5_000ms); rollback sends SIGTERM and awaits exit before launchGeneration's catch runs.
    await clock.advanceBy(5_000);
    expect(firstCall.child.signalsReceived).toContain("SIGTERM");

    // Begin manager shutdown while rollback is still awaiting process exit.
    const shutdownPromise = manager.shutdown();
    await flushMicrotasks();

    // Let the hardware child exit so rollback completes under shuttingDown=true.
    firstCall.child.emitExit(null, "SIGTERM");
    await rejection;
    await shutdownPromise;

    // Shutdown guard must prevent spawning a CPU replacement.
    expect(spawnCalls).toHaveLength(1);
    expect(manager.getOccupiedTuners()).toEqual([]);
  });

  it("does NOT spawn QSV software-decode retry when QSV readiness times out and the child ignores termination (keeps tuner reserved until exit)", async () => {
    const qsvProfile: ResolvedTranscodeProfile = {
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      qsv: { lowPower: false },
    };
    const { clock, spawnCalls, manager } = createHarness({
      transcodeProfile: qsvProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-qsv-lingering",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("-hwaccel");
    expect(firstCall.args).toContain("h264_qsv");
    firstCall.child.ignoreSigterm = true;
    firstCall.child.ignoreSigkill = true;

    // Trigger readiness timeout (5_000ms), then grace (2_000ms) + hard SIGKILL timeout (5_000ms) so the stop lingers.
    await clock.advanceBy(5_000);
    await clock.advanceBy(2_000);
    await clock.advanceBy(5_000);
    await rejection;

    // No QSV software-decode retry should spawn while the lingering child still holds tuner0.
    expect(spawnCalls).toHaveLength(1);
    expect(manager.getOccupiedTuners()).toContain("tuner0");

    // Once the lingering hardware process finally exits, the tuner reservation is released.
    firstCall.child.emitExit(null, "SIGKILL");
    await flushMicrotasks();
    expect(manager.getOccupiedTuners()).not.toContain("tuner0");

    await manager.shutdown();
  });

  it("does NOT spawn QSV software-decode retry when shutdown starts while rolling back a failed QSV launch", async () => {
    const qsvProfile: ResolvedTranscodeProfile = {
      requested: "qsv",
      active: "qsv",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      qsv: { lowPower: false },
    };
    const { clock, spawnCalls, manager } = createHarness({
      transcodeProfile: qsvProfile,
    });

    const startPromise = manager.start({
      leaseId: "lease-qsv-shutdown",
      tunerId: "tuner0",
      channel: "5.1",
      variants: ["720p"],
    });
    const rejection = expect(startPromise).rejects.toThrow(StreamReadinessError);
    await flushMicrotasks();

    expect(spawnCalls).toHaveLength(1);
    const firstCall = spawnCalls[0]!;
    expect(firstCall.args).toContain("-hwaccel");
    expect(firstCall.args).toContain("h264_qsv");
    firstCall.child.ignoreSigterm = true;

    // Readiness times out (5_000ms); rollback sends SIGTERM and awaits exit before launchGeneration's catch runs.
    await clock.advanceBy(5_000);
    expect(firstCall.child.signalsReceived).toContain("SIGTERM");

    // Begin manager shutdown while rollback is still awaiting process exit.
    const shutdownPromise = manager.shutdown();
    await flushMicrotasks();

    // Let the hardware child exit so rollback completes under shuttingDown=true.
    firstCall.child.emitExit(null, "SIGTERM");
    await rejection;
    await shutdownPromise;

    // Shutdown guard must prevent spawning a QSV software-decode replacement.
    expect(spawnCalls).toHaveLength(1);
    expect(manager.getOccupiedTuners()).toEqual([]);
  });

  it("aborts and awaits an in-flight resolveTranscodeProfile probe during shutdown()", async () => {
    let observedSignal: AbortSignal | undefined;
    let releaseProbe!: () => void;
    let probeSettled = false;

    const { spawnCalls, manager } = createHarness({
      resolveTranscodeProfile: (signal) => {
        observedSignal = signal;
        return new Promise<ResolvedTranscodeProfile>((_resolve, reject) => {
          releaseProbe = () => {
            probeSettled = true;
            const err = new Error("Hardware transcode probe aborted.");
            err.name = "AbortError";
            reject(err);
          };
        });
      },
    });

    const startPromise = manager.start({
      leaseId: "lease-abort-probe",
      tunerId: "tuner0",
      channel: "2.1",
      variants: ["720p"],
    });
    const startRejection = expect(startPromise).rejects.toMatchObject({ name: "AbortError" });
    await flushMicrotasks();

    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);
    expect(spawnCalls).toHaveLength(0);

    let shutdownCompleted = false;
    const shutdownPromise = manager.shutdown().then(() => {
      shutdownCompleted = true;
    });
    await flushMicrotasks();

    expect(observedSignal?.aborted).toBe(true);
    expect(shutdownCompleted).toBe(false);

    releaseProbe();
    await startRejection;
    await shutdownPromise;

    expect(probeSettled).toBe(true);
    expect(shutdownCompleted).toBe(true);
    expect(manager.getTranscodeProfile()).toBeNull();
    expect(spawnCalls).toHaveLength(0);
  });
});
