import type { WatchSession } from "../api/types.js";

export const WATCH_SESSION_STORAGE_KEY = "subcarrier.watchSession";
export const WATCH_SESSION_CHANNEL_NAME = "subcarrier-watch-session";

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface BroadcastChannelLike {
  postMessage(data: unknown): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  close(): void;
}

type CoordinatorMessage =
  | { type: "token_probe"; token: string; senderTabId: string }
  | { type: "token_in_use"; token: string; senderTabId: string; targetTabId: string };

function isWatchSession(value: unknown): value is WatchSession {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.leaseId === "string" &&
    typeof candidate.tunerId === "string" &&
    typeof candidate.channelId === "string" &&
    typeof candidate.generation === "string" &&
    (candidate.role === "controller" || candidate.role === "follower") &&
    typeof candidate.hlsUrl === "string" &&
    typeof candidate.token === "string" &&
    typeof candidate.heartbeatIntervalMs === "number" &&
    typeof candidate.viewerCount === "number"
  );
}

export function loadStoredSession(storage: StorageLike | null | undefined): WatchSession | null {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(WATCH_SESSION_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isWatchSession(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function saveStoredSession(
  storage: StorageLike | null | undefined,
  session: WatchSession,
): void {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(WATCH_SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota / privacy mode failures
  }
}

export function clearStoredSession(storage: StorageLike | null | undefined): void {
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(WATCH_SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export interface TabSessionCoordinatorOptions {
  channel?: BroadcastChannelLike | null;
  tabId?: string;
  probeTimeoutMs?: number;
}

export interface TabSessionCoordinator {
  claimToken(token: string): Promise<{ claimed: boolean }>;
  setActiveToken(token: string | null): void;
  close(): void;
}

function generateTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createBrowserBroadcastChannel(): BroadcastChannelLike | null {
  if (typeof BroadcastChannel === "undefined") {
    return null;
  }
  try {
    return new BroadcastChannel(WATCH_SESSION_CHANNEL_NAME);
  } catch {
    return null;
  }
}

export function createTabSessionCoordinator(
  options: TabSessionCoordinatorOptions = {},
): TabSessionCoordinator {
  const channel = options.channel ?? null;
  const tabId = options.tabId ?? generateTabId();
  const probeTimeoutMs = options.probeTimeoutMs ?? 120;

  let activeToken: string | null = null;
  let closed = false;
  const pendingClaims = new Map<string, () => void>();

  const onMessage = (event: { data: unknown }) => {
    if (closed) {
      return;
    }
    const data = event.data as CoordinatorMessage | null | undefined;
    if (!data || typeof data !== "object" || data.senderTabId === tabId) {
      return;
    }

    if (data.type === "token_probe") {
      if (activeToken && data.token === activeToken) {
        channel?.postMessage({
          type: "token_in_use",
          token: activeToken,
          senderTabId: tabId,
          targetTabId: data.senderTabId,
        } satisfies CoordinatorMessage);
        return;
      }

      const pendingReject = pendingClaims.get(data.token);
      if (pendingReject) {
        if (tabId < data.senderTabId) {
          channel?.postMessage({
            type: "token_in_use",
            token: data.token,
            senderTabId: tabId,
            targetTabId: data.senderTabId,
          } satisfies CoordinatorMessage);
        } else {
          pendingReject();
        }
      }
      return;
    }

    if (data.type === "token_in_use" && data.targetTabId === tabId) {
      const rejectClaim = pendingClaims.get(data.token);
      if (rejectClaim) {
        rejectClaim();
      }
    }
  };

  if (channel) {
    channel.addEventListener("message", onMessage);
  }

  return {
    claimToken(token) {
      if (closed) {
        return Promise.resolve({ claimed: false });
      }
      if (!channel) {
        activeToken = token;
        return Promise.resolve({ claimed: true });
      }

      const existing = pendingClaims.get(token);
      if (existing) {
        existing();
      }

      return new Promise<{ claimed: boolean }>((resolve) => {
        let settled = false;

        const finish = (claimed: boolean) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (pendingClaims.get(token) === rejectClaim) {
            pendingClaims.delete(token);
          }
          const finalClaimed = claimed && !closed;
          if (finalClaimed) {
            activeToken = token;
          }
          resolve({ claimed: finalClaimed });
        };

        const rejectClaim = () => finish(false);

        const timer = setTimeout(() => {
          finish(true);
        }, probeTimeoutMs);

        pendingClaims.set(token, rejectClaim);

        channel.postMessage({
          type: "token_probe",
          token,
          senderTabId: tabId,
        } satisfies CoordinatorMessage);
      });
    },

    setActiveToken(token) {
      if (closed) {
        return;
      }
      activeToken = token;
    },

    close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const cancel of [...pendingClaims.values()]) {
        cancel();
      }
      pendingClaims.clear();
      activeToken = null;
      if (channel) {
        channel.removeEventListener("message", onMessage);
        channel.close();
      }
    },
  };
}
