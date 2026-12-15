import { describe, expect, it, vi } from "vitest";
import {
  clearStoredSession,
  createTabSessionCoordinator,
  loadStoredSession,
  saveStoredSession,
  type BroadcastChannelLike,
  type StorageLike,
} from "../src/session/coordinator.js";
import type { WatchSession } from "../src/api/types.js";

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

class FakeBroadcastBus {
  private readonly listeners = new Set<{
    id: symbol;
    handler: (event: { data: unknown }) => void;
  }>();

  createChannel(): BroadcastChannelLike {
    const id = Symbol("channel");
    const localHandlers = new Set<(event: { data: unknown }) => void>();

    return {
      postMessage: (data: unknown) => {
        for (const entry of this.listeners) {
          if (entry.id !== id) {
            entry.handler({ data });
          }
        }
      },
      addEventListener: (_type, listener) => {
        localHandlers.add(listener);
        this.listeners.add({ id, handler: listener });
      },
      removeEventListener: (_type, listener) => {
        localHandlers.delete(listener);
        for (const entry of this.listeners) {
          if (entry.id === id && entry.handler === listener) {
            this.listeners.delete(entry);
          }
        }
      },
      close: () => {
        for (const entry of [...this.listeners]) {
          if (entry.id === id) {
            this.listeners.delete(entry);
          }
        }
        localHandlers.clear();
      },
    };
  }
}

const SAMPLE_SESSION: WatchSession = {
  leaseId: "lease-1",
  tunerId: "tuner0",
  channelId: "5.1",
  generation: "gen-1",
  role: "controller",
  hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
  token: "tok-secret-1",
  heartbeatIntervalMs: 5000,
  viewerCount: 1,
};

describe("session storage helpers", () => {
  it("round-trips a valid watch session and clears it", () => {
    const storage = createMemoryStorage();
    expect(loadStoredSession(storage)).toBeNull();

    saveStoredSession(storage, SAMPLE_SESSION);
    expect(loadStoredSession(storage)).toEqual(SAMPLE_SESSION);

    clearStoredSession(storage);
    expect(loadStoredSession(storage)).toBeNull();
  });

  it("returns null for malformed JSON in storage", () => {
    const storage = createMemoryStorage();
    storage.setItem("subcarrier.watchSession", "{bad-json");
    expect(loadStoredSession(storage)).toBeNull();
  });
});

describe("createTabSessionCoordinator", () => {
  it("allows a single reloaded tab to claim its stored token", async () => {
    const bus = new FakeBroadcastBus();
    const tab1 = createTabSessionCoordinator({
      channel: bus.createChannel(),
      tabId: "tab-1",
      probeTimeoutMs: 10,
    });

    const result = await tab1.claimToken("tok-secret-1");
    expect(result).toEqual({ claimed: true });
    tab1.close();
  });

  it("prevents a duplicated tab from reusing a token already active in a live tab", async () => {
    const bus = new FakeBroadcastBus();
    const originalTab = createTabSessionCoordinator({
      channel: bus.createChannel(),
      tabId: "tab-original",
      probeTimeoutMs: 10,
    });
    const duplicateTab = createTabSessionCoordinator({
      channel: bus.createChannel(),
      tabId: "tab-duplicate",
      probeTimeoutMs: 10,
    });

    originalTab.setActiveToken("tok-secret-1");

    const duplicateResult = await duplicateTab.claimToken("tok-secret-1");
    expect(duplicateResult).toEqual({ claimed: false });

    // Once the original tab releases the token, another tab can claim it
    originalTab.setActiveToken(null);
    const retryResult = await duplicateTab.claimToken("tok-secret-1");
    expect(retryResult).toEqual({ claimed: true });

    originalTab.close();
    duplicateTab.close();
  });

  it("resolves simultaneous probes deterministically so only one tab claims the token", async () => {
    const bus = new FakeBroadcastBus();
    const tabA = createTabSessionCoordinator({
      channel: bus.createChannel(),
      tabId: "tab-a",
      probeTimeoutMs: 20,
    });
    const tabB = createTabSessionCoordinator({
      channel: bus.createChannel(),
      tabId: "tab-b",
      probeTimeoutMs: 20,
    });

    const [resA, resB] = await Promise.all([
      tabA.claimToken("tok-race"),
      tabB.claimToken("tok-race"),
    ]);

    expect([resA.claimed, resB.claimed].filter(Boolean)).toHaveLength(1);
    expect(resA).toEqual({ claimed: true });
    expect(resB).toEqual({ claimed: false });

    tabA.close();
    tabB.close();
  });

  it("cancels pending probe timers and settles claims as false when closed", async () => {
    vi.useFakeTimers();
    try {
      const bus = new FakeBroadcastBus();
      const tab = createTabSessionCoordinator({
        channel: bus.createChannel(),
        tabId: "tab-closing",
        probeTimeoutMs: 500,
      });

      const claimPromise = tab.claimToken("tok-pending");
      expect(vi.getTimerCount()).toBe(1);

      tab.close();
      expect(vi.getTimerCount()).toBe(0);

      await expect(claimPromise).resolves.toEqual({ claimed: false });
      await expect(tab.claimToken("tok-after-close")).resolves.toEqual({ claimed: false });
    } finally {
      vi.useRealTimers();
    }
  });
});
