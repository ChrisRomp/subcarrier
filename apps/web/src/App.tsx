import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiRequestError, createApiClient } from "./api/client.js";
import type {
  ChannelItem,
  ChannelsResponse,
  DeviceInfo,
  TunerItem,
  TunerSummary,
} from "./api/types.js";
import { filterChannels } from "./channels.js";
import { ChannelList } from "./components/ChannelList.js";
import { TunerStatusBar } from "./components/TunerStatusBar.js";
import { VideoPlayer } from "./components/VideoPlayer.js";
import { DEFAULT_QUALITY, isQualityOption, type QualityOption } from "./player/quality.js";
import {
  createWatchSessionController,
  type WatchSessionController,
  type WatchSessionState,
} from "./session/controller.js";
import {
  createBrowserBroadcastChannel,
  createTabSessionCoordinator,
  type StorageLike,
} from "./session/coordinator.js";

const TUNER_POLL_INTERVAL_MS = 10_000;
const CHANNEL_POLL_INTERVAL_MS = 60_000;

const INITIAL_SESSION_STATE: WatchSessionState = {
  session: null,
  isTuning: false,
  errorMessage: null,
  reloadNonce: 0,
};

function getSessionStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export default function App() {
  const api = useMemo(() => createApiClient(), []);

  const [device, setDevice] = useState<DeviceInfo | null>(null);
  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [guideStatus, setGuideStatus] = useState<ChannelsResponse["guideStatus"]>("ok");
  const [guideError, setGuideError] = useState<string | null>(null);
  const [tuners, setTuners] = useState<TunerItem[]>([]);
  const [tunerSummary, setTunerSummary] = useState<TunerSummary | null>(null);
  const [tunerError, setTunerError] = useState<string | null>(null);

  const [sessionState, setSessionState] = useState<WatchSessionState>(INITIAL_SESSION_STATE);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [preferredQuality, setPreferredQuality] = useState<QualityOption>(DEFAULT_QUALITY);
  const [searchQuery, setSearchQuery] = useState("");
  const [favoritesOnly, setFavoritesOnly] = useState(true);

  const hasAppliedDefaultFilterRef = useRef(false);
  const controllerRef = useRef<WatchSessionController | null>(null);

  const refreshTuners = useCallback(async () => {
    try {
      const data = await api.getTuners();
      setTuners(data.tuners);
      setTunerSummary(data.summary);
      setTunerError(null);
    } catch (err) {
      setTunerError(
        err instanceof ApiRequestError
          ? err.message
          : "Unable to query tuner status.",
      );
    }
  }, [api]);

  // Initial catalog + tuner load, 10s tuner polling, and 60s background catalog/guide refresh
  useEffect(() => {
    let active = true;

    async function loadCatalog(isInitial: boolean) {
      if (isInitial) {
        setChannelsLoading(true);
      }
      try {
        const data = await api.getChannels();
        if (!active) {
          return;
        }
        setDevice(data.device);
        setChannels(data.channels);
        if (!hasAppliedDefaultFilterRef.current) {
          hasAppliedDefaultFilterRef.current = true;
          if (data.defaultChannelFilter === "all") {
            setFavoritesOnly(false);
          }
        }
        setGuideStatus(data.guideStatus);
        setGuideError(data.guideError);
        setCatalogError(null);
      } catch (err) {
        if (!active) {
          return;
        }
        if (isInitial) {
          setCatalogError(
            err instanceof ApiRequestError
              ? err.message
              : "Unable to load channel list.",
          );
        }
      } finally {
        if (active && isInitial) {
          setChannelsLoading(false);
        }
      }
    }

    void loadCatalog(true);
    void refreshTuners();

    const tunerPollTimer = window.setInterval(() => {
      void refreshTuners();
    }, TUNER_POLL_INTERVAL_MS);

    const channelPollTimer = window.setInterval(() => {
      void loadCatalog(false);
    }, CHANNEL_POLL_INTERVAL_MS);

    return () => {
      active = false;
      window.clearInterval(tunerPollTimer);
      window.clearInterval(channelPollTimer);
    };
  }, [api, refreshTuners]);

  // Watch session controller: restoration, BroadcastChannel coordination,
  // recursive non-overlapping heartbeats, and monotonic race protection.
  // Intentionally does NOT call /leave on pagehide/beforeunload so reload restores cleanly.
  useEffect(() => {
    const controller = createWatchSessionController({
      api,
      storage: getSessionStorage(),
      coordinator: createTabSessionCoordinator({
        channel: createBrowserBroadcastChannel(),
      }),
      onTunersChanged: () => {
        void refreshTuners();
      },
    });
    controllerRef.current = controller;

    const unsubscribe = controller.subscribe(() => {
      setSessionState(controller.getState());
    });
    setSessionState(controller.getState());
    void controller.restore();

    return () => {
      unsubscribe();
      controller.destroy();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [api, refreshTuners]);

  const { session, isTuning, reloadNonce } = sessionState;
  const errorMessage = sessionState.errorMessage ?? catalogError;
  const effectiveQuality: QualityOption =
    session && isQualityOption(session.quality) ? session.quality : preferredQuality;

  const handleFavoritesOnlyChange = useCallback((next: boolean) => {
    hasAppliedDefaultFilterRef.current = true;
    setFavoritesOnly(next);
  }, []);

  const handleSelectChannel = useCallback(
    (channel: ChannelItem) => {
      setCatalogError(null);
      const requestedQuality = session?.role === "controller" ? undefined : preferredQuality;
      void controllerRef.current?.selectChannel(channel.channelId, requestedQuality);
    },
    [preferredQuality, session?.role],
  );

  const handleQualityChange = useCallback(
    (nextQuality: QualityOption) => {
      if (!session) {
        setPreferredQuality(nextQuality);
        return;
      }
      if (session.role !== "controller") {
        return;
      }
      setPreferredQuality(nextQuality);
      void controllerRef.current?.selectQuality(nextQuality);
    },
    [session],
  );

  const handleStop = useCallback(() => {
    void controllerRef.current?.stop();
  }, []);

  const handleRetry = useCallback(() => {
    setCatalogError(null);
    controllerRef.current?.retryActiveChannel();
  }, []);

  const handlePlaybackError = useCallback((message: string) => {
    controllerRef.current?.setErrorMessage(message);
  }, []);

  const handleDismissError = useCallback(() => {
    setCatalogError(null);
    controllerRef.current?.setErrorMessage(null);
  }, []);

  const visibleChannels = useMemo(
    () => filterChannels(channels, { query: searchQuery, favoritesOnly }),
    [channels, searchQuery, favoritesOnly],
  );

  const favoriteCount = useMemo(
    () => channels.filter((c) => c.favorite).length,
    [channels],
  );

  const activeChannel = useMemo(() => {
    if (!session) {
      return null;
    }
    return channels.find((c) => c.channelId === session.channelId) ?? null;
  }, [channels, session]);

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-group">
          <img className="brand-icon" src="/subcarrier.svg" alt="" aria-hidden="true" />
          <div className="brand-copy">
            <h1 className="brand-title">Subcarrier</h1>
            <span className="brand-subtitle">Live TV</span>
          </div>
        </div>
        <TunerStatusBar
          device={device}
          summary={tunerSummary}
          tunerError={tunerError}
        />
      </header>

      {errorMessage && (
        <div className="error-banner" role="alert">
          <span>{errorMessage}</span>
          <div className="error-actions">
            {session && (
              <button
                type="button"
                className="error-retry"
                onClick={handleRetry}
              >
                Retry
              </button>
            )}
            <button
              type="button"
              className="error-dismiss"
              aria-label="Dismiss error"
              onClick={handleDismissError}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <main className="app-main">
        <VideoPlayer
          session={session}
          channel={activeChannel}
          quality={effectiveQuality}
          isTuning={isTuning}
          reloadNonce={reloadNonce}
          onQualityChange={handleQualityChange}
          onStop={handleStop}
          onPlaybackError={handlePlaybackError}
        />

        <ChannelList
          channels={visibleChannels}
          totalCount={channels.length}
          favoriteCount={favoriteCount}
          tuners={tuners}
          activeChannelId={session?.channelId ?? null}
          searchQuery={searchQuery}
          favoritesOnly={favoritesOnly}
          isLoading={channelsLoading}
          isTuning={isTuning}
          guideStatus={guideStatus}
          guideError={guideError}
          onSearchChange={setSearchQuery}
          onFavoritesOnlyChange={handleFavoritesOnlyChange}
          onSelectChannel={handleSelectChannel}
        />
      </main>
    </div>
  );
}
