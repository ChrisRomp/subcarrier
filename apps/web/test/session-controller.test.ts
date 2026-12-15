import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, type ApiClient } from "../src/api/client.js";
import type { HeartbeatResponse, WatchSession } from "../src/api/types.js";
import {
  loadStoredSession,
  saveStoredSession,
  type StorageLike,
  type TabSessionCoordinator,
} from "../src/session/coordinator.js";
import { createWatchSessionController } from "../src/session/controller.js";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSession(overrides: Partial<WatchSession> = {}): WatchSession {
  return {
    leaseId: "lease-1",
    tunerId: "tuner0",
    channelId: "5.1",
    generation: "gen-1",
    role: "controller",
    hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
    token: "tok-1",
    heartbeatIntervalMs: 200,
    viewerCount: 1,
    ...overrides,
  };
}

function makeHeartbeat(overrides: Partial<HeartbeatResponse> = {}): HeartbeatResponse {
  return {
    leaseId: "lease-1",
    tunerId: "tuner0",
    channelId: "5.1",
    generation: "gen-1",
    role: "controller",
    hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
    heartbeatIntervalMs: 200,
    viewerCount: 1,
    inGracePeriod: false,
    streamState: "running",
    ...overrides,
  };
}

function createStubCoordinator(claimed = true): TabSessionCoordinator & {
  activeToken: string | null;
  closed: boolean;
} {
  const stub = {
    activeToken: null as string | null,
    closed: false,
    claimToken: vi.fn(async (token: string) => {
      if (claimed) {
        stub.activeToken = token;
      }
      return { claimed };
    }),
    setActiveToken: vi.fn((token: string | null) => {
      stub.activeToken = token;
    }),
    close: vi.fn(() => {
      stub.closed = true;
    }),
  };
  return stub;
}

function createStubApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    getChannels: vi.fn(),
    getTuners: vi.fn(),
    startWatch: vi.fn(),
    heartbeat: vi.fn(),
    changeControllerChannel: vi.fn(),
    leave: vi.fn(async (leaseId: string) => ({ ok: true, leaseId })),
    switchChannel: vi.fn(),
    ...overrides,
  };
}

describe("createWatchSessionController", () => {
  it("prevents a stale in-flight heartbeat from overwriting a controller retune and aborts it", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const hbDeferred = createDeferred<HeartbeatResponse>();
      let capturedSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", generation: "gen-1" }))
          .mockResolvedValueOnce(
            makeSession({
              channelId: "7.1",
              generation: "gen-2",
              hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
            }),
          ),
        heartbeat: vi.fn((_leaseId, _token, opts) => {
          capturedSignal = opts?.signal;
          return hbDeferred.promise;
        }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });

      // Tune to 5.1
      await controller.selectChannel("5.1");
      expect(controller.getState().session?.channelId).toBe("5.1");

      // Advance timer to trigger first heartbeat (stays in-flight)
      await vi.advanceTimersByTimeAsync(200);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(capturedSignal?.aborted).toBe(false);

      // Retune to 7.1 while heartbeat is in-flight
      await controller.selectChannel("7.1");
      expect(capturedSignal?.aborted).toBe(true);
      expect(controller.getState().session?.channelId).toBe("7.1");
      expect(controller.getState().session?.generation).toBe("gen-2");

      // Stale heartbeat resolves with old channel 5.1 / gen-1
      hbDeferred.resolve(makeHeartbeat({ channelId: "5.1", generation: "gen-1" }));
      await Promise.resolve();
      await Promise.resolve();

      // State must still be 7.1 / gen-2
      expect(controller.getState().session?.channelId).toBe("7.1");
      expect(controller.getState().session?.generation).toBe("gen-2");

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses recursive non-overlapping heartbeats", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const firstHb = createDeferred<HeartbeatResponse>();
      const secondHb = createDeferred<HeartbeatResponse>();

      const api = createStubApi({
        switchChannel: vi.fn().mockResolvedValueOnce(makeSession({ heartbeatIntervalMs: 100 })),
        heartbeat: vi
          .fn()
          .mockImplementationOnce(() => firstHb.promise)
          .mockImplementationOnce(() => secondHb.promise),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // First heartbeat fires at 100ms
      await vi.advanceTimersByTimeAsync(100);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      // Even after 500ms more, second heartbeat must NOT fire while first is still pending
      await vi.advanceTimersByTimeAsync(500);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      // Once first resolves, next heartbeat fires 100ms later
      firstHb.resolve(makeHeartbeat({ heartbeatIntervalMs: 100 }));
      await Promise.resolve();
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(100);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards restore against a user tune started while restore is in-flight", async () => {
    const storage = createMemoryStorage();
    saveStoredSession(storage, makeSession({ channelId: "2.1", token: "tok-restored" }));
    const coordinator = createStubCoordinator();
    const restoreHb = createDeferred<HeartbeatResponse>();

    const api = createStubApi({
      heartbeat: vi.fn(() => restoreHb.promise),
      switchChannel: vi.fn().mockResolvedValueOnce(
        makeSession({ leaseId: "lease-new", channelId: "11.1", token: "tok-new" }),
      ),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    const restorePromise = controller.restore();

    // Let claimToken resolve so heartbeat is in-flight
    await Promise.resolve();
    await Promise.resolve();

    // User selects 11.1 before restore finishes
    await controller.selectChannel("11.1");
    expect(controller.getState().session?.channelId).toBe("11.1");

    // Now stale restore heartbeat finishes
    restoreHb.resolve(makeHeartbeat({ channelId: "2.1" }));
    await restorePromise;

    expect(controller.getState().session?.channelId).toBe("11.1");
    expect(controller.getState().session?.token).toBe("tok-new");

    controller.destroy();
  });

  it("cleans up superseded new session when stop() interrupts an in-flight tune", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const tuneDeferred = createDeferred<WatchSession>();

    const api = createStubApi({
      switchChannel: vi.fn(() => tuneDeferred.promise),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    const tunePromise = controller.selectChannel("5.1");
    expect(controller.getState().isTuning).toBe(true);

    // User hits Stop while tune is in-flight
    await controller.stop();
    expect(controller.getState().isTuning).toBe(false);
    expect(controller.getState().session).toBeNull();

    // Superseded tune resolves with a newly allocated lease
    tuneDeferred.resolve(makeSession({ leaseId: "lease-orphan", token: "tok-orphan" }));
    await tunePromise;

    expect(controller.getState().session).toBeNull();
    expect(api.leave).toHaveBeenCalledWith("lease-orphan", "tok-orphan");

    controller.destroy();
  });

  it("cleans up superseded new session when a second tune overtakes the first", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const firstTune = createDeferred<WatchSession>();
    const secondTune = createDeferred<WatchSession>();

    const api = createStubApi({
      switchChannel: vi
        .fn()
        .mockImplementationOnce(() => firstTune.promise)
        .mockImplementationOnce(() => secondTune.promise),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    const p1 = controller.selectChannel("5.1");
    const p2 = controller.selectChannel("7.1");

    secondTune.resolve(makeSession({ leaseId: "lease-b", channelId: "7.1", token: "tok-b" }));
    await p2;
    expect(controller.getState().session?.channelId).toBe("7.1");

    firstTune.resolve(makeSession({ leaseId: "lease-a", channelId: "5.1", token: "tok-a" }));
    await p1;

    expect(controller.getState().session?.channelId).toBe("7.1");
    expect(api.leave).toHaveBeenCalledWith("lease-a", "tok-a");

    controller.destroy();
  });

  it("clears stale session state, storage, and coordinator token on 401/404 from retune", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const onTunersChanged = vi.fn();

    const api = createStubApi({
      switchChannel: vi
        .fn()
        .mockResolvedValueOnce(makeSession({ channelId: "5.1" }))
        .mockRejectedValueOnce(new ApiRequestError(404, "not_found", "Your viewing session ended.")),
    });

    const controller = createWatchSessionController({
      api,
      storage,
      coordinator,
      onTunersChanged,
    });

    await controller.selectChannel("5.1");
    expect(controller.getState().session).not.toBeNull();
    expect(loadStoredSession(storage)).not.toBeNull();

    await controller.selectChannel("7.1");
    expect(controller.getState().session).toBeNull();
    expect(loadStoredSession(storage)).toBeNull();
    expect(coordinator.activeToken).toBeNull();
    expect(controller.getState().errorMessage).toMatch(/session ended/i);
    expect(onTunersChanged).toHaveBeenCalledTimes(2);

    controller.destroy();
  });

  it("clears session, storage, coordinator token, and stops heartbeats on 502 stream_error from controller retune", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({ channelId: "5.1", role: "controller", heartbeatIntervalMs: 200 }),
          )
          .mockRejectedValueOnce(
            new ApiRequestError(
              502,
              "stream_error",
              "Unable to start the video stream right now. Try selecting the channel again.",
            ),
          ),
        heartbeat: vi.fn().mockResolvedValue(makeHeartbeat()),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      expect(controller.getState().session).not.toBeNull();
      expect(loadStoredSession(storage)).not.toBeNull();

      await controller.selectChannel("7.1");
      expect(controller.getState().session).toBeNull();
      expect(controller.getState().isTuning).toBe(false);
      expect(loadStoredSession(storage)).toBeNull();
      expect(coordinator.activeToken).toBeNull();
      expect(controller.getState().errorMessage).toMatch(/unable to start the video stream/i);
      expect(onTunersChanged).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1000);
      expect(api.heartbeat).not.toHaveBeenCalled();

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps follower session intact and resumes heartbeats on 502 stream_error when creating a new lease fails", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              channelId: "5.1",
              role: "follower",
              token: "tok-follower",
              heartbeatIntervalMs: 200,
            }),
          )
          .mockRejectedValueOnce(
            new ApiRequestError(
              502,
              "stream_error",
              "Unable to start the video stream right now. Try selecting the channel again.",
            ),
          ),
        heartbeat: vi
          .fn()
          .mockResolvedValue(makeHeartbeat({ channelId: "5.1", role: "follower", heartbeatIntervalMs: 200 })),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      expect(controller.getState().session?.role).toBe("follower");

      await controller.selectChannel("7.1");
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().session?.token).toBe("tok-follower");
      expect(controller.getState().isTuning).toBe(false);
      expect(loadStoredSession(storage)?.token).toBe("tok-follower");
      expect(coordinator.activeToken).toBe("tok-follower");
      expect(controller.getState().errorMessage).toMatch(/unable to start the video stream/i);
      expect(onTunersChanged).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(200);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenCalledWith(
        "lease-1",
        "tok-follower",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows retrying the active channel via retryActiveChannel or re-selecting when errored", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const api = createStubApi({
      switchChannel: vi.fn().mockResolvedValueOnce(makeSession({ channelId: "5.1" })),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    await controller.selectChannel("5.1");
    const initialNonce = controller.getState().reloadNonce;

    // Clicking active channel with no error is a no-op
    await controller.selectChannel("5.1");
    expect(controller.getState().reloadNonce).toBe(initialNonce);

    // When a playback error is present, re-selecting the active channel clears error and bumps reloadNonce
    controller.setErrorMessage("Playback error.");
    await controller.selectChannel("5.1");
    expect(controller.getState().errorMessage).toBeNull();
    expect(controller.getState().reloadNonce).toBe(initialNonce + 1);

    // Explicit retryActiveChannel always bumps reloadNonce and clears error
    controller.setErrorMessage("Playback error again.");
    controller.retryActiveChannel();
    expect(controller.getState().errorMessage).toBeNull();
    expect(controller.getState().reloadNonce).toBe(initialNonce + 2);

    controller.destroy();
  });

  it("does not revoke session or clear storage on destroy (reload persistence)", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const api = createStubApi({
      switchChannel: vi.fn().mockResolvedValueOnce(makeSession({ channelId: "5.1" })),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    await controller.selectChannel("5.1");

    controller.destroy();

    expect(api.leave).not.toHaveBeenCalled();
    expect(loadStoredSession(storage)).not.toBeNull();
    expect(coordinator.closed).toBe(true);
  });
});
