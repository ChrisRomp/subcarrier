import { ApiRequestError, type ApiClient } from "../api/client.js";
import type { HeartbeatResponse, WatchSession } from "../api/types.js";
import type { QualityOption } from "../player/quality.js";
import {
  clearStoredSession,
  loadStoredSession,
  saveStoredSession,
  type StorageLike,
  type TabSessionCoordinator,
} from "./coordinator.js";

export interface WatchSessionState {
  readonly session: WatchSession | null;
  readonly isTuning: boolean;
  readonly errorMessage: string | null;
  readonly reloadNonce: number;
}

export interface WatchSessionControllerOptions {
  api: ApiClient;
  storage: StorageLike | null;
  coordinator: TabSessionCoordinator;
  onTunersChanged?: () => void;
}

export interface WatchSessionController {
  getState(): WatchSessionState;
  subscribe(listener: () => void): () => void;
  restore(): Promise<void>;
  selectChannel(channelId: string, quality?: QualityOption): Promise<void>;
  selectQuality(quality: QualityOption): Promise<void>;
  retryActiveChannel(): void;
  stop(): Promise<void>;
  setErrorMessage(message: string | null): void;
  destroy(): void;
}

const HEARTBEAT_RETRY_DELAY_MS = 2_000;
const HEARTBEAT_REQUEST_TIMEOUT_MS = 5_000;
const POST_RETUNE_HEARTBEAT_DELAY_MS = 500;

class HeartbeatTimeoutError extends Error {
  constructor() {
    super("Heartbeat request timed out.");
    this.name = "HeartbeatTimeoutError";
  }
}

export function createWatchSessionController(
  options: WatchSessionControllerOptions,
): WatchSessionController {
  const { api, storage, coordinator, onTunersChanged } = options;

  let state: WatchSessionState = {
    session: null,
    isTuning: false,
    errorMessage: null,
    reloadNonce: 0,
  };

  interface DeferredInvalidation {
    gen: number;
    leaseId: string;
    token: string;
    error: ApiRequestError;
  }

  let destroyed = false;
  let actionSeq = 0;
  let mutationGen = 0;
  let lastLeaseRenewalAt: number | null = null;
  let deferredInvalidation: DeferredInvalidation | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatAbort: AbortController | null = null;
  let restoreAbort: AbortController | null = null;

  const listeners = new Set<() => void>();

  function emit() {
    for (const listener of [...listeners]) {
      listener();
    }
  }

  function updateState(patch: Partial<WatchSessionState>) {
    state = { ...state, ...patch };
    emit();
  }

  function abortRestore() {
    if (restoreAbort) {
      restoreAbort.abort();
      restoreAbort = null;
    }
  }

  function consumeDeferredInvalidation(): DeferredInvalidation | null {
    const pending = deferredInvalidation;
    deferredInvalidation = null;
    return pending;
  }

  function invalidateSession(errorMessage: string, extraPatch?: Partial<WatchSessionState>) {
    mutationGen += 1;
    lastLeaseRenewalAt = null;
    deferredInvalidation = null;
    stopHeartbeat();
    coordinator.setActiveToken(null);
    clearStoredSession(storage);
    updateState({
      ...extraPatch,
      session: null,
      errorMessage,
    });
    onTunersChanged?.();
  }

  function stopHeartbeat() {
    if (heartbeatTimer !== null) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (heartbeatAbort) {
      heartbeatAbort.abort();
      heartbeatAbort = null;
    }
  }

  function scheduleHeartbeat(expectedGen: number, maxDelayMs?: number) {
    stopHeartbeat();
    const active = state.session;
    if (destroyed || !active || active.heartbeatIntervalMs <= 0 || expectedGen !== mutationGen) {
      return;
    }

    const targetDelayMs =
      maxDelayMs !== undefined
        ? Math.min(active.heartbeatIntervalMs, maxDelayMs)
        : active.heartbeatIntervalMs;
    const delayMs = Math.max(100, targetDelayMs);
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      void runHeartbeat(expectedGen);
    }, delayMs);
  }

  function requestHeartbeatWithDeadline(
    leaseId: string,
    token: string,
    abort: AbortController,
    timeoutMs: number,
  ): Promise<HeartbeatResponse> {
    return new Promise<HeartbeatResponse>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        abort.signal.removeEventListener("abort", onAbort);
      };

      const finishResolve = (value: HeartbeatResponse) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        finishReject(abort.signal.reason ?? new DOMException("Aborted", "AbortError"));
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        abort.abort();
        reject(new HeartbeatTimeoutError());
      }, timeoutMs);

      if (abort.signal.aborted) {
        onAbort();
        return;
      }

      abort.signal.addEventListener("abort", onAbort, { once: true });

      try {
        api
          .heartbeat(leaseId, token, { signal: abort.signal })
          .then(finishResolve, finishReject);
      } catch (err) {
        finishReject(err);
      }
    });
  }

  async function runHeartbeat(expectedGen: number) {
    const active = state.session;
    if (destroyed || !active || expectedGen !== mutationGen) {
      return;
    }

    const abort = new AbortController();
    heartbeatAbort = abort;
    const requestStartedAt = Date.now();

    try {
      const hb = await requestHeartbeatWithDeadline(
        active.leaseId,
        active.token,
        abort,
        HEARTBEAT_REQUEST_TIMEOUT_MS,
      );
      if (destroyed || abort.signal.aborted || expectedGen !== mutationGen || heartbeatAbort !== abort) {
        return;
      }

      const current = state.session;
      if (!current || current.leaseId !== active.leaseId || current.token !== active.token) {
        return;
      }

      const updated: WatchSession = {
        ...current,
        ...hb,
        token: current.token,
      };
      lastLeaseRenewalAt = requestStartedAt;
      saveStoredSession(storage, updated);
      updateState({ session: updated });
      scheduleHeartbeat(expectedGen, updated.heartbeatIntervalMs - (Date.now() - requestStartedAt));
    } catch (err) {
      const isTimeout = err instanceof HeartbeatTimeoutError;
      if (
        destroyed ||
        expectedGen !== mutationGen ||
        heartbeatAbort !== abort ||
        (!isTimeout && abort.signal.aborted)
      ) {
        return;
      }

      if (err instanceof ApiRequestError && (err.status === 401 || err.status === 404)) {
        if (state.isTuning) {
          deferredInvalidation = {
            gen: expectedGen,
            leaseId: active.leaseId,
            token: active.token,
            error: err,
          };
          stopHeartbeat();
          return;
        }
        invalidateSession(err.message);
        return;
      }

      // Transient network/server/timeout error: retry quickly before broker lease expiry
      scheduleHeartbeat(expectedGen, HEARTBEAT_RETRY_DELAY_MS);
    } finally {
      if (heartbeatAbort === abort) {
        heartbeatAbort = null;
      }
    }
  }

  return {
    getState() {
      return state;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async restore() {
      const startSeq = actionSeq;
      const stored = loadStoredSession(storage);
      if (destroyed || !stored) {
        return;
      }

      const { claimed } = await coordinator.claimToken(stored.token);
      if (destroyed || actionSeq !== startSeq) {
        return;
      }

      if (!claimed) {
        clearStoredSession(storage);
        return;
      }

      const abort = new AbortController();
      restoreAbort = abort;
      const requestStartedAt = Date.now();

      try {
        const hb = await requestHeartbeatWithDeadline(
          stored.leaseId,
          stored.token,
          abort,
          HEARTBEAT_REQUEST_TIMEOUT_MS,
        );
        if (destroyed || abort.signal.aborted || actionSeq !== startSeq || restoreAbort !== abort) {
          return;
        }

        mutationGen += 1;
        const nextGen = mutationGen;
        const restored: WatchSession = {
          ...hb,
          token: stored.token,
        };
        lastLeaseRenewalAt = requestStartedAt;
        deferredInvalidation = null;
        saveStoredSession(storage, restored);
        updateState({ session: restored });
        scheduleHeartbeat(nextGen, restored.heartbeatIntervalMs - (Date.now() - requestStartedAt));
      } catch (err) {
        const isTimeout = err instanceof HeartbeatTimeoutError;
        if (
          destroyed ||
          actionSeq !== startSeq ||
          restoreAbort !== abort ||
          (!isTimeout && abort.signal.aborted)
        ) {
          return;
        }

        coordinator.setActiveToken(null);
        clearStoredSession(storage);
        if (isTimeout) {
          updateState({
            errorMessage:
              "Unable to restore your previous viewing session. Please select a channel.",
          });
          void api.leave(stored.leaseId, stored.token).catch(() => {
            // Best-effort cleanup in case the timed-out restore heartbeat succeeded server-side
          });
        }
      } finally {
        if (restoreAbort === abort) {
          restoreAbort = null;
        }
      }
    },

    async selectChannel(channelId, quality) {
      if (destroyed) {
        return;
      }

      const currentSession = state.session;
      if (currentSession && currentSession.channelId === channelId) {
        if (state.errorMessage !== null) {
          updateState({
            errorMessage: null,
            reloadNonce: state.reloadNonce + 1,
          });
        }
        return;
      }

      const mySeq = ++actionSeq;
      mutationGen += 1;
      const switchGen = mutationGen;
      deferredInvalidation = null;
      stopHeartbeat();
      abortRestore();
      if (currentSession) {
        const remainingMs =
          lastLeaseRenewalAt !== null
            ? Math.max(0, lastLeaseRenewalAt + currentSession.heartbeatIntervalMs - Date.now())
            : 0;
        scheduleHeartbeat(switchGen, remainingMs);
      }

      updateState({
        errorMessage: null,
        isTuning: true,
      });

      try {
        const nextSession = await api.switchChannel(currentSession, channelId, quality);
        if (destroyed || actionSeq !== mySeq) {
          const isNewLease =
            !currentSession ||
            nextSession.leaseId !== currentSession.leaseId ||
            nextSession.token !== currentSession.token;
          if (isNewLease) {
            void api.leave(nextSession.leaseId, nextSession.token).catch(() => {
              // Best-effort cleanup of superseded session
            });
          }
          return;
        }

        mutationGen += 1;
        const nextGen = mutationGen;
        lastLeaseRenewalAt = Date.now();
        deferredInvalidation = null;
        coordinator.setActiveToken(nextSession.token);
        saveStoredSession(storage, nextSession);
        updateState({
          session: nextSession,
          isTuning: false,
          errorMessage: null,
        });
        onTunersChanged?.();
        scheduleHeartbeat(nextGen, currentSession ? POST_RETUNE_HEARTBEAT_DELAY_MS : undefined);

        if (
          currentSession &&
          currentSession.role === "follower" &&
          (nextSession.leaseId !== currentSession.leaseId ||
            nextSession.token !== currentSession.token)
        ) {
          void api.leave(currentSession.leaseId, currentSession.token).catch(() => {
            // Best-effort cleanup of old follower lease
          });
        }
      } catch (err) {
        if (destroyed || actionSeq !== mySeq) {
          return;
        }

        const pendingInvalidation = consumeDeferredInvalidation();

        const isStaleSessionError =
          currentSession !== null &&
          err instanceof ApiRequestError &&
          (err.status === 401 ||
            (err.status === 404 && err.code !== "channel_not_found") ||
            (currentSession.role === "controller" &&
              err.status === 502 &&
              err.code === "stream_error"));

        const hasDeferredInvalidation =
          pendingInvalidation !== null &&
          pendingInvalidation.gen === switchGen &&
          currentSession !== null &&
          pendingInvalidation.leaseId === currentSession.leaseId &&
          pendingInvalidation.token === currentSession.token;

        if (isStaleSessionError) {
          invalidateSession(err.message, { isTuning: false });
          return;
        }

        if (hasDeferredInvalidation) {
          invalidateSession(pendingInvalidation.error.message, { isTuning: false });
          return;
        }

        updateState({
          isTuning: false,
          errorMessage:
            err instanceof ApiRequestError
              ? err.message
              : "Unable to tune this channel. Please try again.",
        });
        if (state.session) {
          scheduleHeartbeat(mutationGen, POST_RETUNE_HEARTBEAT_DELAY_MS);
        }
      }
    },

    async selectQuality(quality) {
      if (destroyed) {
        return;
      }

      const currentSession = state.session;
      if (!currentSession || currentSession.role !== "controller") {
        return;
      }

      if (currentSession.quality === quality) {
        if (state.errorMessage !== null) {
          updateState({
            errorMessage: null,
            reloadNonce: state.reloadNonce + 1,
          });
        }
        return;
      }

      const mySeq = ++actionSeq;
      mutationGen += 1;
      const switchGen = mutationGen;
      deferredInvalidation = null;
      stopHeartbeat();
      abortRestore();
      const remainingMs =
        lastLeaseRenewalAt !== null
          ? Math.max(0, lastLeaseRenewalAt + currentSession.heartbeatIntervalMs - Date.now())
          : 0;
      scheduleHeartbeat(switchGen, remainingMs);

      updateState({
        errorMessage: null,
        isTuning: true,
      });

      try {
        const updated = await api.changeControllerQuality(
          currentSession.leaseId,
          currentSession.token,
          quality,
        );
        if (destroyed || actionSeq !== mySeq) {
          return;
        }

        const nextSession: WatchSession = {
          ...currentSession,
          ...updated,
          token: currentSession.token,
        };
        mutationGen += 1;
        const nextGen = mutationGen;
        lastLeaseRenewalAt = Date.now();
        deferredInvalidation = null;
        coordinator.setActiveToken(nextSession.token);
        saveStoredSession(storage, nextSession);
        updateState({
          session: nextSession,
          isTuning: false,
          errorMessage: null,
        });
        onTunersChanged?.();
        scheduleHeartbeat(nextGen, POST_RETUNE_HEARTBEAT_DELAY_MS);
      } catch (err) {
        if (destroyed || actionSeq !== mySeq) {
          return;
        }

        const pendingInvalidation = consumeDeferredInvalidation();

        const isStaleSessionError =
          err instanceof ApiRequestError &&
          (err.status === 401 ||
            err.status === 404 ||
            (err.status === 502 && err.code === "stream_error"));

        const hasDeferredInvalidation =
          pendingInvalidation !== null &&
          pendingInvalidation.gen === switchGen &&
          pendingInvalidation.leaseId === currentSession.leaseId &&
          pendingInvalidation.token === currentSession.token;

        if (isStaleSessionError) {
          invalidateSession(err.message, { isTuning: false });
          return;
        }

        if (hasDeferredInvalidation) {
          invalidateSession(pendingInvalidation.error.message, { isTuning: false });
          return;
        }

        updateState({
          isTuning: false,
          errorMessage:
            err instanceof ApiRequestError
              ? err.message
              : "Unable to change video quality. Please try again.",
        });
        if (state.session) {
          scheduleHeartbeat(mutationGen, POST_RETUNE_HEARTBEAT_DELAY_MS);
        }
      }
    },

    retryActiveChannel() {
      if (destroyed || !state.session) {
        return;
      }
      updateState({
        errorMessage: null,
        reloadNonce: state.reloadNonce + 1,
      });
    },

    async stop() {
      if (destroyed) {
        return;
      }

      actionSeq += 1;
      mutationGen += 1;
      lastLeaseRenewalAt = null;
      deferredInvalidation = null;
      stopHeartbeat();
      abortRestore();

      const previousSession = state.session;
      coordinator.setActiveToken(null);
      clearStoredSession(storage);
      updateState({
        session: null,
        isTuning: false,
        errorMessage: null,
      });

      if (previousSession) {
        try {
          await api.leave(previousSession.leaseId, previousSession.token);
        } catch {
          // Best-effort leave
        }
        onTunersChanged?.();
      }
    },

    setErrorMessage(message) {
      if (destroyed) {
        return;
      }
      updateState({ errorMessage: message });
    },

    destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      actionSeq += 1;
      mutationGen += 1;
      lastLeaseRenewalAt = null;
      deferredInvalidation = null;
      stopHeartbeat();
      abortRestore();
      coordinator.close();
      listeners.clear();
    },
  };
}
