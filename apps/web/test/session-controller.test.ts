import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, createApiClient, type ApiClient } from "../src/api/client.js";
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
    changeControllerQuality: vi.fn(),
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

  it("preserves active session, storage, coordinator token, and heartbeats on 404 channel_not_found", async () => {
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
              leaseId: "lease-1",
              channelId: "5.1",
              role: "controller",
              token: "tok-1",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockRejectedValueOnce(
            new ApiRequestError(404, "channel_not_found", "Channel 99.1 was not found."),
          ),
        heartbeat: vi
          .fn()
          .mockResolvedValue(
            makeHeartbeat({
              leaseId: "lease-1",
              channelId: "5.1",
              role: "controller",
              heartbeatIntervalMs: 15_000,
            }),
          ),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(coordinator.activeToken).toBe("tok-1");
      expect(loadStoredSession(storage)?.token).toBe("tok-1");

      await controller.selectChannel("99.1");
      expect(controller.getState().session?.leaseId).toBe("lease-1");
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().session?.token).toBe("tok-1");
      expect(controller.getState().isTuning).toBe(false);
      expect(controller.getState().errorMessage).toMatch(/channel 99\.1 was not found/i);
      expect(loadStoredSession(storage)?.token).toBe("tok-1");
      expect(coordinator.activeToken).toBe("tok-1");
      expect(coordinator.setActiveToken).not.toHaveBeenCalledWith(null);
      expect(onTunersChanged).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenCalledWith(
        "lease-1",
        "tok-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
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

  it("retries transient heartbeat failures after a short bounded delay instead of waiting the full 15s interval", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
        heartbeat: vi
          .fn()
          .mockRejectedValueOnce(new Error("Network error"))
          .mockResolvedValueOnce(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 }))
          .mockResolvedValueOnce(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // First heartbeat fires at the normal 15s interval and fails transiently
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(controller.getState().session?.channelId).toBe("5.1");

      // Retry must happen promptly (within 3s), not after another 15s
      await vi.advanceTimersByTimeAsync(3_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      // After recovery, cadence returns to the normal 15s interval
      await vi.advanceTimersByTimeAsync(3_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(3);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews the lease promptly (within 1s) after a channel switch succeeds rather than waiting the full interval", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<WatchSession>();
      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 }))
          .mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi.fn().mockResolvedValue(
          makeHeartbeat({
            channelId: "7.1",
            generation: "gen-2",
            hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
            heartbeatIntervalMs: 15_000,
          }),
        ),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // Start retune and let time pass while in-flight (below the 15s heartbeat interval)
      const retunePromise = controller.selectChannel("7.1");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.heartbeat).not.toHaveBeenCalled();

      // Settle retune successfully
      retuneDeferred.resolve(
        makeSession({
          channelId: "7.1",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      // Prompt renewal fires within 1s instead of waiting 15s
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenCalledWith(
        "lease-1",
        "tok-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      // Subsequent heartbeat returns to the normal 15s interval
      await vi.advanceTimersByTimeAsync(2_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(13_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews the existing lease promptly (within 1s) after a non-fatal channel switch failure", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<WatchSession>();
      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 }))
          .mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi
          .fn()
          .mockResolvedValue(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      const retunePromise = controller.selectChannel("7.1");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.heartbeat).not.toHaveBeenCalled();

      // Reject retune with a non-fatal error (session remains active)
      retuneDeferred.reject(
        new ApiRequestError(409, "all_tuners_busy", "All tuners are currently in use."),
      );
      await retunePromise;
      expect(controller.getState().session?.channelId).toBe("5.1");

      // Prompt renewal of the old lease fires within 1s instead of waiting 15s
      await vi.advanceTimersByTimeAsync(1_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenCalledWith(
        "lease-1",
        "tok-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps heartbeats alive during a slow channel switch and ignores stale heartbeat responses after retune", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<WatchSession>();
      const secondHbDeferred = createDeferred<HeartbeatResponse>();
      let secondHbSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              channelId: "5.1",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi
          .fn()
          .mockResolvedValueOnce(
            makeHeartbeat({
              channelId: "5.1",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockImplementationOnce((_leaseId, _token, opts) => {
            secondHbSignal = opts?.signal;
            return secondHbDeferred.promise;
          }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // Start a slow channel switch that remains pending beyond 30s
      const retunePromise = controller.selectChannel("7.1");
      expect(controller.getState().isTuning).toBe(true);
      expect(controller.getState().session?.channelId).toBe("5.1");

      // First heartbeat fires at 15s while switch is still in-flight
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenLastCalledWith(
        "lease-1",
        "tok-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().isTuning).toBe(true);

      // Second heartbeat fires at 30s and stays in-flight past 30s
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      expect(secondHbSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().isTuning).toBe(true);

      // Retune resolves to new channel/generation
      retuneDeferred.resolve(
        makeSession({
          channelId: "7.1",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      expect(controller.getState().isTuning).toBe(false);
      expect(controller.getState().session?.channelId).toBe("7.1");
      expect(controller.getState().session?.generation).toBe("gen-2");
      expect(secondHbSignal?.aborted).toBe(true);

      // Late resolution of the old heartbeat must not overwrite the new generation
      secondHbDeferred.resolve(
        makeHeartbeat({
          channelId: "5.1",
          generation: "gen-1",
          hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session?.channelId).toBe("7.1");
      expect(controller.getState().session?.generation).toBe("gen-2");
      expect(loadStoredSession(storage)?.generation).toBe("gen-2");

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews promptly when a channel switch starts late in the heartbeat cadence instead of resetting the full interval", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<WatchSession>();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 }))
          .mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi
          .fn()
          .mockResolvedValue(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // Advance close to the 15s heartbeat deadline before starting a switch
      await vi.advanceTimersByTimeAsync(14_500);
      expect(api.heartbeat).not.toHaveBeenCalled();

      const retunePromise = controller.selectChannel("7.1");

      // Must renew on the original 15s deadline (within 500ms), not reset to t=29.5s
      await vi.advanceTimersByTimeAsync(500);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      retuneDeferred.resolve(
        makeSession({
          channelId: "7.1",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("renews immediately when a channel switch at t=16s aborts an in-flight 15s heartbeat", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<WatchSession>();
      const firstHbDeferred = createDeferred<HeartbeatResponse>();
      let firstHbSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 }))
          .mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi
          .fn()
          .mockImplementationOnce((_leaseId, _token, opts) => {
            firstHbSignal = opts?.signal;
            return firstHbDeferred.promise;
          })
          .mockResolvedValue(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // Advance to t=16s: the 15s heartbeat fired and is still in-flight (lease last renewed at t=0)
      await vi.advanceTimersByTimeAsync(16_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(firstHbSignal?.aborted).toBe(false);

      // Start switch at t=16s; in-flight heartbeat is aborted
      const retunePromise = controller.selectChannel("7.1");
      expect(firstHbSignal?.aborted).toBe(true);

      // Must renew promptly (within 500ms) instead of resetting another 15s to t=31s
      await vi.advanceTimersByTimeAsync(500);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      retuneDeferred.resolve(
        makeSession({
          channelId: "7.1",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defers 404 heartbeat invalidation from the old follower lease while a channel switch is pending", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();
      const switchDeferred = createDeferred<WatchSession>();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              leaseId: "lease-old",
              channelId: "5.1",
              role: "follower",
              token: "tok-old",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockImplementationOnce(() => switchDeferred.promise),
        heartbeat: vi
          .fn()
          .mockRejectedValueOnce(
            new ApiRequestError(404, "not_found", "Your viewing session ended."),
          )
          .mockResolvedValue(
            makeHeartbeat({
              leaseId: "lease-new",
              channelId: "7.1",
              role: "controller",
              heartbeatIntervalMs: 15_000,
            }),
          ),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      expect(onTunersChanged).toHaveBeenCalledTimes(1);

      const observedLeaseIds: Array<string | null> = [];
      controller.subscribe(() => {
        observedLeaseIds.push(controller.getState().session?.leaseId ?? null);
      });

      // Start follower switch to 7.1
      const switchPromise = controller.selectChannel("7.1");
      expect(controller.getState().isTuning).toBe(true);

      // Old lease heartbeat fires during pending switch and returns 404
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenCalledWith(
        "lease-old",
        "tok-old",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );

      // Session state, storage, and coordinator token must remain intact while switch is pending
      expect(controller.getState().session?.leaseId).toBe("lease-old");
      expect(controller.getState().isTuning).toBe(true);
      expect(controller.getState().errorMessage).toBeNull();
      expect(loadStoredSession(storage)?.leaseId).toBe("lease-old");
      expect(coordinator.activeToken).toBe("tok-old");
      expect(onTunersChanged).toHaveBeenCalledTimes(1);

      // Switch resolves with the new session
      switchDeferred.resolve(
        makeSession({
          leaseId: "lease-new",
          channelId: "7.1",
          role: "controller",
          token: "tok-new",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await switchPromise;

      // Session transitioned cleanly to lease-new without ever clearing to null
      expect(observedLeaseIds).not.toContain(null);
      expect(controller.getState().session?.leaseId).toBe("lease-new");
      expect(controller.getState().session?.token).toBe("tok-new");
      expect(controller.getState().isTuning).toBe(false);
      expect(controller.getState().errorMessage).toBeNull();
      expect(loadStoredSession(storage)?.leaseId).toBe("lease-new");
      expect(coordinator.activeToken).toBe("tok-new");
      expect(onTunersChanged).toHaveBeenCalledTimes(2);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconciles deferred 404 heartbeat invalidation when a pending switch fails with a non-fatal error", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();
      const switchDeferred = createDeferred<WatchSession>();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              leaseId: "lease-old",
              channelId: "5.1",
              role: "follower",
              token: "tok-old",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockImplementationOnce(() => switchDeferred.promise),
        heartbeat: vi
          .fn()
          .mockRejectedValueOnce(
            new ApiRequestError(404, "not_found", "Your viewing session ended."),
          ),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      const switchPromise = controller.selectChannel("7.1");

      // Old lease heartbeat returns 404 while switch is still pending
      await vi.advanceTimersByTimeAsync(15_000);
      expect(controller.getState().session?.leaseId).toBe("lease-old");
      expect(controller.getState().isTuning).toBe(true);

      // Switch fails with a non-fatal error (409 all tuners busy)
      switchDeferred.reject(
        new ApiRequestError(409, "all_tuners_busy", "All tuners are currently busy."),
      );
      await switchPromise;

      // Deferred invalidation must now reconcile and clear the dead old lease
      expect(controller.getState().session).toBeNull();
      expect(controller.getState().isTuning).toBe(false);
      expect(loadStoredSession(storage)).toBeNull();
      expect(coordinator.activeToken).toBeNull();
      expect(controller.getState().errorMessage).toMatch(/session ended/i);
      expect(onTunersChanged).toHaveBeenCalledTimes(2);

      // No further heartbeats should fire for the cleared session
      await vi.advanceTimersByTimeAsync(20_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears session immediately on 401/404 heartbeat when not tuning", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 200 })),
        heartbeat: vi
          .fn()
          .mockRejectedValueOnce(
            new ApiRequestError(401, "unauthorized", "Your viewing session ended."),
          ),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1");
      await vi.advanceTimersByTimeAsync(200);

      expect(controller.getState().session).toBeNull();
      expect(loadStoredSession(storage)).toBeNull();
      expect(coordinator.activeToken).toBeNull();
      expect(controller.getState().errorMessage).toMatch(/session ended/i);
      expect(onTunersChanged).toHaveBeenCalledTimes(2);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves old follower session in storage/coordinator and leaves only the new session when destroyed during a pending follower switch", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const secondWatchDeferred = createDeferred<Response>();

    const fetchMock = vi.fn<typeof fetch>((url) => {
      if (url === "/api/watch") {
        if (fetchMock.mock.calls.filter(([u]) => u === "/api/watch").length === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                makeSession({
                  leaseId: "lease-old",
                  channelId: "5.1",
                  role: "follower",
                  token: "tok-old",
                  heartbeatIntervalMs: 15_000,
                }),
              ),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return secondWatchDeferred.promise;
      }

      if (typeof url === "string" && url.endsWith("/leave")) {
        const leaseId = url.split("/")[3] ?? "unknown";
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, leaseId }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }

      return Promise.reject(new Error(`Unexpected fetch URL: ${String(url)}`));
    });

    const api = createApiClient(fetchMock);
    const controller = createWatchSessionController({ api, storage, coordinator });

    await controller.selectChannel("5.1");
    expect(loadStoredSession(storage)?.leaseId).toBe("lease-old");
    expect(loadStoredSession(storage)?.token).toBe("tok-old");
    expect(coordinator.activeToken).toBe("tok-old");

    // Start follower switch to 7.1 (stays pending)
    const switchPromise = controller.selectChannel("7.1");
    expect(controller.getState().isTuning).toBe(true);

    // Destroy controller (e.g., page reload) while switch is in-flight
    controller.destroy();
    expect(coordinator.closed).toBe(true);
    expect(coordinator.activeToken).toBe("tok-old");
    expect(loadStoredSession(storage)?.leaseId).toBe("lease-old");
    expect(loadStoredSession(storage)?.token).toBe("tok-old");

    // Pending switch resolves with new session
    secondWatchDeferred.resolve(
      new Response(
        JSON.stringify(
          makeSession({
            leaseId: "lease-new",
            tunerId: "tuner1",
            channelId: "7.1",
            role: "controller",
            token: "tok-new",
            heartbeatIntervalMs: 15_000,
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await switchPromise;
    await Promise.resolve();

    // Old session storage & coordinator token must remain preserved for reload restore
    expect(loadStoredSession(storage)?.leaseId).toBe("lease-old");
    expect(loadStoredSession(storage)?.token).toBe("tok-old");
    expect(coordinator.activeToken).toBe("tok-old");

    // Only the orphaned new session should be left; old session must NOT be left
    const leaveCalls = fetchMock.mock.calls.filter(
      ([url]) => typeof url === "string" && url.endsWith("/leave"),
    );
    expect(leaveCalls).toHaveLength(1);
    expect(leaveCalls[0]![0]).toBe("/api/watch/lease-new/leave");
    expect(new Headers(leaveCalls[0]![1]?.headers).get("authorization")).toBe("Bearer tok-new");
  });

  it("asynchronously leaves the old follower session after committing/saving an accepted switch to a different lease", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();
    const leaveDeferred = createDeferred<{ ok: boolean; leaseId: string }>();
    let stateLeaseAtLeave: string | null = null;
    let storedLeaseAtLeave: string | null = null;
    let coordinatorTokenAtLeave: string | null = null;

    const api = createStubApi({
      switchChannel: vi
        .fn()
        .mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-old",
            channelId: "5.1",
            role: "follower",
            token: "tok-old",
            heartbeatIntervalMs: 15_000,
          }),
        )
        .mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-new",
            tunerId: "tuner1",
            channelId: "7.1",
            role: "controller",
            token: "tok-new",
            heartbeatIntervalMs: 15_000,
          }),
        ),
      leave: vi.fn(() => {
        stateLeaseAtLeave = controller.getState().session?.leaseId ?? null;
        storedLeaseAtLeave = loadStoredSession(storage)?.leaseId ?? null;
        coordinatorTokenAtLeave = coordinator.activeToken;
        return leaveDeferred.promise;
      }),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    await controller.selectChannel("5.1");

    // selectChannel must settle without waiting for the old follower leave to resolve
    const switchPromise = controller.selectChannel("7.1");
    const outcome = await Promise.race([
      switchPromise.then(() => "settled" as const),
      new Promise<"pending">((resolve) => setTimeout(() => resolve("pending"), 0)),
    ]);

    expect(outcome).toBe("settled");
    expect(controller.getState().session?.leaseId).toBe("lease-new");
    expect(controller.getState().isTuning).toBe(false);
    expect(api.leave).toHaveBeenCalledTimes(1);
    expect(api.leave).toHaveBeenCalledWith("lease-old", "tok-old");

    // New session must already be committed/saved before leave is invoked
    expect(stateLeaseAtLeave).toBe("lease-new");
    expect(storedLeaseAtLeave).toBe("lease-new");
    expect(coordinatorTokenAtLeave).toBe("tok-new");

    // Swallows rejected fire-and-forget leave cleanup
    leaveDeferred.reject(new Error("leave network failure"));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(controller.getState().session?.leaseId).toBe("lease-new");
    controller.destroy();
  });

  it("does not leave currentSession when follower switch returns the same lease and token or when controller retunes", async () => {
    const storage = createMemoryStorage();
    const coordinator = createStubCoordinator();

    const api = createStubApi({
      switchChannel: vi
        .fn()
        .mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-same",
            channelId: "5.1",
            role: "follower",
            token: "tok-same",
            heartbeatIntervalMs: 15_000,
          }),
        )
        .mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-same",
            channelId: "7.1",
            role: "controller",
            token: "tok-same",
            heartbeatIntervalMs: 15_000,
          }),
        )
        .mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-same",
            channelId: "9.1",
            role: "controller",
            token: "tok-same",
            heartbeatIntervalMs: 15_000,
          }),
        ),
    });

    const controller = createWatchSessionController({ api, storage, coordinator });
    await controller.selectChannel("5.1");
    await controller.selectChannel("7.1");
    await controller.selectChannel("9.1");

    expect(api.leave).not.toHaveBeenCalled();
    expect(controller.getState().session?.channelId).toBe("9.1");
    controller.destroy();
  });

  it("aborts a stalled heartbeat after 5s and schedules a 2s quick retry while ignoring late resolution", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const stalledHb = createDeferred<HeartbeatResponse>();
      let firstSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              channelId: "5.1",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
              viewerCount: 1,
            }),
          ),
        heartbeat: vi
          .fn()
          .mockImplementationOnce((_leaseId, _token, opts) => {
            firstSignal = opts?.signal;
            return stalledHb.promise;
          })
          .mockResolvedValueOnce(
            makeHeartbeat({
              channelId: "5.1",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
              viewerCount: 2,
            }),
          ),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // At 15s: first heartbeat fires and stays stalled
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(firstSignal?.aborted).toBe(false);

      // Just before 20s: still in-flight and non-overlapping
      await vi.advanceTimersByTimeAsync(4_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(firstSignal?.aborted).toBe(false);

      // At 20s (5s deadline): first heartbeat aborts and session remains active
      await vi.advanceTimersByTimeAsync(1);
      expect(firstSignal?.aborted).toBe(true);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().errorMessage).toBeNull();

      // Just before 22s: 2s quick retry has not fired yet
      await vi.advanceTimersByTimeAsync(1_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      // At 22s (2s after timeout): second heartbeat fires and succeeds
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().session?.viewerCount).toBe(2);

      // Late resolution of the timed-out first heartbeat must not overwrite state or storage
      stalledHb.resolve(
        makeHeartbeat({
          channelId: "9.9",
          generation: "gen-stale",
          heartbeatIntervalMs: 15_000,
          viewerCount: 99,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session?.channelId).toBe("5.1");
      expect(controller.getState().session?.generation).toBe("gen-1");
      expect(controller.getState().session?.viewerCount).toBe(2);
      expect(loadStoredSession(storage)?.viewerCount).toBe(2);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule a retry heartbeat when stop() intentionally aborts an in-flight heartbeat", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const stalledHb = createDeferred<HeartbeatResponse>();
      let firstSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
        heartbeat: vi.fn((_leaseId, _token, opts) => {
          firstSignal = opts?.signal;
          return stalledHb.promise;
        }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(firstSignal?.aborted).toBe(false);

      await controller.stop();
      expect(firstSignal?.aborted).toBe(true);
      expect(controller.getState().session).toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      // Advancing past 5s timeout + 2s retry + 15s interval must not trigger any further heartbeat
      await vi.advanceTimersByTimeAsync(20_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not schedule a duplicate retry heartbeat when selectChannel() intentionally aborts an in-flight heartbeat", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const stalledHb = createDeferred<HeartbeatResponse>();
      let firstSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(
            makeSession({
              channelId: "5.1",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockResolvedValueOnce(
            makeSession({
              channelId: "7.1",
              generation: "gen-2",
              hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
              heartbeatIntervalMs: 15_000,
            }),
          ),
        heartbeat: vi
          .fn()
          .mockImplementationOnce((_leaseId, _token, opts) => {
            firstSignal = opts?.signal;
            return stalledHb.promise;
          })
          .mockResolvedValue(
            makeHeartbeat({
              channelId: "7.1",
              generation: "gen-2",
              hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
              heartbeatIntervalMs: 15_000,
            }),
          ),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(firstSignal?.aborted).toBe(false);

      // Intentional mutation aborts the in-flight heartbeat and schedules only the post-retune heartbeat
      await controller.selectChannel("7.1");
      expect(firstSignal?.aborted).toBe(true);
      expect(controller.getState().session?.channelId).toBe("7.1");

      // Post-retune heartbeat fires at 500ms
      await vi.advanceTimersByTimeAsync(500);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      // Advancing past the aborted request's 5s deadline + 2s retry window must not fire a duplicate heartbeat
      await vi.advanceTimersByTimeAsync(14_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      // Next scheduled heartbeat fires on the normal 15s cadence
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(3);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a stalled restore heartbeat after 5s, clears stale session/coordinator, sets error, and ignores late settlement", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      saveStoredSession(
        storage,
        makeSession({
          leaseId: "lease-stale",
          channelId: "2.1",
          token: "tok-stale",
          heartbeatIntervalMs: 15_000,
        }),
      );
      const coordinator = createStubCoordinator();
      const stalledRestoreHb = createDeferred<HeartbeatResponse>();
      let restoreSignal: AbortSignal | undefined;

      const api = createStubApi({
        heartbeat: vi.fn((_leaseId, _token, opts) => {
          restoreSignal = opts?.signal;
          return stalledRestoreHb.promise;
        }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      let restoreSettled = false;
      const restorePromise = controller.restore().then(() => {
        restoreSettled = true;
      });

      // Let claimToken resolve so the restore heartbeat is in-flight
      await Promise.resolve();
      await Promise.resolve();
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(coordinator.activeToken).toBe("tok-stale");
      expect(restoreSignal?.aborted).toBe(false);
      expect(restoreSettled).toBe(false);

      // Just before 5s: still pending
      await vi.advanceTimersByTimeAsync(4_999);
      expect(restoreSignal?.aborted).toBe(false);
      expect(restoreSettled).toBe(false);

      // At 5s: restore aborts, settles, clears coordinator + storage, best-effort leaves, and surfaces error
      await vi.advanceTimersByTimeAsync(1);
      await restorePromise;
      expect(restoreSettled).toBe(true);
      expect(restoreSignal?.aborted).toBe(true);
      expect(coordinator.activeToken).toBeNull();
      expect(loadStoredSession(storage)).toBeNull();
      expect(controller.getState().session).toBeNull();
      expect(controller.getState().errorMessage).toMatch(/restore/i);
      expect(api.leave).toHaveBeenCalledTimes(1);
      expect(api.leave).toHaveBeenCalledWith("lease-stale", "tok-stale");

      // Late rejection of the timed-out heartbeat must not cause unhandled rejection or mutate state
      stalledRestoreHb.reject(new Error("late network failure"));
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session).toBeNull();
      expect(coordinator.activeToken).toBeNull();
      expect(loadStoredSession(storage)).toBeNull();

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("intentionally aborts an in-flight restore when selectChannel runs and leaves the new session intact past the 5s window", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      saveStoredSession(
        storage,
        makeSession({
          leaseId: "lease-old",
          channelId: "2.1",
          token: "tok-old",
          heartbeatIntervalMs: 15_000,
        }),
      );
      const coordinator = createStubCoordinator();
      const stalledRestoreHb = createDeferred<HeartbeatResponse>();
      let restoreSignal: AbortSignal | undefined;

      const api = createStubApi({
        heartbeat: vi.fn((_leaseId, _token, opts) => {
          restoreSignal = opts?.signal;
          return stalledRestoreHb.promise;
        }),
        switchChannel: vi.fn().mockResolvedValueOnce(
          makeSession({
            leaseId: "lease-new",
            channelId: "11.1",
            token: "tok-new",
            heartbeatIntervalMs: 15_000,
          }),
        ),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      const restorePromise = controller.restore();

      // Let claimToken resolve so restore heartbeat is in-flight
      await Promise.resolve();
      await Promise.resolve();
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(restoreSignal?.aborted).toBe(false);

      // User selects a new channel while restore is still pending
      await controller.selectChannel("11.1");
      await restorePromise;

      expect(restoreSignal?.aborted).toBe(true);
      expect(controller.getState().session?.leaseId).toBe("lease-new");
      expect(controller.getState().session?.channelId).toBe("11.1");
      expect(controller.getState().session?.token).toBe("tok-new");
      expect(controller.getState().errorMessage).toBeNull();
      expect(coordinator.activeToken).toBe("tok-new");
      expect(loadStoredSession(storage)?.leaseId).toBe("lease-new");
      expect(coordinator.setActiveToken).not.toHaveBeenCalledWith(null);

      // Advancing past the 5s restore timeout window must not clear or error the new session
      await vi.advanceTimersByTimeAsync(6_000);
      expect(controller.getState().session?.leaseId).toBe("lease-new");
      expect(controller.getState().errorMessage).toBeNull();
      expect(coordinator.activeToken).toBe("tok-new");
      expect(loadStoredSession(storage)?.leaseId).toBe("lease-new");

      // Late rejection/settlement of the aborted restore heartbeat must be ignored cleanly
      stalledRestoreHb.reject(new Error("late aborted restore failure"));
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session?.leaseId).toBe("lease-new");
      expect(controller.getState().errorMessage).toBeNull();
      expect(coordinator.activeToken).toBe("tok-new");
      expect(loadStoredSession(storage)?.leaseId).toBe("lease-new");
      expect(api.leave).not.toHaveBeenCalled();

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("anchors active heartbeat scheduling to request start rather than response receipt", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const firstHb = createDeferred<HeartbeatResponse>();
      const secondHb = createDeferred<HeartbeatResponse>();

      const api = createStubApi({
        switchChannel: vi
          .fn()
          .mockResolvedValueOnce(makeSession({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
        heartbeat: vi
          .fn()
          .mockImplementationOnce(() => firstHb.promise)
          .mockImplementationOnce(() => secondHb.promise)
          .mockResolvedValue(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 })),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1");

      // t=15_000: first heartbeat starts
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      // t=19_000: first heartbeat resolves slowly after 4s
      await vi.advanceTimersByTimeAsync(4_000);
      firstHb.resolve(makeHeartbeat({ channelId: "5.1", heartbeatIntervalMs: 15_000 }));
      await Promise.resolve();
      await Promise.resolve();

      // Next heartbeat must fire at t=30_000 (11s remaining), not t=34_000
      await vi.advanceTimersByTimeAsync(10_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      // Slow transient failure (4s) still retries after the 2s retry delay
      await vi.advanceTimersByTimeAsync(4_000);
      secondHb.reject(new Error("slow transient error"));
      await Promise.resolve();
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(1_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(3);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("anchors restored heartbeat scheduling to request start and clamps overdue remainder to 100ms", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      saveStoredSession(
        storage,
        makeSession({
          leaseId: "lease-restored",
          channelId: "2.1",
          token: "tok-restored",
          heartbeatIntervalMs: 15_000,
        }),
      );
      const coordinator = createStubCoordinator();
      const restoreHb = createDeferred<HeartbeatResponse>();
      const slowActiveHb = createDeferred<HeartbeatResponse>();

      const api = createStubApi({
        heartbeat: vi
          .fn()
          .mockImplementationOnce(() => restoreHb.promise)
          .mockImplementationOnce(() => slowActiveHb.promise)
          .mockResolvedValue(
            makeHeartbeat({
              leaseId: "lease-restored",
              channelId: "2.1",
              heartbeatIntervalMs: 2_000,
            }),
          ),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      const restorePromise = controller.restore();

      // Let claimToken resolve so restore heartbeat starts at t=0
      await Promise.resolve();
      await Promise.resolve();
      expect(api.heartbeat).toHaveBeenCalledTimes(1);

      // Restore heartbeat resolves slowly after 4s (t=4_000)
      await vi.advanceTimersByTimeAsync(4_000);
      restoreHb.resolve(
        makeHeartbeat({
          leaseId: "lease-restored",
          channelId: "2.1",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await restorePromise;

      // Next heartbeat must fire at t=15_000 (11s remaining), not t=19_000
      await vi.advanceTimersByTimeAsync(10_999);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);

      // If response takes 3s while returned interval is 2s, remaining is negative -> clamped to 100ms
      await vi.advanceTimersByTimeAsync(3_000);
      slowActiveHb.resolve(
        makeHeartbeat({
          leaseId: "lease-restored",
          channelId: "2.1",
          heartbeatIntervalMs: 2_000,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(99);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(api.heartbeat).toHaveBeenCalledTimes(3);

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("best-effort leaves stored lease after clearing local claim and storage on restore timeout and swallows leave rejection", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      saveStoredSession(
        storage,
        makeSession({
          leaseId: "lease-timed-out",
          channelId: "4.1",
          token: "tok-timed-out",
          heartbeatIntervalMs: 15_000,
        }),
      );
      const coordinator = createStubCoordinator();
      const stalledRestoreHb = createDeferred<HeartbeatResponse>();
      const leaveDeferred = createDeferred<{ ok: boolean; leaseId: string }>();
      let coordinatorTokenAtLeave: string | null | undefined;
      let storedSessionAtLeave: WatchSession | null | undefined;

      const api = createStubApi({
        heartbeat: vi.fn(() => stalledRestoreHb.promise),
        leave: vi.fn(() => {
          coordinatorTokenAtLeave = coordinator.activeToken;
          storedSessionAtLeave = loadStoredSession(storage);
          return leaveDeferred.promise;
        }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      const restorePromise = controller.restore();

      await Promise.resolve();
      await Promise.resolve();

      // At 5s timeout: restore settles without waiting on leave, having cleared local claim/storage first
      await vi.advanceTimersByTimeAsync(5_000);
      await restorePromise;

      expect(api.leave).toHaveBeenCalledTimes(1);
      expect(api.leave).toHaveBeenCalledWith("lease-timed-out", "tok-timed-out");
      expect(coordinatorTokenAtLeave).toBeNull();
      expect(storedSessionAtLeave).toBeNull();

      // Rejected best-effort leave and late heartbeat settlement must not cause unhandled rejections
      leaveDeferred.reject(new Error("leave failed"));
      stalledRestoreHb.resolve(makeHeartbeat({ leaseId: "lease-timed-out", channelId: "4.1" }));
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session).toBeNull();
      expect(coordinator.activeToken).toBeNull();
      expect(loadStoredSession(storage)).toBeNull();

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not leave stored lease when restore fails with non-timeout error or is intentionally aborted by stop/destroy", async () => {
    vi.useFakeTimers();
    try {
      // Case 1: non-timeout heartbeat failure during restore
      const storage1 = createMemoryStorage();
      saveStoredSession(
        storage1,
        makeSession({ leaseId: "lease-404", channelId: "4.1", token: "tok-404" }),
      );
      const coordinator1 = createStubCoordinator();
      const api1 = createStubApi({
        heartbeat: vi
          .fn()
          .mockRejectedValueOnce(new ApiRequestError(404, "not_found", "Session expired.")),
      });
      const controller1 = createWatchSessionController({
        api: api1,
        storage: storage1,
        coordinator: coordinator1,
      });
      await controller1.restore();
      expect(coordinator1.activeToken).toBeNull();
      expect(loadStoredSession(storage1)).toBeNull();
      expect(api1.leave).not.toHaveBeenCalled();
      controller1.destroy();

      // Case 2: intentional abort via stop() during in-flight restore
      const storage2 = createMemoryStorage();
      saveStoredSession(
        storage2,
        makeSession({ leaseId: "lease-stop", channelId: "4.1", token: "tok-stop" }),
      );
      const coordinator2 = createStubCoordinator();
      const restoreHb2 = createDeferred<HeartbeatResponse>();
      const api2 = createStubApi({
        heartbeat: vi.fn(() => restoreHb2.promise),
      });
      const controller2 = createWatchSessionController({
        api: api2,
        storage: storage2,
        coordinator: coordinator2,
      });
      const p2 = controller2.restore();
      await Promise.resolve();
      await Promise.resolve();
      await controller2.stop();
      await p2;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(api2.leave).not.toHaveBeenCalled();
      restoreHb2.reject(new Error("late rejection after stop"));
      await Promise.resolve();
      controller2.destroy();

      // Case 3: intentional abort via destroy() during in-flight restore
      const storage3 = createMemoryStorage();
      saveStoredSession(
        storage3,
        makeSession({ leaseId: "lease-destroy", channelId: "4.1", token: "tok-destroy" }),
      );
      const coordinator3 = createStubCoordinator();
      const restoreHb3 = createDeferred<HeartbeatResponse>();
      const api3 = createStubApi({
        heartbeat: vi.fn(() => restoreHb3.promise),
      });
      const controller3 = createWatchSessionController({
        api: api3,
        storage: storage3,
        coordinator: coordinator3,
      });
      const p3 = controller3.restore();
      await Promise.resolve();
      await Promise.resolve();
      controller3.destroy();
      await p3;
      await vi.advanceTimersByTimeAsync(6_000);
      expect(api3.leave).not.toHaveBeenCalled();
      restoreHb3.reject(new Error("late rejection after destroy"));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retunes controller quality, skips same-quality and follower calls, and invalidates on 502 stream_error", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const onTunersChanged = vi.fn();

      const api = createStubApi({
        switchChannel: vi.fn().mockResolvedValueOnce(
          makeSession({
            channelId: "5.1",
            quality: "720p",
            generation: "gen-1",
            role: "controller",
          }),
        ),
        changeControllerQuality: vi
          .fn()
          .mockResolvedValueOnce({
            leaseId: "lease-1",
            tunerId: "tuner0",
            channelId: "5.1",
            quality: "540p",
            generation: "gen-2",
            role: "controller",
            hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
            heartbeatIntervalMs: 5_000,
            viewerCount: 1,
            inGracePeriod: false,
            streamState: "running",
          })
          .mockRejectedValueOnce(
            new ApiRequestError(502, "stream_error", "Unable to start stream."),
          ),
        heartbeat: vi.fn().mockResolvedValue({
          leaseId: "lease-1",
          tunerId: "tuner0",
          channelId: "5.1",
          quality: "540p",
          generation: "gen-2",
          role: "controller",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 5_000,
          viewerCount: 1,
          inGracePeriod: false,
          streamState: "running",
        }),
      });

      const controller = createWatchSessionController({
        api,
        storage,
        coordinator,
        onTunersChanged,
      });

      await controller.selectChannel("5.1", "720p");
      expect(api.switchChannel).toHaveBeenCalledWith(null, "5.1", "720p");

      // Same-quality request is a no-op
      await controller.selectQuality("720p");
      expect(api.changeControllerQuality).not.toHaveBeenCalled();

      // Controller quality change updates generation, quality, hlsUrl, and storage
      await controller.selectQuality("540p");
      expect(api.changeControllerQuality).toHaveBeenCalledTimes(1);
      expect(api.changeControllerQuality).toHaveBeenCalledWith("lease-1", "tok-1", "540p");
      expect(controller.getState().session).toMatchObject({
        leaseId: "lease-1",
        quality: "540p",
        generation: "gen-2",
        hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
        token: "tok-1",
      });
      expect(loadStoredSession(storage)?.quality).toBe("540p");
      expect(onTunersChanged).toHaveBeenCalledTimes(2);

      // 502 stream_error during quality retune invalidates the dead lease
      await controller.selectQuality("360p");
      expect(controller.getState().session).toBeNull();
      expect(controller.getState().isTuning).toBe(false);
      expect(controller.getState().errorMessage).toBe("Unable to start stream.");
      expect(loadStoredSession(storage)).toBeNull();

      controller.destroy();

      // Follower selectQuality is a no-op
      const followerApi = createStubApi({
        switchChannel: vi.fn().mockResolvedValueOnce(
          makeSession({
            channelId: "5.1",
            quality: "720p",
            generation: "gen-1",
            role: "follower",
          }),
        ),
      });
      const followerController = createWatchSessionController({
        api: followerApi,
        storage: createMemoryStorage(),
        coordinator: createStubCoordinator(),
      });
      await followerController.selectChannel("5.1", "720p");
      await followerController.selectQuality("360p");
      expect(followerApi.changeControllerQuality).not.toHaveBeenCalled();
      followerController.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps heartbeats alive during a slow quality retune and ignores stale heartbeat responses after retune", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<HeartbeatResponse>();
      const secondHbDeferred = createDeferred<HeartbeatResponse>();
      let secondHbSignal: AbortSignal | undefined;

      const api = createStubApi({
        switchChannel: vi.fn().mockResolvedValueOnce(
          makeSession({
            channelId: "5.1",
            quality: "720p",
            generation: "gen-1",
            heartbeatIntervalMs: 15_000,
          }),
        ),
        changeControllerQuality: vi.fn().mockImplementationOnce(() => retuneDeferred.promise),
        heartbeat: vi
          .fn()
          .mockResolvedValueOnce(
            makeHeartbeat({
              channelId: "5.1",
              quality: "720p",
              generation: "gen-1",
              heartbeatIntervalMs: 15_000,
            }),
          )
          .mockImplementationOnce((_leaseId, _token, opts) => {
            secondHbSignal = opts?.signal;
            return secondHbDeferred.promise;
          }),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1", "720p");

      // Start a slow quality retune that remains pending beyond 30s
      const retunePromise = controller.selectQuality("360p");
      expect(controller.getState().isTuning).toBe(true);
      expect(controller.getState().session?.quality).toBe("720p");

      // First heartbeat fires at 15s while quality retune is still in-flight
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(1);
      expect(api.heartbeat).toHaveBeenLastCalledWith(
        "lease-1",
        "tok-1",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(controller.getState().session?.quality).toBe("720p");
      expect(controller.getState().isTuning).toBe(true);

      // Second heartbeat fires at 30s and stays in-flight (below the 5s request deadline)
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.heartbeat).toHaveBeenCalledTimes(2);
      expect(secondHbSignal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(secondHbSignal?.aborted).toBe(false);
      expect(controller.getState().session?.quality).toBe("720p");
      expect(controller.getState().isTuning).toBe(true);

      // Quality retune resolves to new quality/generation
      retuneDeferred.resolve(
        makeHeartbeat({
          channelId: "5.1",
          quality: "360p",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      expect(controller.getState().isTuning).toBe(false);
      expect(controller.getState().session?.quality).toBe("360p");
      expect(controller.getState().session?.generation).toBe("gen-2");
      expect(controller.getState().session?.hlsUrl).toBe("/hls/lease-1/gen-2/master.m3u8");
      expect(secondHbSignal?.aborted).toBe(true);

      // Late resolution of the old heartbeat must not overwrite the new generation or quality
      secondHbDeferred.resolve(
        makeHeartbeat({
          channelId: "5.1",
          quality: "720p",
          generation: "gen-1",
          hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(controller.getState().session?.quality).toBe("360p");
      expect(controller.getState().session?.generation).toBe("gen-2");
      expect(loadStoredSession(storage)?.quality).toBe("360p");
      expect(loadStoredSession(storage)?.generation).toBe("gen-2");

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not revive a stopped session when a pending quality retune resolves after stop()", async () => {
    vi.useFakeTimers();
    try {
      const storage = createMemoryStorage();
      const coordinator = createStubCoordinator();
      const retuneDeferred = createDeferred<HeartbeatResponse>();

      const api = createStubApi({
        switchChannel: vi.fn().mockResolvedValueOnce(
          makeSession({
            channelId: "5.1",
            quality: "720p",
            generation: "gen-1",
            heartbeatIntervalMs: 15_000,
          }),
        ),
        changeControllerQuality: vi.fn().mockImplementationOnce(() => retuneDeferred.promise),
      });

      const controller = createWatchSessionController({ api, storage, coordinator });
      await controller.selectChannel("5.1", "720p");

      const retunePromise = controller.selectQuality("540p");
      expect(controller.getState().isTuning).toBe(true);

      // User stops watching while the quality retune is still pending
      await controller.stop();
      expect(api.leave).toHaveBeenCalledWith("lease-1", "tok-1");
      expect(controller.getState().session).toBeNull();
      expect(controller.getState().isTuning).toBe(false);
      expect(loadStoredSession(storage)).toBeNull();

      // Late resolution of the superseded quality retune must be ignored
      retuneDeferred.resolve(
        makeHeartbeat({
          channelId: "5.1",
          quality: "540p",
          generation: "gen-2",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 15_000,
        }),
      );
      await retunePromise;

      expect(controller.getState().session).toBeNull();
      expect(controller.getState().isTuning).toBe(false);
      expect(loadStoredSession(storage)).toBeNull();

      // No heartbeats should fire after stop()
      await vi.advanceTimersByTimeAsync(20_000);
      expect(api.heartbeat).not.toHaveBeenCalled();

      controller.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
