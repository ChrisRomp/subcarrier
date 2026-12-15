import Hls from "hls.js";
import {
  findHlsLevelIndex,
  resolveNativeVariantUrl,
  type HlsLevelLike,
  type QualityOption,
} from "./quality.js";

export interface TimeRangesLike {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

export interface VideoElementLike {
  src: string;
  currentTime: number;
  readonly seeking?: boolean;
  readonly seekable?: TimeRangesLike;
  readonly error?: { code?: number; message?: string } | null;
  canPlayType(type: string): string;
  play(): Promise<void>;
  pause(): void;
  load(): void;
  removeAttribute(name: string): void;
  addEventListener?(type: string, listener: (...args: unknown[]) => void): void;
  removeEventListener?(type: string, listener: (...args: unknown[]) => void): void;
}

export interface HlsInstanceLike {
  readonly levels: readonly HlsLevelLike[];
  readonly liveSyncPosition?: number | null;
  currentLevel: number;
  loadLevel: number;
  nextLevel: number;
  attachMedia(media: VideoElementLike): void;
  loadSource(url: string): void;
  startLoad(startPosition?: number): void;
  stopLoad(): void;
  recoverMediaError(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  destroy(): void;
}

export interface PlayerAdapterCallbacks {
  onAutoplayBlocked: () => void;
  onError: (message: string) => void;
  onPlaying?: () => void;
}

export interface PlayerAdapter {
  attach(video: VideoElementLike, callbacks: PlayerAdapterCallbacks): void;
  load(masterUrl: string, quality: QualityOption): Promise<void>;
  setQuality(quality: QualityOption): void;
  jumpToLive(): Promise<void>;
  play(): Promise<void>;
  stop(): void;
  destroy(): void;
}

export type PlayerAdapterFactory = () => PlayerAdapter;

export interface HlsAdapterDeps {
  isHlsSupported: () => boolean;
  createHls: () => HlsInstanceLike;
  manifestParsedEvent: string;
  errorEvent: string;
  fragmentBufferedEvent?: string;
  bufferResetEvent?: string;
  playbackProgressEvent?: string;
  seekingEvent?: string;
  seekedEvent?: string;
  networkErrorType?: string;
  mediaErrorType?: string;
  maxNetworkRecoveryAttempts?: number;
  maxMediaRecoveryAttempts?: number;
}

const DEFAULT_MAX_NETWORK_RECOVERY_ATTEMPTS = 2;
const DEFAULT_MAX_MEDIA_RECOVERY_ATTEMPTS = 2;
const DEFAULT_RATE_LIMIT_RETRY_DELAY_MS = 5_000;
const MAX_RATE_LIMIT_RETRY_DELAY_MS = 120_000;
const LIVE_EDGE_UNAVAILABLE_MESSAGE = "The live edge is not available yet. Try again in a moment.";

type HlsErrorDetail = {
  fatal?: boolean;
  type?: string;
  details?: string;
  response?: { code?: number };
  networkDetails?: {
    status?: number;
    headers?: { get(name: string): string | null };
    getResponseHeader?(name: string): string | null;
  } | null;
};

function getRetryAfterHeader(detail: HlsErrorDetail): string | null {
  const networkDetails = detail.networkDetails;
  if (!networkDetails) {
    return null;
  }
  try {
    const fromXhr = networkDetails.getResponseHeader?.("Retry-After");
    if (fromXhr) {
      return fromXhr;
    }
    return networkDetails.headers?.get("Retry-After") ?? null;
  } catch {
    return null;
  }
}

function getRateLimitRetryDelayMs(detail: HlsErrorDetail, nowMs = Date.now()): number {
  const value = getRetryAfterHeader(detail)?.trim();
  if (!value) {
    return DEFAULT_RATE_LIMIT_RETRY_DELAY_MS;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1_000), MAX_RATE_LIMIT_RETRY_DELAY_MS);
  }

  const retryAtMs = Date.parse(value);
  if (Number.isFinite(retryAtMs)) {
    return Math.min(Math.max(0, retryAtMs - nowMs), MAX_RATE_LIMIT_RETRY_DELAY_MS);
  }

  return DEFAULT_RATE_LIMIT_RETRY_DELAY_MS;
}

function isRateLimitError(detail: HlsErrorDetail): boolean {
  return detail.response?.code === 429 || detail.networkDetails?.status === 429;
}

function getErrorName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    return String((err as { name?: unknown }).name ?? "");
  }
  return "";
}

export function createHlsPlayerAdapter(deps: HlsAdapterDeps): PlayerAdapter {
  const playbackProgressEvent = deps.playbackProgressEvent ?? "timeupdate";
  const seekingEvent = deps.seekingEvent ?? "seeking";
  const seekedEvent = deps.seekedEvent ?? "seeked";
  const networkErrorType = deps.networkErrorType ?? "networkError";
  const mediaErrorType = deps.mediaErrorType ?? "mediaError";
  const maxNetworkRecoveryAttempts =
    deps.maxNetworkRecoveryAttempts ?? DEFAULT_MAX_NETWORK_RECOVERY_ATTEMPTS;
  const maxMediaRecoveryAttempts =
    deps.maxMediaRecoveryAttempts ?? DEFAULT_MAX_MEDIA_RECOVERY_ATTEMPTS;

  let videoEl: VideoElementLike | null = null;
  let callbacks: PlayerAdapterCallbacks | null = null;
  let hls: HlsInstanceLike | null = null;
  let currentMasterUrl: string | null = null;
  let currentQuality: QualityOption = "720p";
  let mode: "hlsjs" | "native" | null = null;
  let loadGen = 0;
  let nativeErrorListener: ((...args: unknown[]) => void) | null = null;
  let playbackProgressListener: ((...args: unknown[]) => void) | null = null;
  let seekingListener: ((...args: unknown[]) => void) | null = null;
  let seekedListener: ((...args: unknown[]) => void) | null = null;
  let rateLimitRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let rateLimitRetryDeadlineMs: number | null = null;

  function clearRateLimitRetryTimer() {
    if (rateLimitRetryTimer !== null) {
      clearTimeout(rateLimitRetryTimer);
      rateLimitRetryTimer = null;
    }
    rateLimitRetryDeadlineMs = null;
  }

  function applyHlsLevel(instance: HlsInstanceLike, quality: QualityOption) {
    const index = findHlsLevelIndex(instance.levels, quality);
    if (index !== -1) {
      instance.currentLevel = index;
      instance.loadLevel = index;
      instance.nextLevel = index;
    }
  }

  async function tryPlay(expectedGen: number): Promise<void> {
    if (!videoEl || expectedGen !== loadGen) {
      return;
    }
    try {
      await videoEl.play();
      if (expectedGen !== loadGen) {
        return;
      }
      callbacks?.onPlaying?.();
    } catch (err) {
      if (expectedGen !== loadGen) {
        return;
      }
      const errName = getErrorName(err);
      if (errName === "AbortError") {
        return;
      }
      if (errName === "NotAllowedError") {
        callbacks?.onAutoplayBlocked();
        return;
      }
      callbacks?.onError("Playback error. Try selecting the channel again.");
    }
  }

  function detachNativeErrorListener() {
    if (videoEl && nativeErrorListener) {
      videoEl.removeEventListener?.("error", nativeErrorListener);
    }
    nativeErrorListener = null;
  }

  function attachNativeErrorListener(gen: number) {
    detachNativeErrorListener();
    if (!videoEl) {
      return;
    }
    const onNativeError = () => {
      if (gen !== loadGen || mode !== "native") {
        return;
      }
      const detail = videoEl?.error?.message?.trim();
      callbacks?.onError(
        detail
          ? `Playback error (${detail}). Try selecting the channel again.`
          : "Playback error. Try selecting the channel again.",
      );
    };
    nativeErrorListener = onNativeError;
    videoEl.addEventListener?.("error", onNativeError);
  }

  function detachPlaybackProgressListener() {
    if (videoEl && playbackProgressListener) {
      videoEl.removeEventListener?.(playbackProgressEvent, playbackProgressListener);
    }
    if (videoEl && seekingListener) {
      videoEl.removeEventListener?.(seekingEvent, seekingListener);
    }
    if (videoEl && seekedListener) {
      videoEl.removeEventListener?.(seekedEvent, seekedListener);
    }
    playbackProgressListener = null;
    seekingListener = null;
    seekedListener = null;
  }

  function teardownHls() {
    detachPlaybackProgressListener();
    clearRateLimitRetryTimer();
    if (hls) {
      hls.destroy();
      hls = null;
    }
  }

  return {
    attach(video, cbs) {
      detachPlaybackProgressListener();
      detachNativeErrorListener();
      videoEl = video;
      callbacks = cbs;
    },

    async load(masterUrl, quality) {
      if (!videoEl) {
        return;
      }
      const gen = ++loadGen;
      currentMasterUrl = masterUrl;
      currentQuality = quality;
      teardownHls();
      detachNativeErrorListener();

      if (deps.isHlsSupported()) {
        mode = "hlsjs";
        const instance = deps.createHls();
        hls = instance;
        let networkRecoveryAttempts = 0;
        let mediaRecoveryAttempts = 0;
        let lastObservedPlaybackTime = Number.isFinite(videoEl.currentTime)
          ? videoEl.currentTime
          : 0;
        let isSeeking = Boolean(videoEl.seeking);
        let awaitingRebaseTimeupdate = false;

        const resumeNetworkLoad = () => {
          if (instance.levels.length === 0) {
            instance.loadSource(masterUrl);
          } else {
            instance.startLoad();
          }
        };

        const reportPlaybackError = (detail: HlsErrorDetail) => {
          teardownHls();
          callbacks?.onError(
            detail.details
              ? `Playback error (${detail.details}). Try selecting the channel again.`
              : "Playback error. Try selecting the channel again.",
          );
        };

        const scheduleRateLimitRecovery = (detail: HlsErrorDetail) => {
          instance.stopLoad();
          const hasPendingTimer = rateLimitRetryTimer !== null;
          if (!hasPendingTimer || detail.fatal === true) {
            if (networkRecoveryAttempts >= maxNetworkRecoveryAttempts) {
              reportPlaybackError(detail);
              return;
            }
            networkRecoveryAttempts += 1;
          }

          const requestedDeadlineMs = Date.now() + getRateLimitRetryDelayMs(detail);
          if (
            hasPendingTimer &&
            !getRetryAfterHeader(detail)
          ) {
            return;
          }
          if (
            hasPendingTimer &&
            rateLimitRetryDeadlineMs !== null &&
            requestedDeadlineMs <= rateLimitRetryDeadlineMs
          ) {
            return;
          }
          if (rateLimitRetryTimer !== null) {
            clearTimeout(rateLimitRetryTimer);
          }
          rateLimitRetryDeadlineMs = requestedDeadlineMs;
          rateLimitRetryTimer = setTimeout(() => {
            rateLimitRetryTimer = null;
            rateLimitRetryDeadlineMs = null;
            if (gen !== loadGen || hls !== instance) {
              return;
            }
            resumeNetworkLoad();
          }, Math.max(0, requestedDeadlineMs - Date.now()));
        };

        const rebasePlaybackObservation = () => {
          const currentTime = videoEl?.currentTime;
          if (typeof currentTime === "number" && Number.isFinite(currentTime)) {
            lastObservedPlaybackTime = currentTime;
          }
          awaitingRebaseTimeupdate = true;
        };

        const onSeeking = () => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          isSeeking = true;
          rebasePlaybackObservation();
        };

        const onSeeked = () => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          isSeeking = false;
          rebasePlaybackObservation();
        };

        const onPlaybackProgress = () => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          const currentTime = videoEl?.currentTime;
          if (typeof currentTime !== "number" || !Number.isFinite(currentTime)) {
            return;
          }
          if (videoEl?.seeking ?? isSeeking) {
            lastObservedPlaybackTime = currentTime;
            awaitingRebaseTimeupdate = true;
            return;
          }
          if (awaitingRebaseTimeupdate) {
            if (currentTime > lastObservedPlaybackTime) {
              lastObservedPlaybackTime = currentTime;
              awaitingRebaseTimeupdate = false;
            } else if (currentTime < lastObservedPlaybackTime) {
              lastObservedPlaybackTime = currentTime;
            }
            return;
          }
          if (currentTime > lastObservedPlaybackTime) {
            lastObservedPlaybackTime = currentTime;
            mediaRecoveryAttempts = 0;
          } else if (currentTime < lastObservedPlaybackTime) {
            lastObservedPlaybackTime = currentTime;
          }
        };
        playbackProgressListener = onPlaybackProgress;
        seekingListener = onSeeking;
        seekedListener = onSeeked;
        videoEl.addEventListener?.(playbackProgressEvent, onPlaybackProgress);
        videoEl.addEventListener?.(seekingEvent, onSeeking);
        videoEl.addEventListener?.(seekedEvent, onSeeked);

        instance.on(deps.manifestParsedEvent, () => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          networkRecoveryAttempts = 0;
          applyHlsLevel(instance, currentQuality);
          void tryPlay(gen);
        });

        if (deps.fragmentBufferedEvent) {
          instance.on(deps.fragmentBufferedEvent, () => {
            if (gen !== loadGen || hls !== instance) {
              return;
            }
            networkRecoveryAttempts = 0;
          });
        }

        if (deps.bufferResetEvent) {
          instance.on(deps.bufferResetEvent, () => {
            if (gen !== loadGen || hls !== instance) {
              return;
            }
            rebasePlaybackObservation();
          });
        }

        instance.on(deps.errorEvent, (_event: unknown, data: unknown) => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          const detail = data as HlsErrorDetail | undefined;
          if (detail && isRateLimitError(detail)) {
            scheduleRateLimitRecovery(detail);
            return;
          }
          if (!detail?.fatal) {
            return;
          }
          if (detail.type === networkErrorType) {
            if (rateLimitRetryTimer !== null) {
              return;
            }
            if (networkRecoveryAttempts < maxNetworkRecoveryAttempts) {
              networkRecoveryAttempts += 1;
              resumeNetworkLoad();
              return;
            }
          }
          if (
            detail.type === mediaErrorType &&
            mediaRecoveryAttempts < maxMediaRecoveryAttempts
          ) {
            mediaRecoveryAttempts += 1;
            instance.recoverMediaError();
            return;
          }
          reportPlaybackError(detail);
        });

        instance.attachMedia(videoEl);
        instance.loadSource(masterUrl);
        return;
      }

      if (videoEl.canPlayType("application/vnd.apple.mpegurl")) {
        mode = "native";
        attachNativeErrorListener(gen);
        videoEl.src = resolveNativeVariantUrl(masterUrl, quality);
        await tryPlay(gen);
        return;
      }

      callbacks?.onError("This browser does not support HLS video playback.");
    },

    setQuality(quality) {
      if (quality === currentQuality) {
        return;
      }
      currentQuality = quality;
      if (mode === "hlsjs" && hls) {
        applyHlsLevel(hls, quality);
      } else if (mode === "native" && videoEl && currentMasterUrl) {
        const nextUrl = resolveNativeVariantUrl(currentMasterUrl, quality);
        if (videoEl.src === nextUrl) {
          return;
        }
        const gen = ++loadGen;
        attachNativeErrorListener(gen);
        videoEl.src = nextUrl;
        void tryPlay(gen);
      }
    },

    async jumpToLive() {
      if (mode === "hlsjs" && rateLimitRetryTimer !== null) {
        return;
      }
      const gen = loadGen;
      let target: number | null | undefined = null;

      try {
        if (mode === "hlsjs" && hls) {
          target = hls.liveSyncPosition;
        } else if (mode === "native" && videoEl) {
          target =
            videoEl.seekable && videoEl.seekable.length > 0
              ? videoEl.seekable.end(videoEl.seekable.length - 1)
              : null;
        }

        if (!videoEl || typeof target !== "number" || !Number.isFinite(target) || target < 0) {
          callbacks?.onError(LIVE_EDGE_UNAVAILABLE_MESSAGE);
          return;
        }

        if (mode === "hlsjs" && hls) {
          hls.startLoad(target);
        }
        videoEl.currentTime = target;
      } catch {
        callbacks?.onError(LIVE_EDGE_UNAVAILABLE_MESSAGE);
        return;
      }

      await tryPlay(gen);
    },

    async play() {
      await tryPlay(loadGen);
    },

    stop() {
      loadGen += 1;
      teardownHls();
      detachNativeErrorListener();
      currentMasterUrl = null;
      mode = null;
      if (videoEl) {
        videoEl.pause();
        videoEl.removeAttribute("src");
        videoEl.load();
      }
    },

    destroy() {
      this.stop();
      videoEl = null;
      callbacks = null;
    },
  };
}

declare global {
  interface Window {
    __SUBCARRIER_PLAYER_FACTORY__?: PlayerAdapterFactory;
  }
}

export function createDefaultPlayerAdapter(): PlayerAdapter {
  if (typeof window !== "undefined" && typeof window.__SUBCARRIER_PLAYER_FACTORY__ === "function") {
    return window.__SUBCARRIER_PLAYER_FACTORY__();
  }

  return createHlsPlayerAdapter({
    isHlsSupported: () => Hls.isSupported(),
    createHls: () =>
      new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        autoStartLoad: true,
      }) as unknown as HlsInstanceLike,
    manifestParsedEvent: Hls.Events.MANIFEST_PARSED,
    errorEvent: Hls.Events.ERROR,
    fragmentBufferedEvent: Hls.Events.FRAG_BUFFERED,
    bufferResetEvent: Hls.Events.BUFFER_RESET,
    networkErrorType: Hls.ErrorTypes.NETWORK_ERROR,
    mediaErrorType: Hls.ErrorTypes.MEDIA_ERROR,
  });
}
