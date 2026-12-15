import Hls from "hls.js";
import {
  findHlsLevelIndex,
  resolveNativeVariantUrl,
  type HlsLevelLike,
  type QualityOption,
} from "./quality.js";

export interface VideoElementLike {
  src: string;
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
  currentLevel: number;
  loadLevel: number;
  nextLevel: number;
  attachMedia(media: VideoElementLike): void;
  loadSource(url: string): void;
  startLoad(): void;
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
  networkErrorType?: string;
  mediaErrorType?: string;
  maxNetworkRecoveryAttempts?: number;
  maxMediaRecoveryAttempts?: number;
}

const DEFAULT_MAX_NETWORK_RECOVERY_ATTEMPTS = 2;
const DEFAULT_MAX_MEDIA_RECOVERY_ATTEMPTS = 2;

function getErrorName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err) {
    return String((err as { name?: unknown }).name ?? "");
  }
  return "";
}

export function createHlsPlayerAdapter(deps: HlsAdapterDeps): PlayerAdapter {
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

  function teardownHls() {
    if (hls) {
      hls.destroy();
      hls = null;
    }
  }

  return {
    attach(video, cbs) {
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

        instance.on(deps.manifestParsedEvent, () => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          applyHlsLevel(instance, currentQuality);
          void tryPlay(gen);
        });

        instance.on(deps.errorEvent, (_event: unknown, data: unknown) => {
          if (gen !== loadGen || hls !== instance) {
            return;
          }
          const detail = data as
            | { fatal?: boolean; type?: string; details?: string }
            | undefined;
          if (!detail?.fatal) {
            return;
          }
          if (
            detail.type === networkErrorType &&
            networkRecoveryAttempts < maxNetworkRecoveryAttempts
          ) {
            networkRecoveryAttempts += 1;
            instance.startLoad();
            return;
          }
          if (
            detail.type === mediaErrorType &&
            mediaRecoveryAttempts < maxMediaRecoveryAttempts
          ) {
            mediaRecoveryAttempts += 1;
            instance.recoverMediaError();
            return;
          }
          teardownHls();
          callbacks?.onError(
            detail.details
              ? `Playback error (${detail.details}). Try selecting the channel again.`
              : "Playback error. Try selecting the channel again.",
          );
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
    networkErrorType: Hls.ErrorTypes.NETWORK_ERROR,
    mediaErrorType: Hls.ErrorTypes.MEDIA_ERROR,
  });
}
