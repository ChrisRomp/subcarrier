import process from "node:process";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  HLS_VARIANTS,
  TunerBroker,
  type BrokerClock,
  type HlsVariant,
  type StreamDriver,
  type StreamGenerationInfo,
  type StreamRetuneRequest,
  type StreamStartRequest,
  type StreamStopRequest,
} from "../../src/sessions/index.js";

interface ScheduledTimer {
  id: number;
  runAt: number;
  callback: () => void;
  cleared: boolean;
}

class FakeClock implements BrokerClock {
  private currentMs: number;
  private nextTimerId = 1;
  private timers = new Map<number, ScheduledTimer>();

  constructor(initialMs = 1_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const id = this.nextTimerId++;
    this.timers.set(id, {
      id,
      runAt: this.currentMs + Math.max(0, delayMs),
      callback,
      cleared: false,
    });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") {
      const timer = this.timers.get(handle);
      if (timer) {
        timer.cleared = true;
        this.timers.delete(handle);
      }
    }
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let earliest: ScheduledTimer | undefined;
      for (const timer of this.timers.values()) {
        if (!timer.cleared && timer.runAt <= target) {
          if (!earliest || timer.runAt < earliest.runAt || (timer.runAt === earliest.runAt && timer.id < earliest.id)) {
            earliest = timer;
          }
        }
      }
      if (!earliest) {
        break;
      }
      this.currentMs = earliest.runAt;
      this.timers.delete(earliest.id);
      earliest.callback();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.currentMs = target;
  }

  pendingCount(): number {
    return this.timers.size;
  }
}

class FakeStreamDriver implements StreamDriver {
  readonly startCalls: StreamStartRequest[] = [];
  readonly retuneCalls: StreamRetuneRequest[] = [];
  readonly stopCalls: StreamStopRequest[] = [];
  private genCounter = 0;
  onStart?: (request: StreamStartRequest) => Promise<void> | void;
  onRetune?: (request: StreamRetuneRequest) => Promise<void> | void;
  onStop?: (request: StreamStopRequest) => Promise<void> | void;

  async start(request: StreamStartRequest): Promise<StreamGenerationInfo> {
    this.startCalls.push({ ...request });
    if (this.onStart) {
      await this.onStart(request);
    }
    this.genCounter += 1;
    return { generation: `gen-${this.genCounter}` };
  }

  async retune(request: StreamRetuneRequest): Promise<StreamGenerationInfo> {
    this.retuneCalls.push({ ...request });
    if (this.onRetune) {
      await this.onRetune(request);
    }
    this.genCounter += 1;
    return { generation: `gen-${this.genCounter}` };
  }

  async stop(request: StreamStopRequest): Promise<void> {
    this.stopCalls.push({ ...request });
    if (this.onStop) {
      await this.onStop(request);
    }
  }
}

describe("TunerBroker", () => {
  it("allocates a tuner, starts the stream driver, and makes the first viewer controller", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const result = await broker.tune({ channelId: "5.1", quality: "540p" });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("expected tune to succeed");
    }

    expect(result.session.tunerId).toBe("tuner0");
    expect(result.session.channelId).toBe("5.1");
    expect(result.session.quality).toBe("540p");
    expect(result.session.role).toBe("controller");
    expect(result.session.generation).toBe("gen-1");
    expect(result.session.viewerId).toBeTruthy();
    expect(result.session.viewerToken).toBeTruthy();
    expect(result.session.viewerId).not.toBe(result.session.viewerToken);

    expect(driver.startCalls).toHaveLength(1);
    expect(driver.startCalls[0]).toEqual({
      leaseId: result.session.leaseId,
      tunerId: "tuner0",
      channelId: "5.1",
      quality: "540p",
    });

    broker.dispose();
  });

  it("joins an existing lease as follower on same-channel request without starting another upstream source", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const first = await broker.tune({ channelId: "5.1", quality: "540p" });
    const second = await broker.tune({ channelId: "5.1", quality: "360p" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error("expected both tunes to succeed");
    }

    expect(second.session.leaseId).toBe(first.session.leaseId);
    expect(second.session.tunerId).toBe("tuner0");
    expect(second.session.channelId).toBe("5.1");
    expect(second.session.quality).toBe("540p");
    expect(second.session.generation).toBe(first.session.generation);
    expect(second.session.role).toBe("follower");
    expect(second.session.viewerId).not.toBe(first.session.viewerId);
    expect(second.session.viewerToken).not.toBe(first.session.viewerToken);
    expect(driver.startCalls).toHaveLength(1);

    broker.dispose();
  });

  it("caps viewers across shared and new leases without blocking switches, leave, or expiry", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      maxViewers: 3,
      heartbeatTimeoutMs: 100,
    });
    const controller = await broker.tune({ channelId: "5.1" });
    const [follower, extra] = await Promise.all([
      broker.tune({ channelId: "5.1" }),
      broker.tune({ channelId: "5.1" }),
    ]);
    if (!controller.ok || !follower.ok) {
      throw new Error("expected both viewer slots to be available");
    }
    const full = { ok: false, reason: "viewer_limit" };
    expect(extra).toEqual(full);
    expect(await broker.tune({ channelId: "7.1" })).toEqual(full);
    expect(driver.startCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases[0].viewerIds).toEqual([
      controller.session.viewerId,
      follower.session.viewerId,
    ]);

    const token = follower.session.viewerToken;
    expect(await broker.changeChannel(token, "7.1")).toMatchObject({
      ok: true,
      session: { viewerToken: token, channelId: "7.1" },
    });
    expect(await broker.tune({ channelId: "7.1" })).toEqual(full);
    expect(await broker.leave(token)).toEqual({ ok: true });
    expect((await broker.tune({ channelId: "5.1" })).ok).toBe(true);

    await clock.advanceBy(100);
    expect((await broker.tune({ channelId: "5.1" })).ok).toBe(true);
    expect(broker.getSession(controller.session.viewerToken)).toBeUndefined();
    broker.dispose();
  });

  it("returns busy on a third unique channel when two tuners are active, while allowing joins to active channels", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const first = await broker.tune({ channelId: "5.1" });
    const second = await broker.tune({ channelId: "7.1" });
    const third = await broker.tune({ channelId: "9.1" });
    const joinSecond = await broker.tune({ channelId: "7.1" });

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third).toEqual({ ok: false, reason: "busy" });
    expect(joinSecond.ok).toBe(true);
    if (second.ok && joinSecond.ok) {
      expect(joinSecond.session.tunerId).toBe("tuner1");
      expect(joinSecond.session.role).toBe("follower");
    }
    expect(driver.startCalls).toHaveLength(2);

    broker.dispose();
  });

  it("supports configurable tuner capacity from discovery", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1", "tuner2"],
      driver,
      clock,
    });

    const r1 = await broker.tune({ channelId: "2.1" });
    const r2 = await broker.tune({ channelId: "4.1" });
    const r3 = await broker.tune({ channelId: "6.1" });
    const r4 = await broker.tune({ channelId: "8.1" });

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(r4).toEqual({ ok: false, reason: "busy" });

    broker.setTunerIds(["tuner0", "tuner1", "tuner2", "tuner3"]);
    const r5 = await broker.tune({ channelId: "8.1" });
    expect(r5.ok).toBe(true);
    if (r5.ok) {
      expect(r5.session.tunerId).toBe("tuner3");
    }

    broker.dispose();
  });

  it("allows only the controller to change quality and updates lease generation for all viewers", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const controller = await broker.tune({ channelId: "5.1", quality: "720p" });
    const follower = await broker.tune({ channelId: "5.1" });
    if (!controller.ok || !follower.ok) {
      throw new Error("expected tunes to succeed");
    }

    const denied = await broker.changeQuality(follower.session.viewerToken, "360p");
    expect(denied).toEqual({ ok: false, reason: "forbidden" });
    expect(driver.retuneCalls).toHaveLength(0);

    const unknown = await broker.changeQuality("opaque-missing-token", "360p");
    expect(unknown).toEqual({ ok: false, reason: "not_found" });

    // Selecting the active quality is a no-op and avoids restarting the stream
    const noop = await broker.changeQuality(controller.session.viewerToken, "720p");
    expect(noop.ok).toBe(true);
    if (noop.ok) {
      expect(noop.session.generation).toBe("gen-1");
      expect(noop.session.quality).toBe("720p");
    }
    expect(driver.retuneCalls).toHaveLength(0);

    const updated = await broker.changeQuality(controller.session.viewerToken, "540p");
    expect(updated.ok).toBe(true);
    if (!updated.ok) {
      throw new Error("expected controller quality change to succeed");
    }

    expect(updated.session.leaseId).toBe(controller.session.leaseId);
    expect(updated.session.tunerId).toBe("tuner0");
    expect(updated.session.channelId).toBe("5.1");
    expect(updated.session.quality).toBe("540p");
    expect(updated.session.generation).toBe("gen-2");
    expect(driver.retuneCalls).toEqual([
      {
        leaseId: controller.session.leaseId,
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "540p",
        previousGeneration: "gen-1",
      },
    ]);

    const followerView = broker.getSession(follower.session.viewerToken);
    expect(followerView?.quality).toBe("540p");
    expect(followerView?.generation).toBe("gen-2");
    expect(followerView?.role).toBe("follower");

    broker.dispose();
  });

  it("retunes the same lease with a fresh generation when controller changes to an inactive channel", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const controller = await broker.tune({ channelId: "5.1", quality: "540p" });
    const follower = await broker.tune({ channelId: "5.1" });
    if (!controller.ok || !follower.ok) {
      throw new Error("expected tunes to succeed");
    }

    const retuned = await broker.changeChannel(controller.session.viewerToken, "9.1");
    expect(retuned.ok).toBe(true);
    if (!retuned.ok) {
      throw new Error("expected controller retune to succeed");
    }

    expect(retuned.session.leaseId).toBe(controller.session.leaseId);
    expect(retuned.session.tunerId).toBe("tuner0");
    expect(retuned.session.channelId).toBe("9.1");
    expect(retuned.session.generation).toBe("gen-2");
    expect(retuned.session.role).toBe("controller");
    expect(driver.startCalls).toHaveLength(1);
    expect(driver.retuneCalls).toEqual([
      {
        leaseId: controller.session.leaseId,
        tunerId: "tuner0",
        channelId: "9.1",
        quality: "540p",
        previousGeneration: "gen-1",
      },
    ]);

    const followerView = broker.getSession(follower.session.viewerToken);
    expect(followerView?.leaseId).toBe(controller.session.leaseId);
    expect(followerView?.channelId).toBe("9.1");
    expect(followerView?.generation).toBe("gen-2");
    expect(followerView?.role).toBe("follower");

    broker.dispose();
  });

  it("transfers old lease and joins destination as follower when controller switches to an already-active channel", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    const f2 = await broker.tune({ channelId: "5.1" });
    const c2 = await broker.tune({ channelId: "7.1" });
    if (!c1.ok || !f1.ok || !f2.ok || !c2.ok) {
      throw new Error("expected tunes to succeed");
    }

    const switched = await broker.changeChannel(c1.session.viewerToken, "7.1");
    expect(switched.ok).toBe(true);
    if (!switched.ok) {
      throw new Error("expected channel switch to succeed");
    }

    expect(switched.session.leaseId).toBe(c2.session.leaseId);
    expect(switched.session.tunerId).toBe("tuner1");
    expect(switched.session.channelId).toBe("7.1");
    expect(switched.session.generation).toBe(c2.session.generation);
    expect(switched.session.role).toBe("follower");
    expect(driver.retuneCalls).toHaveLength(0);
    expect(driver.startCalls).toHaveLength(2);

    // Oldest live follower on old lease (f1) becomes controller; f2 stays follower
    const f1View = broker.getSession(f1.session.viewerToken);
    const f2View = broker.getSession(f2.session.viewerToken);
    const c2View = broker.getSession(c2.session.viewerToken);
    expect(f1View?.leaseId).toBe(c1.session.leaseId);
    expect(f1View?.channelId).toBe("5.1");
    expect(f1View?.role).toBe("controller");
    expect(f2View?.role).toBe("follower");
    expect(c2View?.role).toBe("controller");

    broker.dispose();
  });

  it("moves a follower to a free tuner as controller when changing to an inactive channel", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const controller = await broker.tune({ channelId: "5.1", quality: "540p" });
    const follower = await broker.tune({ channelId: "5.1" });
    if (!controller.ok || !follower.ok) {
      throw new Error("expected tunes to succeed");
    }

    const moved = await broker.changeChannel(follower.session.viewerToken, "9.1");
    expect(moved.ok).toBe(true);
    if (!moved.ok) {
      throw new Error("expected follower channel change to succeed");
    }

    expect(moved.session.leaseId).not.toBe(controller.session.leaseId);
    expect(moved.session.tunerId).toBe("tuner1");
    expect(moved.session.channelId).toBe("9.1");
    expect(moved.session.role).toBe("controller");
    expect(driver.retuneCalls).toHaveLength(0);
    expect(driver.startCalls).toHaveLength(2);

    const controllerView = broker.getSession(controller.session.viewerToken);
    expect(controllerView?.channelId).toBe("5.1");
    expect(controllerView?.generation).toBe("gen-1");
    expect(controllerView?.role).toBe("controller");

    broker.dispose();
  });

  it("returns busy when a follower requests an inactive channel while all tuners are in use", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    const c2 = await broker.tune({ channelId: "7.1" });
    if (!c1.ok || !f1.ok || !c2.ok) {
      throw new Error("expected tunes to succeed");
    }

    const busy = await broker.changeChannel(f1.session.viewerToken, "9.1");
    expect(busy).toEqual({ ok: false, reason: "busy" });
    expect(driver.retuneCalls).toHaveLength(0);
    expect(driver.startCalls).toHaveLength(2);

    // Follower remains on old lease and old lease is untouched
    expect(broker.getSession(f1.session.viewerToken)?.channelId).toBe("5.1");
    expect(broker.getSession(c1.session.viewerToken)?.channelId).toBe("5.1");

    // Follower can still switch to the already-active channel 7.1
    const joined = await broker.changeChannel(f1.session.viewerToken, "7.1");
    expect(joined.ok).toBe(true);
    if (joined.ok) {
      expect(joined.session.leaseId).toBe(c2.session.leaseId);
      expect(joined.session.role).toBe("follower");
    }

    broker.dispose();
  });

  it("transfers control to the oldest live follower on controller leave", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const c = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    const f2 = await broker.tune({ channelId: "5.1" });
    if (!c.ok || !f1.ok || !f2.ok) {
      throw new Error("expected tunes to succeed");
    }

    const leftF1 = await broker.leave(f1.session.viewerToken);
    expect(leftF1).toEqual({ ok: true });
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(c.session.viewerToken)?.role).toBe("controller");

    const leftC = await broker.leave(c.session.viewerToken);
    expect(leftC).toEqual({ ok: true });
    expect(broker.getSession(c.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f2.session.viewerToken)?.role).toBe("controller");
    expect(driver.stopCalls).toHaveLength(0);

    const unknown = await broker.leave("non-existent-token");
    expect(unknown).toEqual({ ok: false, reason: "not_found" });

    broker.dispose();
  });

  it("stops the stream driver after the idle grace period on last leave and cancels grace if rejoined", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }

    await broker.leave(v1.session.viewerToken);
    expect(driver.stopCalls).toHaveLength(0);

    // Advance partway through grace and rejoin same channel -> cancels stop
    await clock.advanceBy(4_000);
    expect(driver.stopCalls).toHaveLength(0);

    const v2 = await broker.tune({ channelId: "5.1" });
    expect(v2.ok).toBe(true);
    if (!v2.ok) {
      throw new Error("expected rejoin to succeed");
    }
    expect(v2.session.leaseId).toBe(v1.session.leaseId);
    expect(v2.session.generation).toBe(v1.session.generation);
    expect(v2.session.role).toBe("controller");
    expect(driver.startCalls).toHaveLength(1);

    await clock.advanceBy(5_000);
    expect(driver.stopCalls).toHaveLength(0);

    // Leave again and let full grace elapse -> stops driver and frees tuner
    await broker.leave(v2.session.viewerToken);
    await clock.advanceBy(4_999);
    expect(driver.stopCalls).toHaveLength(0);

    await clock.advanceBy(1);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: v1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);

    // Tuner0 is free again
    const v3 = await broker.tune({ channelId: "7.1" });
    expect(v3.ok).toBe(true);
    if (v3.ok) {
      expect(v3.session.tunerId).toBe("tuner0");
    }

    broker.dispose();
  });

  it("removes expired viewers on heartbeat timeout, transfers controller, and stops driver after grace when last expires", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
      idleGraceMs: 3_000,
    });

    const c = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Advance 6s: only f1 sends a heartbeat
    await clock.advanceBy(6_000);
    const hb = await broker.heartbeat(f1.session.viewerToken);
    expect(hb.ok).toBe(true);
    if (hb.ok) {
      expect(hb.session.role).toBe("follower");
    }

    // Advance 4s (total 10s since c joined): c expires, f1 becomes controller
    await clock.advanceBy(4_000);
    expect(broker.getSession(c.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)?.role).toBe("controller");
    expect(driver.stopCalls).toHaveLength(0);

    // Heartbeat for expired viewer returns not_found
    expect(await broker.heartbeat(c.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Advance 6s (total 10s since f1's heartbeat at t=6s -> f1 expires, grace starts)
    await clock.advanceBy(6_000);
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(driver.stopCalls).toHaveLength(0);

    // Advance 3s (grace expires -> driver stops)
    await clock.advanceBy(3_000);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);

    broker.dispose();
  });

  it("serializes concurrent mutations to prevent double allocation across distinct and same channels", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const pendingResolvers: Array<() => void> = [];
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        pendingResolvers.push(resolve);
      });

    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const p1 = broker.tune({ channelId: "5.1" });
    const p2 = broker.tune({ channelId: "5.1" });
    const p3 = broker.tune({ channelId: "7.1" });
    const p4 = broker.tune({ channelId: "9.1" });

    // Only the first start should be in flight while serialized
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
    expect(driver.startCalls).toHaveLength(1);
    expect(pendingResolvers).toHaveLength(1);

    // Resolve first start ("5.1" on tuner0) -> p2 joins "5.1" without starting, p3 starts "7.1" on tuner1
    pendingResolvers.shift()!();
    await p1;
    await p2;
    for (let i = 0; i < 5; i += 1) {
      await Promise.resolve();
    }
    expect(driver.startCalls).toHaveLength(2);
    expect(pendingResolvers).toHaveLength(1);

    // Resolve second start ("7.1" on tuner1) -> p4 sees both tuners busy
    pendingResolvers.shift()!();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(r4).toEqual({ ok: false, reason: "busy" });
    if (r1.ok && r2.ok && r3.ok) {
      expect(r1.session.tunerId).toBe("tuner0");
      expect(r1.session.role).toBe("controller");
      expect(r2.session.leaseId).toBe(r1.session.leaseId);
      expect(r2.session.role).toBe("follower");
      expect(r3.session.tunerId).toBe("tuner1");
      expect(r3.session.role).toBe("controller");
    }
    expect(driver.startCalls).toHaveLength(2);

    broker.dispose();
  });

  it("bounds running and queued public mutations without delaying heartbeat or dropping cleanup", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      maxPendingMutations: 2,
      heartbeatTimeoutMs: 100,
    });
    const first = await broker.tune({ channelId: "5.1" });
    const other = await broker.tune({ channelId: "7.1" });
    if (!first.ok || !other.ok) {
      throw new Error("expected both tunes to succeed");
    }
    let releaseRetune!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseRetune = resolve;
      });
    const running = broker.changeQuality(first.session.viewerToken, "360p");
    await Promise.resolve();
    expect(driver.retuneCalls).toHaveLength(1);
    const queued = broker.tune({ channelId: "5.1" });
    const { viewerToken, leaseId, generation } = other.session;
    const excess = Promise.all([
      broker.tune({ channelId: "7.1" }),
      broker.changeChannel(viewerToken, "9.1"),
      broker.changeQuality(viewerToken, "540p"),
      broker.leave(viewerToken),
    ]);
    const cleanup = broker.handleStreamExit(leaseId, generation);
    const full = { ok: false, reason: "overloaded" };
    expect(await Promise.race([excess, setImmediate("queued")])).toEqual([full, full, full, full]);

    await clock.advanceBy(60);
    expect((await broker.heartbeat(first.session.viewerToken)).ok).toBe(true);
    await clock.advanceBy(50);
    // The other viewer's sweep is already waiting; heartbeat must not schedule another one.
    expect((await broker.heartbeat(first.session.viewerToken)).ok).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    releaseRetune();
    expect((await running).ok).toBe(true);
    expect(await queued).toMatchObject({ ok: true, session: { role: "follower", quality: "360p" } });
    await cleanup;
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.retuneCalls).toHaveLength(1);
    expect(await broker.leave(first.session.viewerToken)).toEqual({ ok: true });
    broker.dispose();
  });

  it("reserves one pending quality change per viewer, including channel quality overrides", async () => {
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock: new FakeClock(),
      maxPendingMutations: 4,
    });
    const first = await broker.tune({ channelId: "5.1" });
    const other = await broker.tune({ channelId: "7.1" });
    if (!first.ok || !other.ok) {
      throw new Error("expected both tunes to succeed");
    }
    const token = first.session.viewerToken;
    const [change, duplicate, override, independent] = await Promise.all([
      broker.changeQuality(token, "360p"),
      broker.changeQuality(token, "540p"),
      broker.changeChannel(token, "5.1", { quality: "540p" }),
      broker.changeQuality(other.session.viewerToken, "540p"),
    ]);
    expect(change.ok).toBe(true);
    expect(duplicate).toEqual({ ok: false, reason: "overloaded" });
    expect(override).toEqual({ ok: false, reason: "overloaded" });
    expect(independent.ok).toBe(true);
    expect(driver.retuneCalls).toHaveLength(2);
    expect((await broker.changeQuality(token, "540p")).ok).toBe(true);
    broker.dispose();
  });

  it("skips a queued quality change when the viewer no longer awaits it", async () => {
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({ tunerIds: ["tuner0", "tuner1"], driver, clock: new FakeClock() });
    const first = await broker.tune({ channelId: "5.1" });
    const other = await broker.tune({ channelId: "7.1" });
    if (!first.ok || !other.ok) throw new Error("expected both tunes to succeed");
    let release!: () => void;
    driver.onRetune = () => new Promise<void>((resolve) => { release = resolve; });
    const running = broker.changeQuality(first.session.viewerToken, "360p");
    await Promise.resolve();
    const state = { abandoned: false };
    const queued = broker.changeQuality(other.session.viewerToken, "540p", {
      isAbandoned: () => state.abandoned,
    });
    state.abandoned = true;
    driver.onRetune = undefined;
    release();
    expect((await running).ok).toBe(true);
    expect(await queued).toEqual({ ok: false, reason: "cancelled" });
    expect(driver.retuneCalls).toHaveLength(1);
    broker.dispose();
  });

  it("releases both admission slots after a rejected mutation or a driver failure", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({ tunerIds: ["tuner0"], driver, clock, maxPendingMutations: 1 });
    const result = await broker.tune({ channelId: "5.1" });
    if (!result.ok) {
      throw new Error("expected tune to succeed");
    }
    const token = result.session.viewerToken;
    const now = clock.now;
    clock.now = () => {
      throw new Error("clock unavailable");
    };
    await expect(broker.changeQuality(token, "360p")).rejects.toThrow("clock unavailable");
    clock.now = now;

    driver.onRetune = () => {
      throw new Error("retune failed");
    };
    expect(await broker.changeQuality(token, "360p")).toEqual({ ok: false, reason: "stream_error" });
    expect(await broker.changeQuality(token, "360p")).toEqual({ ok: false, reason: "not_found" });
    expect((await broker.tune({ channelId: "5.1" })).ok).toBe(true);
    broker.dispose();
  });

  it("excludes externally occupied tuners from allocation", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    let externalOccupied = new Set<string>(["tuner0"]);

    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      getExternalOccupiedTuners: () => externalOccupied,
    });

    const first = await broker.tune({ channelId: "5.1" });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      throw new Error("expected tune to succeed on tuner1");
    }
    expect(first.session.tunerId).toBe("tuner1");

    // tuner0 is externally occupied and tuner1 is leased -> busy
    const second = await broker.tune({ channelId: "7.1" });
    expect(second).toEqual({ ok: false, reason: "busy" });

    // Once external occupant releases tuner0, broker can allocate tuner0
    externalOccupied = new Set<string>();
    const third = await broker.tune({ channelId: "7.1" });
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.session.tunerId).toBe("tuner0");
    }

    broker.dispose();
  });

  it("reclaims an idle grace-period lease immediately when another unique channel needs a tuner", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    const v2 = await broker.tune({ channelId: "7.1" });
    if (!v1.ok || !v2.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Last viewer on 5.1 leaves -> enters grace
    await broker.leave(v1.session.viewerToken);
    expect(driver.stopCalls).toHaveLength(0);

    // New unique channel 9.1 reclaims idle tuner0 immediately
    const v3 = await broker.tune({ channelId: "9.1" });
    expect(v3.ok).toBe(true);
    if (!v3.ok) {
      throw new Error("expected tune to reclaim idle grace tuner");
    }
    expect(v3.session.tunerId).toBe("tuner0");
    expect(v3.session.channelId).toBe("9.1");
    expect(driver.stopCalls).toEqual([
      {
        leaseId: v1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);

    // Old grace timer must not stop the new lease
    await clock.advanceBy(5_000);
    expect(driver.stopCalls).toHaveLength(1);
    expect(broker.getSession(v3.session.viewerToken)?.channelId).toBe("9.1");

    broker.dispose();
  });

  it("returns stream_error on start failure and purges lease viewers on retune failure without leaking tuners", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const errors: Array<{ error: unknown; operation: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      onError: (error, context) => {
        errors.push({ error, operation: context.operation });
      },
    });

    // 1. Failing start on tune() returns stream_error and rolls back cleanly
    driver.onStart = async () => {
      throw new Error("tuner lock failed");
    };
    expect(await broker.tune({ channelId: "5.1" })).toEqual({
      ok: false,
      reason: "stream_error",
    });
    expect(broker.getSnapshot().leases).toHaveLength(0);
    expect(errors.at(-1)?.operation).toBe("start");

    // Subsequent tune succeeds on tuner0 (not leaked, queue not deadlocked)
    driver.onStart = undefined;
    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed after rollback");
    }
    expect(c1.session.tunerId).toBe("tuner0");

    // 2. Failing start on follower changeChannel() returns stream_error, keeps follower on old lease, does not leak tuner1
    driver.onStart = async () => {
      throw new Error("second tuner start failed");
    };
    expect(await broker.changeChannel(f1.session.viewerToken, "7.1")).toEqual({
      ok: false,
      reason: "stream_error",
    });
    expect(broker.getSession(f1.session.viewerToken)?.leaseId).toBe(c1.session.leaseId);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // 3. Failing retune on controller changeChannel() purges failed lease and ALL its viewers (no stale generation)
    driver.onStart = undefined;
    driver.onRetune = async () => {
      throw new Error("retune failed");
    };
    expect(await broker.changeChannel(c1.session.viewerToken, "9.1")).toEqual({
      ok: false,
      reason: "stream_error",
    });
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(broker.getSnapshot().leases).toHaveLength(0);
    expect(errors.at(-1)?.operation).toBe("retune");

    // 4. tuner0 is free again and changeQuality retune failure also purges lease + viewers
    driver.onRetune = undefined;
    const c2 = await broker.tune({ channelId: "7.1" });
    const f2 = await broker.tune({ channelId: "7.1" });
    if (!c2.ok || !f2.ok) {
      throw new Error("expected tunes to succeed");
    }
    expect(c2.session.tunerId).toBe("tuner0");

    driver.onRetune = async () => {
      throw new Error("quality retune failed");
    };
    expect(await broker.changeQuality(c2.session.viewerToken, "540p")).toEqual({
      ok: false,
      reason: "stream_error",
    });
    expect(broker.getSession(c2.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f2.session.viewerToken)).toBeUndefined();
    expect(broker.getSnapshot().leases).toHaveLength(0);

    broker.dispose();
  });

  it("stops the old lease after grace when a sole controller switches to an already-active channel", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 4_000,
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const c2 = await broker.tune({ channelId: "7.1" });
    if (!c1.ok || !c2.ok) {
      throw new Error("expected tunes to succeed");
    }

    const switched = await broker.changeChannel(c1.session.viewerToken, "7.1");
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.session.leaseId).toBe(c2.session.leaseId);
      expect(switched.session.role).toBe("follower");
    }

    expect(driver.stopCalls).toHaveLength(0);
    await clock.advanceBy(4_000);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);

    // Also verify setExternalOccupiedTuners excludes tuner0
    broker.setExternalOccupiedTuners(["tuner0"]);
    const busy = await broker.tune({ channelId: "9.1" });
    expect(busy).toEqual({ ok: false, reason: "busy" });

    broker.dispose();
  });

  it("records heartbeat synchronously without waiting on a slow queued driver start so healthy viewers are not pruned", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
      idleGraceMs: 5_000,
    });

    const healthy = await broker.tune({ channelId: "5.1" });
    if (!healthy.ok) {
      throw new Error("expected tune to succeed");
    }

    // Start a 15s driver.start for a second channel
    let releaseSlowStart!: () => void;
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        releaseSlowStart = resolve;
      });

    await clock.advanceBy(5_000);
    const slowTune = broker.tune({ channelId: "7.1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.startCalls).toHaveLength(2);

    // At t=6s (while 15s start is still blocked), healthy viewer sends heartbeat -> must resolve immediately
    await clock.advanceBy(1_000);
    let hb1Resolved = false;
    const hb1Promise = broker.heartbeat(healthy.session.viewerToken).then((res) => {
      hb1Resolved = true;
      return res;
    });
    await Promise.resolve();
    expect(hb1Resolved).toBe(true);
    const hb1 = await hb1Promise;
    expect(hb1.ok).toBe(true);

    // At t=12s (past original 10s deadline, still blocked on 15s start), send another heartbeat
    await clock.advanceBy(6_000);
    const hb2 = await broker.heartbeat(healthy.session.viewerToken);
    expect(hb2.ok).toBe(true);

    // Advance to t=20s and finish the slow start
    await clock.advanceBy(8_000);
    releaseSlowStart();
    const slowResult = await slowTune;
    expect(slowResult.ok).toBe(true);

    // Sweep now: healthy viewer last heartbeated at t=12s (20s - 12s = 8s < 10s), so it must still be alive
    await broker.sweepExpiredViewers();
    expect(broker.getSession(healthy.session.viewerToken)?.channelId).toBe("5.1");
    expect(driver.stopCalls).toHaveLength(0);

    broker.dispose();
  });

  it("hides expired viewers inline in getSession, getSnapshot, and heartbeat even before sweep runs", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
    });

    const c = await broker.tune({ channelId: "5.1" });
    const f = await broker.tune({ channelId: "5.1" });
    if (!c.ok || !f.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Block mutation queue at t=5s so timer-triggered sweep cannot prune yet
    let releaseSlowStart!: () => void;
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        releaseSlowStart = resolve;
      });
    await clock.advanceBy(5_000);
    await broker.heartbeat(f.session.viewerToken);
    const slowTune = broker.tune({ channelId: "7.1" });
    await Promise.resolve();
    await Promise.resolve();

    // Advance to t=10s: c is expired, f is still alive (last hb at t=5s)
    await clock.advanceBy(5_000);

    expect(broker.getSession(c.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f.session.viewerToken)?.role).toBe("controller");
    expect(await broker.heartbeat(c.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    const snap1 = broker.getSnapshot();
    expect(snap1.leases).toHaveLength(1);
    expect(snap1.leases[0]?.viewerIds).toEqual([f.session.viewerId]);
    expect(snap1.leases[0]?.controllerViewerId).toBe(f.session.viewerId);
    expect(snap1.leases[0]?.inGracePeriod).toBe(false);

    // Advance to t=15s: f is also expired
    await clock.advanceBy(5_000);
    expect(broker.getSession(f.session.viewerToken)).toBeUndefined();
    const snap2 = broker.getSnapshot();
    expect(snap2.leases[0]?.viewerIds).toEqual([]);
    expect(snap2.leases[0]?.controllerViewerId).toBeNull();
    expect(snap2.leases[0]?.inGracePeriod).toBe(true);

    releaseSlowStart();
    await slowTune;
    broker.dispose();
  });

  it("removes only the exact matching lease and all its viewers on handleStreamExit once stop cleanup returns", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    const c2 = await broker.tune({ channelId: "7.1" });
    if (!c1.ok || !f1.ok || !c2.ok) {
      throw new Error("expected tunes to succeed");
    }

    const retuned = await broker.changeChannel(c1.session.viewerToken, "9.1");
    if (!retuned.ok) {
      throw new Error("expected retune to succeed");
    }
    expect(retuned.session.generation).toBe("gen-3");

    // Stale generation exit must be ignored without calling driver.stop
    await broker.handleStreamExit(c1.session.leaseId, c1.session.generation);
    expect(broker.getSession(c1.session.viewerToken)?.channelId).toBe("9.1");
    expect(broker.getSession(f1.session.viewerToken)?.channelId).toBe("9.1");
    expect(broker.getSnapshot().leases).toHaveLength(2);
    expect(driver.stopCalls).toHaveLength(0);

    // Exact generation exit invalidates all viewers and deletes lease1 once driver.stop confirms cleanup
    await broker.handleStreamExit(c1.session.leaseId, retuned.session.generation);
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(c2.session.viewerToken)?.channelId).toBe("7.1");
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: retuned.session.generation,
      },
    ]);

    // tuner0 is freed and can be reallocated
    const c3 = await broker.tune({ channelId: "11.1" });
    expect(c3.ok).toBe(true);
    if (c3.ok) {
      expect(c3.session.tunerId).toBe("tuner0");
    }

    // Also cancels grace timer when exiting during grace period so grace expiry does not double-stop
    await broker.leave(c2.session.viewerToken);
    await broker.handleStreamExit(c2.session.leaseId, c2.session.generation);
    await clock.advanceBy(5_000);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: retuned.session.generation,
      },
      {
        leaseId: c2.session.leaseId,
        tunerId: "tuner1",
        generation: c2.session.generation,
      },
    ]);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    broker.dispose();
  });

  it("catches, reports, and retries grace stop failures without deleting the lease prematurely or causing unhandled rejections", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ error: unknown; operation: string; leaseId?: string }> = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const broker = new TunerBroker({
        tunerIds: ["tuner0"],
        driver,
        clock,
        idleGraceMs: 2_000,
        stopRetryMs: 1_000,
        onError: (error, context) => {
          reportedErrors.push({
            error,
            operation: context.operation,
            ...(context.leaseId !== undefined ? { leaseId: context.leaseId } : {}),
          });
        },
      });

      const v1 = await broker.tune({ channelId: "5.1" });
      if (!v1.ok) {
        throw new Error("expected tune to succeed");
      }
      await broker.leave(v1.session.viewerToken);

      // First stop fails -> lease must remain until stop succeeds, error reported, retry scheduled
      let failStop = true;
      driver.onStop = async () => {
        if (failStop) {
          throw new Error("ffmpeg stop timeout");
        }
      };

      await clock.advanceBy(2_000);
      expect(driver.stopCalls).toHaveLength(1);
      expect(broker.getSnapshot().leases).toHaveLength(1);
      expect(reportedErrors).toHaveLength(1);
      expect(reportedErrors[0]?.operation).toBe("stop");
      expect(reportedErrors[0]?.leaseId).toBe(v1.session.leaseId);

      // Reclaim attempt while stopPending returns busy without invoking driver.stop or resetting retry
      const blocked = await broker.tune({ channelId: "7.1" });
      expect(blocked).toEqual({ ok: false, reason: "busy" });
      expect(driver.stopCalls).toHaveLength(1);
      expect(broker.getSnapshot().leases).toHaveLength(1);

      // Scheduled retry succeeds after stopRetryMs (1000ms) -> lease is deleted and tuner0 is free
      failStop = false;
      await clock.advanceBy(1_000);
      expect(broker.getSnapshot().leases).toHaveLength(0);

      const v2 = await broker.tune({ channelId: "7.1" });
      expect(v2.ok).toBe(true);
      if (v2.ok) {
        expect(v2.session.tunerId).toBe("tuner0");
      }

      // Let microtasks flush and verify zero unhandled rejections
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toHaveLength(0);

      broker.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reconciles dynamic external occupied status against broker-leased tuners and fails closed as unavailable on callback error", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string }> = [];
    let statusCallback: () => Promise<readonly string[]> = async () => [];

    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
      getExternalOccupiedTuners: () => statusCallback(),
      onError: (_error, context) => {
        reportedErrors.push({ operation: context.operation });
      },
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    const v2 = await broker.tune({ channelId: "7.1" });
    const f2 = await broker.tune({ channelId: "7.1" });
    if (!v1.ok || !v2.ok || !f2.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Put tuner0 into grace period. HDHR /status.json reports BOTH tuner0 and tuner1 as occupied.
    await broker.leave(v1.session.viewerToken);
    statusCallback = async () => ["tuner0", "tuner1"];

    // Broker must subtract its own leased tuners so it can reclaim its own idle tuner0
    const reclaimed = await broker.tune({ channelId: "9.1" });
    expect(reclaimed.ok).toBe(true);
    if (reclaimed.ok) {
      expect(reclaimed.session.tunerId).toBe("tuner0");
      expect(reclaimed.session.channelId).toBe("9.1");
    }

    // Callback error fails closed as "unavailable" without throwing or allocating
    statusCallback = async () => {
      throw new Error("HDHR status unreachable");
    };
    const unavailableTune = await broker.tune({ channelId: "11.1" });
    expect(unavailableTune).toEqual({ ok: false, reason: "unavailable" });
    expect(reportedErrors.at(-1)?.operation).toBe("external_status");

    const unavailableChange = await broker.changeChannel(f2.session.viewerToken, "11.1");
    expect(unavailableChange).toEqual({ ok: false, reason: "unavailable" });
    expect(broker.getSession(f2.session.viewerToken)?.channelId).toBe("7.1");

    // When tuner1 is externally occupied (not leased by broker), broker still refuses to allocate it
    await broker.leave(v2.session.viewerToken);
    await broker.leave(f2.session.viewerToken);
    await clock.advanceBy(5_000); // tuner1 stopped and released by broker
    statusCallback = async () => ["tuner0", "tuner1"]; // tuner0 is ours, tuner1 is external
    const busy = await broker.tune({ channelId: "11.1" });
    expect(busy).toEqual({ ok: false, reason: "busy" });

    broker.dispose();
  });

  it("trims and validates channel IDs at entry and rejects invalid channel IDs", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const invalidIds = [
      "",
      "   ",
      "../5.1",
      "5.1?transcode=heavy",
      "5.1/foo",
      "abc",
      "5.",
      ".1",
      "5.1.2",
      "5 1",
    ];
    for (const badId of invalidIds) {
      expect(await broker.tune({ channelId: badId })).toEqual({ ok: false, reason: "invalid" });
    }
    expect(driver.startCalls).toHaveLength(0);

    // Trimming works for tune and deduplicates same-channel joins
    const first = await broker.tune({ channelId: "  5.1  " });
    const second = await broker.tune({ channelId: "5.1" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      throw new Error("expected tunes to succeed");
    }
    expect(first.session.channelId).toBe("5.1");
    expect(second.session.leaseId).toBe(first.session.leaseId);
    expect(driver.startCalls).toHaveLength(1);

    // Invalid channel IDs rejected in changeChannel without calling driver
    for (const badId of invalidIds) {
      expect(await broker.changeChannel(first.session.viewerToken, badId)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(driver.retuneCalls).toHaveLength(0);

    // Trimming works in changeChannel
    const changed = await broker.changeChannel(first.session.viewerToken, "  7.1  ");
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.session.channelId).toBe("7.1");
    }

    broker.dispose();
  });

  it("restricts quality to supported HLS variants and rejects arbitrary strings", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    expect(HLS_VARIANTS).toEqual(["720p", "540p", "360p"]);

    const invalidQualities = [
      "high",
      "medium",
      "low",
      "4k",
      "",
      " 720p ",
      "1080p",
      "heavy",
      "mobile",
      "none",
    ];
    for (const badQuality of invalidQualities) {
      expect(
        await broker.tune({
          channelId: "5.1",
          quality: badQuality as HlsVariant,
        }),
      ).toEqual({ ok: false, reason: "invalid" });
    }
    expect(driver.startCalls).toHaveLength(0);

    const tuned = await broker.tune({ channelId: "5.1", quality: "360p" });
    expect(tuned.ok).toBe(true);
    if (!tuned.ok) {
      throw new Error("expected tune to succeed");
    }

    for (const badQuality of invalidQualities) {
      expect(
        await broker.changeQuality(
          tuned.session.viewerToken,
          badQuality as HlsVariant,
        ),
      ).toEqual({ ok: false, reason: "invalid" });
    }
    expect(driver.retuneCalls).toHaveLength(0);

    for (const variant of HLS_VARIANTS) {
      const updated = await broker.changeQuality(tuned.session.viewerToken, variant);
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.session.quality).toBe(variant);
      }
    }

    broker.dispose();
  });

  it("applies valid quality overrides in changeChannel and rejects invalid quality without stopping the stream", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const controller = await broker.tune({ channelId: "5.1", quality: "720p" });
    const follower = await broker.tune({ channelId: "5.1" });
    if (!controller.ok || !follower.ok) {
      throw new Error("expected initial tunes to succeed");
    }

    // Invalid quality override is rejected without mutating or stopping the active stream
    const badChange = await broker.changeChannel(controller.session.viewerToken, "7.1", {
      quality: "mobile" as HlsVariant,
    });
    expect(badChange).toEqual({ ok: false, reason: "invalid" });
    expect(driver.retuneCalls).toHaveLength(0);
    expect(driver.stopCalls).toHaveLength(0);
    expect(broker.getSession(controller.session.viewerToken)).toMatchObject({
      channelId: "5.1",
      quality: "720p",
      generation: controller.session.generation,
    });

    // Controller channel change with valid quality override passes quality to driver and updates lease/session
    const retuned = await broker.changeChannel(controller.session.viewerToken, "7.1", {
      quality: "360p",
    });
    expect(retuned.ok).toBe(true);
    if (!retuned.ok) {
      throw new Error("expected controller changeChannel with quality override to succeed");
    }
    expect(retuned.session.channelId).toBe("7.1");
    expect(retuned.session.quality).toBe("360p");
    expect(driver.retuneCalls).toHaveLength(1);
    expect(driver.retuneCalls[0]).toMatchObject({
      leaseId: controller.session.leaseId,
      channelId: "7.1",
      quality: "360p",
    });

    // Same-channel controller request with a differing quality retunes in place without demoting controller or detaching followers
    const sameChannelQualityRetune = await broker.changeChannel(
      controller.session.viewerToken,
      "7.1",
      { quality: "540p" },
    );
    expect(sameChannelQualityRetune.ok).toBe(true);
    if (!sameChannelQualityRetune.ok) {
      throw new Error("expected same-channel controller quality override to retune");
    }
    expect(sameChannelQualityRetune.session).toMatchObject({
      leaseId: controller.session.leaseId,
      channelId: "7.1",
      quality: "540p",
      role: "controller",
    });
    expect(sameChannelQualityRetune.session.generation).not.toBe(retuned.session.generation);
    expect(driver.retuneCalls).toHaveLength(2);
    expect(driver.retuneCalls[1]).toMatchObject({
      leaseId: controller.session.leaseId,
      channelId: "7.1",
      quality: "540p",
      previousGeneration: retuned.session.generation,
    });
    expect(broker.getSession(follower.session.viewerToken)).toMatchObject({
      leaseId: controller.session.leaseId,
      channelId: "7.1",
      quality: "540p",
      generation: sameChannelQualityRetune.session.generation,
      role: "follower",
    });

    // Same-channel controller request with matching quality is a no-op
    const sameChannelNoop = await broker.changeChannel(controller.session.viewerToken, "7.1", {
      quality: "540p",
    });
    expect(sameChannelNoop.ok).toBe(true);
    if (sameChannelNoop.ok) {
      expect(sameChannelNoop.session.generation).toBe(sameChannelQualityRetune.session.generation);
    }
    expect(driver.retuneCalls).toHaveLength(2);

    // Same-channel follower request with differing quality does not retune the shared lease
    const followerSameChannel = await broker.changeChannel(follower.session.viewerToken, "7.1", {
      quality: "360p",
    });
    expect(followerSameChannel.ok).toBe(true);
    if (followerSameChannel.ok) {
      expect(followerSameChannel.session).toMatchObject({
        leaseId: controller.session.leaseId,
        channelId: "7.1",
        quality: "540p",
        generation: sameChannelQualityRetune.session.generation,
        role: "follower",
      });
    }
    expect(driver.retuneCalls).toHaveLength(2);

    // Follower switching to an inactive channel with valid quality override starts the new stream with that quality
    const followerMoved = await broker.changeChannel(follower.session.viewerToken, "9.1", {
      quality: "540p",
    });
    expect(followerMoved.ok).toBe(true);
    if (!followerMoved.ok) {
      throw new Error("expected follower changeChannel with quality override to succeed");
    }
    expect(followerMoved.session.channelId).toBe("9.1");
    expect(followerMoved.session.quality).toBe("540p");
    expect(driver.startCalls).toHaveLength(2);
    expect(driver.startCalls[1]).toMatchObject({
      channelId: "9.1",
      quality: "540p",
    });

    broker.dispose();
  });

  it("reconciles setExternalOccupiedTuners against broker-leased tuners before denying or reclaiming", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    const v2 = await broker.tune({ channelId: "7.1" });
    if (!v1.ok || !v2.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Put tuner0 into idle grace period; feed raw device status reporting both tuners occupied
    await broker.leave(v1.session.viewerToken);
    broker.setExternalOccupiedTuners(["tuner0", "tuner1"]);

    // Broker must subtract its own leased tuners so it can reclaim its idle tuner0
    const reclaimed = await broker.tune({ channelId: "9.1" });
    expect(reclaimed.ok).toBe(true);
    if (reclaimed.ok) {
      expect(reclaimed.session.tunerId).toBe("tuner0");
      expect(reclaimed.session.channelId).toBe("9.1");
    }

    // Release tuner1 completely; now tuner1 in setExternalOccupiedTuners is truly external
    await broker.leave(v2.session.viewerToken);
    await clock.advanceBy(5_000);
    broker.setExternalOccupiedTuners(["tuner0", "tuner1"]);

    const busy = await broker.tune({ channelId: "11.1" });
    expect(busy).toEqual({ ok: false, reason: "busy" });

    broker.dispose();
  });

  it("catches async rejections from onError across start, retune, and stop timer callbacks without unhandledRejection", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedOps: string[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const broker = new TunerBroker({
        tunerIds: ["tuner0", "tuner1"],
        driver,
        clock,
        idleGraceMs: 2_000,
        stopRetryMs: 1_000,
        onError: async (_error, context) => {
          reportedOps.push(context.operation);
          throw new Error(`async onError failure during ${context.operation}`);
        },
      });

      // 1. Failing start triggers async onError
      driver.onStart = async () => {
        throw new Error("start boom");
      };
      expect(await broker.tune({ channelId: "5.1" })).toEqual({
        ok: false,
        reason: "stream_error",
      });

      // 2. Failing retune triggers async onError
      driver.onStart = undefined;
      const tuned1 = await broker.tune({ channelId: "5.1" });
      expect(tuned1.ok).toBe(true);
      if (!tuned1.ok) {
        throw new Error("expected tune to succeed");
      }
      driver.onRetune = async () => {
        throw new Error("retune boom");
      };
      expect(await broker.changeChannel(tuned1.session.viewerToken, "7.1")).toEqual({
        ok: false,
        reason: "stream_error",
      });

      // 3. Failing stop in grace timer callback triggers async onError
      driver.onRetune = undefined;
      const tuned2 = await broker.tune({ channelId: "9.1" });
      expect(tuned2.ok).toBe(true);
      if (!tuned2.ok) {
        throw new Error("expected second tune to succeed");
      }
      await broker.leave(tuned2.session.viewerToken);
      driver.onStop = async () => {
        throw new Error("stop boom");
      };
      await clock.advanceBy(2_000);

      // Flush microtasks + macrotask so Node emits any unhandledRejection events
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(reportedOps).toEqual(["start", "retune", "stop"]);
      expect(unhandled).toHaveLength(0);

      broker.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("enforces expectedLeaseId and controllerOnly atomically inside the mutation queue and heartbeat", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
    });

    const c = await broker.tune({ channelId: "5.1" });
    const f = await broker.tune({ channelId: "5.1" });
    const other = await broker.tune({ channelId: "7.1" });
    if (!c.ok || !f.ok || !other.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Mismatched expectedLeaseId returns not_found across all 4 methods without mutating state
    expect(
      await broker.heartbeat(c.session.viewerToken, { expectedLeaseId: other.session.leaseId }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await broker.changeQuality(c.session.viewerToken, "360p", {
        expectedLeaseId: other.session.leaseId,
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await broker.changeChannel(c.session.viewerToken, "9.1", {
        expectedLeaseId: other.session.leaseId,
        controllerOnly: true,
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await broker.leave(f.session.viewerToken, { expectedLeaseId: other.session.leaseId }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(f.session.viewerToken)?.leaseId).toBe(c.session.leaseId);

    // Follower changeChannel with controllerOnly: true is rejected with forbidden (inactive, active, or same channel)
    expect(
      await broker.changeChannel(f.session.viewerToken, "9.1", {
        expectedLeaseId: f.session.leaseId,
        controllerOnly: true,
      }),
    ).toEqual({ ok: false, reason: "forbidden" });
    expect(
      await broker.changeChannel(f.session.viewerToken, "7.1", {
        expectedLeaseId: f.session.leaseId,
        controllerOnly: true,
      }),
    ).toEqual({ ok: false, reason: "forbidden" });
    expect(
      await broker.changeChannel(f.session.viewerToken, "5.1", {
        expectedLeaseId: f.session.leaseId,
        controllerOnly: true,
      }),
    ).toEqual({ ok: false, reason: "forbidden" });
    expect(driver.startCalls).toHaveLength(2);
    expect(driver.retuneCalls).toHaveLength(0);
    expect(broker.getSession(f.session.viewerToken)?.leaseId).toBe(c.session.leaseId);

    // Queued TOCTOU test: controller switches to active channel 7.1 (moving to other.leaseId as follower)
    // while a second changeChannel for old leaseId is queued right behind it -> must fail with not_found
    let releaseFirstRetune!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseFirstRetune = resolve;
      });
    const slowQuality = broker.changeQuality(c.session.viewerToken, "360p", {
      expectedLeaseId: c.session.leaseId,
    });
    const switchToOther = broker.changeChannel(c.session.viewerToken, "7.1", {
      expectedLeaseId: c.session.leaseId,
      controllerOnly: true,
    });
    const staleOldLeaseCall = broker.changeChannel(c.session.viewerToken, "9.1", {
      expectedLeaseId: c.session.leaseId,
      controllerOnly: true,
    });
    const staleOldLeaseLeave = broker.leave(c.session.viewerToken, {
      expectedLeaseId: c.session.leaseId,
    });

    await Promise.resolve();
    await Promise.resolve();
    releaseFirstRetune();
    driver.onRetune = undefined;

    const [qRes, swRes, staleChRes, staleLeaveRes] = await Promise.all([
      slowQuality,
      switchToOther,
      staleOldLeaseCall,
      staleOldLeaseLeave,
    ]);
    expect(qRes.ok).toBe(true);
    expect(swRes.ok).toBe(true);
    expect(staleChRes).toEqual({ ok: false, reason: "not_found" });
    expect(staleLeaveRes).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(c.session.viewerToken)?.leaseId).toBe(other.session.leaseId);

    broker.dispose();
  });

  it("clamps stop retry delay to a positive minimum when idleGraceMs is 0 or stopRetryMs is 0", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 0,
      onError: (_error, context) => {
        reportedErrors.push({ operation: context.operation });
      },
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }

    // Fail the first 5 stop attempts so a 0ms tight loop would immediately burn through all 5 at t=0
    driver.onStop = async () => {
      if (driver.stopCalls.length <= 5) {
        throw new Error("stop failed");
      }
    };

    await broker.leave(v1.session.viewerToken);

    // Initial grace stop fires at 0ms (idleGraceMs: 0), fails once, and must NOT tight-loop at 0ms
    await clock.advanceBy(0);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);
    expect(reportedErrors).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Still waiting for the clamped minimum retry delay (1000ms)
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    // At 1000ms, exactly one retry fires
    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(reportedErrors).toHaveLength(2);

    // Explicit stopRetryMs: 0 is also clamped to the positive minimum
    broker.dispose();

    const clock2 = new FakeClock();
    const driver2 = new FakeStreamDriver();
    driver2.onStop = async () => {
      if (driver2.stopCalls.length <= 5) {
        throw new Error("stop failed");
      }
    };
    const broker2 = new TunerBroker({
      tunerIds: ["tuner0"],
      driver: driver2,
      clock: clock2,
      idleGraceMs: 500,
      stopRetryMs: 0,
    });

    const v2 = await broker2.tune({ channelId: "5.1" });
    if (!v2.ok) {
      throw new Error("expected tune to succeed");
    }
    await broker2.leave(v2.session.viewerToken);
    await clock2.advanceBy(500);
    await broker2.sweepExpiredViewers();
    expect(driver2.stopCalls).toHaveLength(1);

    await clock2.advanceBy(999);
    await broker2.sweepExpiredViewers();
    expect(driver2.stopCalls).toHaveLength(1);

    await clock2.advanceBy(1);
    await broker2.sweepExpiredViewers();
    expect(driver2.stopCalls).toHaveLength(2);

    broker2.dispose();
  });

  it("ignores a fired queued old grace timer after the lease is rejoined and re-left", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    let tokenSeq = 0;
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      idleGraceMs: 5_000,
      createToken: () => `tok-${++tokenSeq}`,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }
    expect(v1.session.viewerToken).toBe("tok-1");

    // v1 leaves at t=0 -> schedules Timer #1 for t=5000
    await broker.leave(v1.session.viewerToken);
    expect(driver.stopCalls).toHaveLength(0);

    // At t=4000, block the mutation queue with a slow tune on another channel
    await clock.advanceBy(4_000);
    let releaseSlowStart!: () => void;
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        releaseSlowStart = resolve;
      });
    const slowOther = broker.tune({ channelId: "7.1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.startCalls).toHaveLength(2);

    // Queue a rejoin of 5.1 (will receive tok-3 after slowOther gets tok-2) and an immediate re-leave
    const rejoin = broker.tune({ channelId: "5.1" });
    const reLeave = broker.leave("tok-3");

    // Advance to t=5000 while slowOther is still blocked: Timer #1 fires and enqueues stopLeaseIfEmpty behind reLeave
    await clock.advanceBy(1_000);
    expect(driver.stopCalls).toHaveLength(0);

    // Release slowOther: slowOther -> rejoin -> reLeave (schedules Timer #2 for t=10000) -> stale Timer #1 stop
    driver.onStart = undefined;
    releaseSlowStart();
    const [otherRes, rejoinRes, reLeaveRes] = await Promise.all([slowOther, rejoin, reLeave]);
    await broker.sweepExpiredViewers();

    expect(otherRes.ok).toBe(true);
    expect(rejoinRes.ok).toBe(true);
    if (rejoinRes.ok) {
      expect(rejoinRes.session.leaseId).toBe(v1.session.leaseId);
      expect(rejoinRes.session.viewerToken).toBe("tok-3");
    }
    expect(reLeaveRes).toEqual({ ok: true });

    // Stale Timer #1 must NOT have stopped the lease early
    expect(driver.stopCalls).toHaveLength(0);
    expect(broker.getSnapshot().leases.some((l) => l.leaseId === v1.session.leaseId)).toBe(true);

    // New grace period runs full 5000ms from t=5000 to t=10000
    await clock.advanceBy(4_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(0);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toEqual([
      {
        leaseId: v1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);

    broker.dispose();
  });

  it("stops and reclaims newly started destination if follower expires during async changeChannel", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string; tunerId?: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0", "tuner1"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
      idleGraceMs: 0,
      onError: (_error, context) => {
        reportedErrors.push({
          operation: context.operation,
          ...(context.tunerId !== undefined ? { tunerId: context.tunerId } : {}),
        });
      },
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    // Follower requests inactive channel 9.1; driver.start blocks past heartbeatTimeoutMs
    let releaseStart!: () => void;
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        releaseStart = resolve;
      });
    const pendingChange = broker.changeChannel(f1.session.viewerToken, "9.1");
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.startCalls).toHaveLength(2);

    // Controller heartbeats at t=6s (stays alive), follower does not
    await clock.advanceBy(6_000);
    expect((await broker.heartbeat(c1.session.viewerToken)).ok).toBe(true);

    // Advance to t=10s -> follower is now expired; finish driver.start
    await clock.advanceBy(4_000);
    driver.onStart = undefined;
    releaseStart();

    const changeRes = await pendingChange;
    expect(changeRes).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(c1.session.viewerToken)?.role).toBe("controller");
    expect(broker.getSession(c1.session.viewerToken)?.channelId).toBe("5.1");

    // Newly started destination on tuner1 must have been stopped and reclaimed immediately
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.stopCalls[0]).toEqual({
      leaseId: driver.startCalls[1]!.leaseId,
      tunerId: "tuner1",
      generation: "gen-2",
    });
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // tuner1 is free again
    expect((await broker.heartbeat(c1.session.viewerToken)).ok).toBe(true);
    const f2 = await broker.tune({ channelId: "5.1" });
    if (!f2.ok) {
      throw new Error("expected second follower tune to succeed");
    }

    // If cleanup stop fails after follower expiry, broker tracks orphan lease and retries after clamped stopRetryMs
    let failCleanupStop = true;
    driver.onStop = async () => {
      if (failCleanupStop) {
        throw new Error("cleanup stop failed");
      }
    };
    let releaseStart2!: () => void;
    driver.onStart = () =>
      new Promise<void>((resolve) => {
        releaseStart2 = resolve;
      });
    const pendingChange2 = broker.changeChannel(f2.session.viewerToken, "11.1");
    await Promise.resolve();
    await Promise.resolve();

    await clock.advanceBy(6_000);
    expect((await broker.heartbeat(c1.session.viewerToken)).ok).toBe(true);
    await clock.advanceBy(4_000);
    driver.onStart = undefined;
    releaseStart2();

    expect(await pendingChange2).toEqual({ ok: false, reason: "not_found" });
    expect(reportedErrors).toContainEqual({ operation: "stop", tunerId: "tuner1" });
    // Orphan lease retained while stop failed so tuner1 cannot be double-allocated
    expect(broker.getSnapshot().leases).toHaveLength(2);
    expect(broker.getSnapshot().leases[1]?.inGracePeriod).toBe(true);

    // Retry fires after clamped minimum 1000ms (since idleGraceMs=0) and frees tuner1
    failCleanupStop = false;
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(broker.getSnapshot().leases).toHaveLength(2);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(broker.getSnapshot().leases).toHaveLength(1);

    broker.dispose();
  });

  it("does not revive an expired controller when changeQuality retune finishes after heartbeat timeout", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
      idleGraceMs: 2_000,
    });

    const c1 = await broker.tune({ channelId: "5.1", quality: "720p" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    let releaseRetune!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseRetune = resolve;
      });
    const pendingQuality = broker.changeQuality(c1.session.viewerToken, "540p");
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.retuneCalls).toHaveLength(1);

    // Follower stays alive; controller does not heartbeat
    await clock.advanceBy(6_000);
    expect((await broker.heartbeat(f1.session.viewerToken)).ok).toBe(true);

    // Controller expires at t=10s while retune is still in flight
    await clock.advanceBy(4_000);
    driver.onRetune = undefined;
    releaseRetune();

    expect(await pendingQuality).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(await broker.heartbeat(c1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Live follower is promoted to controller and sees the updated quality + generation
    const f1Session = broker.getSession(f1.session.viewerToken);
    expect(f1Session?.role).toBe("controller");
    expect(f1Session?.quality).toBe("540p");
    expect(f1Session?.generation).toBe("gen-2");

    // Sole controller expiring during changeQuality puts lease into grace and stops with the new generation
    await broker.sweepExpiredViewers();
    let releaseRetune2!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseRetune2 = resolve;
      });
    const pendingQuality2 = broker.changeQuality(f1.session.viewerToken, "360p");
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.retuneCalls).toHaveLength(2);

    await clock.advanceBy(10_000);
    driver.onRetune = undefined;
    releaseRetune2();

    expect(await pendingQuality2).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(broker.getSnapshot().leases[0]?.inGracePeriod).toBe(true);

    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-3",
      },
    ]);

    broker.dispose();
  });

  it("does not revive an expired controller when changeChannel retune finishes after heartbeat timeout", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      heartbeatTimeoutMs: 10_000,
      idleGraceMs: 2_000,
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    let releaseRetune!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseRetune = resolve;
      });
    const pendingChange = broker.changeChannel(c1.session.viewerToken, "9.1");
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.retuneCalls).toHaveLength(1);

    // Follower heartbeats at t=6s; controller does not
    await clock.advanceBy(6_000);
    expect((await broker.heartbeat(f1.session.viewerToken)).ok).toBe(true);

    // Controller expires at t=10s; retune completes
    await clock.advanceBy(4_000);
    driver.onRetune = undefined;
    releaseRetune();

    expect(await pendingChange).toEqual({ ok: false, reason: "not_found" });
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();

    // Surviving follower becomes controller on the retuned channel + generation
    const f1Session = broker.getSession(f1.session.viewerToken);
    expect(f1Session?.role).toBe("controller");
    expect(f1Session?.channelId).toBe("9.1");
    expect(f1Session?.generation).toBe("gen-2");

    // If the controller DOES heartbeat during a long retune, the mutation succeeds
    await broker.sweepExpiredViewers();
    let releaseRetune2!: () => void;
    driver.onRetune = () =>
      new Promise<void>((resolve) => {
        releaseRetune2 = resolve;
      });
    const pendingHealthyChange = broker.changeChannel(f1.session.viewerToken, "11.1");
    await Promise.resolve();
    await Promise.resolve();
    expect(driver.retuneCalls).toHaveLength(2);

    await clock.advanceBy(6_000);
    expect((await broker.heartbeat(f1.session.viewerToken)).ok).toBe(true);
    await clock.advanceBy(6_000);
    driver.onRetune = undefined;
    releaseRetune2();

    const healthyRes = await pendingHealthyChange;
    expect(healthyRes.ok).toBe(true);
    if (healthyRes.ok) {
      expect(healthyRes.session.channelId).toBe("11.1");
      expect(healthyRes.session.role).toBe("controller");
      expect(healthyRes.session.generation).toBe("gen-3");
    }

    broker.dispose();
  });

  it("does not allow a same-channel tune to join a lease after grace stop fails and preserves cleanup retries", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string; leaseId?: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 2_000,
      stopRetryMs: 1_000,
      onError: (_error, context) => {
        reportedErrors.push({
          operation: context.operation,
          ...(context.leaseId !== undefined ? { leaseId: context.leaseId } : {}),
        });
      },
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected initial tune to succeed");
    }
    expect(driver.startCalls).toHaveLength(1);

    await broker.leave(v1.session.viewerToken);

    let failStop = true;
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("stop failed");
      }
    };

    // Grace stop fires and rejects -> lease remains reserved for cleanup retry
    await clock.advanceBy(2_000);
    expect(driver.stopCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(broker.getSnapshot().leases[0]?.viewerIds).toEqual([]);

    // Same-channel tune must not join the failed-stop lease or bypass its retry backoff
    const blocked = await broker.tune({ channelId: "5.1" });
    expect(blocked).toEqual({ ok: false, reason: "busy" });
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.startCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(broker.getSnapshot().leases[0]?.leaseId).toBe(v1.session.leaseId);
    expect(broker.getSnapshot().leases[0]?.viewerIds).toEqual([]);
    expect(broker.getSnapshot().leases[0]?.controllerViewerId).toBeNull();
    expect(reportedErrors).toEqual([
      { operation: "stop", leaseId: v1.session.leaseId },
    ]);

    // Once the scheduled retry succeeds, same-channel tune allocates the freed tuner with a fresh generation
    failStop = false;
    await clock.advanceBy(1_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    const v2 = await broker.tune({ channelId: "5.1" });
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.session.tunerId).toBe("tuner0");
      expect(v2.session.leaseId).not.toBe(v1.session.leaseId);
      expect(v2.session.generation).toBe("gen-2");
      expect(v2.session.role).toBe("controller");
    }
    expect(driver.stopCalls).toHaveLength(2);
    expect(driver.startCalls).toHaveLength(2);

    broker.dispose();
  });

  it("retains a stopPending cleanup lease and retries stop on controller channel retune failure until cleanup succeeds", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string; leaseId?: string; tunerId?: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 0,
      onError: (_error, context) => {
        reportedErrors.push({
          operation: context.operation,
          ...(context.leaseId !== undefined ? { leaseId: context.leaseId } : {}),
          ...(context.tunerId !== undefined ? { tunerId: context.tunerId } : {}),
        });
      },
    });

    const c1 = await broker.tune({ channelId: "5.1", quality: "540p" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    let failStop = true;
    driver.onRetune = async () => {
      throw new Error("retune stop failed");
    };
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("still stopping");
      }
    };

    expect(await broker.changeChannel(c1.session.viewerToken, "9.1")).toEqual({
      ok: false,
      reason: "stream_error",
    });

    // All viewer sessions are immediately invalidated
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(await broker.heartbeat(c1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await broker.heartbeat(f1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Empty cleanup lease remains reserved so tuner0 cannot be double-allocated
    expect(broker.getSnapshot().leases).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "540p",
        generation: "gen-1",
        controllerViewerId: null,
        viewerIds: [],
        inGracePeriod: true,
      },
    ]);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);
    expect(reportedErrors).toEqual([
      { operation: "retune", leaseId: c1.session.leaseId, tunerId: "tuner0" },
      { operation: "stop", leaseId: c1.session.leaseId, tunerId: "tuner0" },
    ]);

    // Same-channel tune skips the stopPending lease and does not bypass scheduled retry backoff
    expect(await broker.tune({ channelId: "5.1" })).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.startCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // First scheduled retry fires after clamped 1000ms
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Once stop succeeds on next backed-off retry (2x = 2000ms), cleanup lease is deleted and tuner0 is reusable
    failStop = false;
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    driver.onRetune = undefined;
    const c2 = await broker.tune({ channelId: "7.1" });
    expect(c2.ok).toBe(true);
    if (c2.ok) {
      expect(c2.session.tunerId).toBe("tuner0");
      expect(c2.session.leaseId).not.toBe(c1.session.leaseId);
      expect(c2.session.generation).toBe("gen-2");
    }

    broker.dispose();
  });

  it("retains a stopPending cleanup lease and retries stop on controller quality retune failure until cleanup succeeds", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string; leaseId?: string; tunerId?: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 3_000,
      stopRetryMs: 1_000,
      onError: (_error, context) => {
        reportedErrors.push({
          operation: context.operation,
          ...(context.leaseId !== undefined ? { leaseId: context.leaseId } : {}),
          ...(context.tunerId !== undefined ? { tunerId: context.tunerId } : {}),
        });
      },
    });

    const c1 = await broker.tune({ channelId: "5.1", quality: "720p" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    let failStop = true;
    driver.onRetune = async () => {
      throw new Error("quality retune stop failed");
    };
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("still stopping");
      }
    };

    expect(await broker.changeQuality(c1.session.viewerToken, "540p")).toEqual({
      ok: false,
      reason: "stream_error",
    });

    // All viewer sessions are immediately invalidated
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(await broker.heartbeat(c1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await broker.heartbeat(f1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Cleanup lease remains reserved on tuner0
    expect(broker.getSnapshot().leases).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "720p",
        generation: "gen-1",
        controllerViewerId: null,
        viewerIds: [],
        inGracePeriod: true,
      },
    ]);
    expect(driver.stopCalls).toHaveLength(1);
    expect(reportedErrors).toEqual([
      { operation: "retune", leaseId: c1.session.leaseId, tunerId: "tuner0" },
      { operation: "stop", leaseId: c1.session.leaseId, tunerId: "tuner0" },
    ]);

    // Scheduled retry fires after stopRetryMs (1000ms), not idleGraceMs (3000ms)
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Same-channel tune skips stopPending lease without bypassing retry backoff
    expect(await broker.tune({ channelId: "5.1" })).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Once stop succeeds on next backed-off retry (2x = 2000ms), tuner0 is freed for a fresh lease/generation
    failStop = false;
    driver.onRetune = undefined;
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    const c2 = await broker.tune({ channelId: "5.1" });
    expect(c2.ok).toBe(true);
    if (c2.ok) {
      expect(c2.session.tunerId).toBe("tuner0");
      expect(c2.session.leaseId).not.toBe(c1.session.leaseId);
      expect(c2.session.generation).toBe("gen-2");
      expect(c2.session.role).toBe("controller");
    }
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    broker.dispose();
  });

  it("retains a stopPending cleanup lease and retries stop on handleStreamExit when cleanup is still pending", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const reportedErrors: Array<{ operation: string; leaseId?: string; tunerId?: string }> = [];
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 5_000,
      stopRetryMs: 0,
      onError: (_error, context) => {
        reportedErrors.push({
          operation: context.operation,
          ...(context.leaseId !== undefined ? { leaseId: context.leaseId } : {}),
          ...(context.tunerId !== undefined ? { tunerId: context.tunerId } : {}),
        });
      },
    });

    const c1 = await broker.tune({ channelId: "5.1" });
    const f1 = await broker.tune({ channelId: "5.1" });
    if (!c1.ok || !f1.ok) {
      throw new Error("expected tunes to succeed");
    }

    let failStop = true;
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("cleanup still pending");
      }
    };

    await broker.handleStreamExit(c1.session.leaseId, c1.session.generation);

    // All viewer sessions become not_found immediately
    expect(broker.getSession(c1.session.viewerToken)).toBeUndefined();
    expect(broker.getSession(f1.session.viewerToken)).toBeUndefined();
    expect(await broker.heartbeat(c1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await broker.heartbeat(f1.session.viewerToken)).toEqual({
      ok: false,
      reason: "not_found",
    });

    // Empty stopPending cleanup lease remains reserved on tuner0
    expect(broker.getSnapshot().leases).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "720p",
        generation: "gen-1",
        controllerViewerId: null,
        viewerIds: [],
        inGracePeriod: true,
      },
    ]);
    expect(driver.stopCalls).toEqual([
      {
        leaseId: c1.session.leaseId,
        tunerId: "tuner0",
        generation: "gen-1",
      },
    ]);
    expect(reportedErrors).toEqual([
      { operation: "stop", leaseId: c1.session.leaseId, tunerId: "tuner0" },
    ]);

    // Same-channel tune skips stopPending lease without bypassing retry backoff
    expect(await broker.tune({ channelId: "5.1" })).toEqual({
      ok: false,
      reason: "busy",
    });
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.startCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // First scheduled stop retry fires after clamped 1000ms
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Once stop succeeds on next backed-off retry (2x = 2000ms), lease is deleted and tuner0 is reusable
    failStop = false;
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    const c2 = await broker.tune({ channelId: "7.1" });
    expect(c2.ok).toBe(true);
    if (c2.ok) {
      expect(c2.session.tunerId).toBe("tuner0");
      expect(c2.session.leaseId).not.toBe(c1.session.leaseId);
      expect(c2.session.generation).toBe("gen-2");
    }

    broker.dispose();
  });

  it("backs off repeated failed stop retries exponentially up to 30s while keeping the tuner reserved", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 2_000,
      stopRetryMs: 1_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }
    await broker.leave(v1.session.viewerToken);

    let failStop = true;
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("driver stop failed");
      }
    };

    // Initial grace stop fails at t=2s -> schedules 1st retry at +1s
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // 1st retry: not before 1s, fires at 1s -> schedules 2nd retry at +2s
    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // 2nd retry: does not fire at +1s or +1999ms, fires at +2s -> schedules 3rd retry at +4s
    await clock.advanceBy(1_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);

    await clock.advanceBy(999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // 3rd retry: does not fire at +2s or +3999ms, fires at +4s -> schedules 4th retry at +8s
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);

    await clock.advanceBy(1_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(4);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // 4th retry at +8s -> schedules 5th retry at +16s
    await clock.advanceBy(7_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(4);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(5);

    // 5th retry at +16s -> schedules 6th retry capped at +30s
    await clock.advanceBy(15_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(5);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(6);

    // 6th retry capped at +30s (not 32s)
    await clock.advanceBy(29_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(6);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(7);

    // Lease remains reserved so tuner0 cannot be double-allocated
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(broker.getSnapshot().leases[0]?.leaseId).toBe(v1.session.leaseId);
    expect(broker.getSnapshot().leases[0]?.inGracePeriod).toBe(true);

    // Once driver.stop recovers, the next capped retry deletes the lease
    failStop = false;
    await clock.advanceBy(29_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(7);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(8);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    broker.dispose();
  });

  it("does not reclaim a stopPending lease or bypass its scheduled retry backoff on repeated tune requests", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 2_000,
      stopRetryMs: 1_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }
    await broker.leave(v1.session.viewerToken);

    let failStop = true;
    driver.onStop = async () => {
      if (failStop) {
        throw new Error("driver stop failed");
      }
    };

    // (1) Initial grace stop fails and schedules 1st retry at +1000ms
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // (2) Repeated tune requests for other channels must not invoke driver.stop or cancel retry
    expect(await broker.tune({ channelId: "7.1" })).toEqual({ ok: false, reason: "busy" });
    expect(await broker.tune({ channelId: "9.1" })).toEqual({ ok: false, reason: "busy" });
    expect(driver.stopCalls).toHaveLength(1);
    expect(driver.startCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    await clock.advanceBy(500);
    expect(await broker.tune({ channelId: "7.1" })).toEqual({ ok: false, reason: "busy" });
    expect(driver.stopCalls).toHaveLength(1);

    // (3) Scheduled 1st retry still fires at the expected +1000ms backoff time (500ms remaining)
    await clock.advanceBy(499);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Repeated tune during 2nd backoff window (+2000ms) also does not bypass backoff
    expect(await broker.tune({ channelId: "7.1" })).toEqual({ ok: false, reason: "busy" });
    expect(driver.stopCalls).toHaveLength(2);

    // Once driver.stop recovers, the scheduled 2nd retry (+2000ms) frees tuner0
    failStop = false;
    await clock.advanceBy(1_999);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(2);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    await clock.advanceBy(1);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(3);
    expect(broker.getSnapshot().leases).toHaveLength(0);

    const v2 = await broker.tune({ channelId: "7.1" });
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.session.tunerId).toBe("tuner0");
      expect(v2.session.channelId).toBe("7.1");
    }

    broker.dispose();
  });

  it("immediately releases a stopPending lease and frees the tuner on handleConfirmedStop without waiting for the retry timer", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 2_000,
      stopRetryMs: 10_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }
    await broker.leave(v1.session.viewerToken);

    driver.onStop = async () => {
      throw new Error("driver stop failed");
    };

    // Initial grace stop fails at t=2s -> lease becomes stopPending with 10s retry backoff
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(await broker.tune({ channelId: "7.1" })).toEqual({ ok: false, reason: "busy" });

    // Confirmed stop callback releases the lease immediately without advancing the timer
    await broker.handleConfirmedStop(v1.session.leaseId, v1.session.generation);
    expect(broker.getSnapshot().leases).toHaveLength(0);
    expect(driver.stopCalls).toHaveLength(1);

    // Tuner0 is immediately reusable without waiting for the 10s retry timer
    const v2 = await broker.tune({ channelId: "7.1" });
    expect(v2.ok).toBe(true);
    if (v2.ok) {
      expect(v2.session.tunerId).toBe("tuner0");
      expect(v2.session.channelId).toBe("7.1");
    }

    // Advancing past the old retry window does not trigger a stale stop call
    await clock.advanceBy(15_000);
    await broker.sweepExpiredViewers();
    expect(driver.stopCalls).toHaveLength(1);

    broker.dispose();
  });

  it("treats handleConfirmedStop as a no-op for active, non-stopPending, mismatched-generation, or unknown leases", async () => {
    const clock = new FakeClock();
    const driver = new FakeStreamDriver();
    const broker = new TunerBroker({
      tunerIds: ["tuner0"],
      driver,
      clock,
      idleGraceMs: 2_000,
      stopRetryMs: 10_000,
    });

    const v1 = await broker.tune({ channelId: "5.1" });
    if (!v1.ok) {
      throw new Error("expected tune to succeed");
    }

    // Active lease with a viewer must not be removed
    await broker.handleConfirmedStop(v1.session.leaseId, v1.session.generation);
    expect(broker.getSnapshot().leases).toHaveLength(1);
    expect(broker.getSession(v1.session.viewerToken)).toBeDefined();

    // Idle lease still in grace period (not stopPending) must not be removed
    await broker.leave(v1.session.viewerToken);
    await broker.handleConfirmedStop(v1.session.leaseId, v1.session.generation);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Trigger stop failure so lease becomes stopPending
    driver.onStop = async () => {
      throw new Error("driver stop failed");
    };
    await clock.advanceBy(2_000);
    await broker.sweepExpiredViewers();
    expect(broker.getSnapshot().leases).toHaveLength(1);

    // Mismatched generation or unknown leaseId must not remove the lease
    await broker.handleConfirmedStop(v1.session.leaseId, "gen-other");
    await broker.handleConfirmedStop("unknown-lease", v1.session.generation);
    expect(broker.getSnapshot().leases).toHaveLength(1);

    broker.dispose();
  });
});
