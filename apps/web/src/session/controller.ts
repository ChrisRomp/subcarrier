import { ApiRequestError, type ApiClient } from "../api/client.js";
import type { WatchSession } from "../api/types.js";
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
  selectChannel(channelId: string): Promise<void>;
  retryActiveChannel(): void;
  stop(): Promise<void>;
  setErrorMessage(message: string | null): void;
  destroy(): void;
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

  let destroyed = false;
  let actionSeq = 0;
  let mutationGen = 0;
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

  function scheduleHeartbeat(expectedGen: number) {
    stopHeartbeat();
    const active = state.session;
    if (destroyed || !active || active.heartbeatIntervalMs <= 0 || expectedGen !== mutationGen) {
      return;
    }

    const delayMs = Math.max(100, active.heartbeatIntervalMs);
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = null;
      void runHeartbeat(expectedGen);
    }, delayMs);
  }

  async function runHeartbeat(expectedGen: number) {
    const active = state.session;
    if (destroyed || !active || expectedGen !== mutationGen) {
      return;
    }

    const abort = new AbortController();
    heartbeatAbort = abort;

    try {
      const hb = await api.heartbeat(active.leaseId, active.token, {
        signal: abort.signal,
      });
      if (destroyed || abort.signal.aborted || expectedGen !== mutationGen) {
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
      saveStoredSession(storage, updated);
      updateState({ session: updated });
      scheduleHeartbeat(expectedGen);
    } catch (err) {
      if (destroyed || abort.signal.aborted || expectedGen !== mutationGen) {
        return;
      }

      if (err instanceof ApiRequestError && (err.status === 401 || err.status === 404)) {
        mutationGen += 1;
        stopHeartbeat();
        coordinator.setActiveToken(null);
        clearStoredSession(storage);
        updateState({
          session: null,
          errorMessage: err.message,
        });
        onTunersChanged?.();
        return;
      }

      // Transient network/server error: keep trying on the next interval
      scheduleHeartbeat(expectedGen);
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

      try {
        const hb = await api.heartbeat(stored.leaseId, stored.token, {
          signal: abort.signal,
        });
        if (destroyed || abort.signal.aborted || actionSeq !== startSeq) {
          return;
        }

        mutationGen += 1;
        const nextGen = mutationGen;
        const restored: WatchSession = {
          ...hb,
          token: stored.token,
        };
        saveStoredSession(storage, restored);
        updateState({ session: restored });
        scheduleHeartbeat(nextGen);
      } catch {
        if (!destroyed && !abort.signal.aborted && actionSeq === startSeq) {
          coordinator.setActiveToken(null);
          clearStoredSession(storage);
        }
      } finally {
        if (restoreAbort === abort) {
          restoreAbort = null;
        }
      }
    },

    async selectChannel(channelId) {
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
      stopHeartbeat();
      abortRestore();

      updateState({
        errorMessage: null,
        isTuning: true,
      });

      try {
        const nextSession = await api.switchChannel(currentSession, channelId);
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
        coordinator.setActiveToken(nextSession.token);
        saveStoredSession(storage, nextSession);
        updateState({
          session: nextSession,
          isTuning: false,
          errorMessage: null,
        });
        onTunersChanged?.();
        scheduleHeartbeat(nextGen);
      } catch (err) {
        if (destroyed || actionSeq !== mySeq) {
          return;
        }

        const isStaleSessionError =
          currentSession !== null &&
          err instanceof ApiRequestError &&
          (err.status === 401 ||
            err.status === 404 ||
            (currentSession.role === "controller" &&
              err.status === 502 &&
              err.code === "stream_error"));

        if (isStaleSessionError) {
          mutationGen += 1;
          stopHeartbeat();
          coordinator.setActiveToken(null);
          clearStoredSession(storage);
          updateState({
            session: null,
            isTuning: false,
            errorMessage: err.message,
          });
          onTunersChanged?.();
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
          scheduleHeartbeat(mutationGen);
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
      stopHeartbeat();
      abortRestore();
      coordinator.close();
      listeners.clear();
    },
  };
}
