import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_QUALITY,
  QUALITY_OPTIONS,
  findHlsLevelIndex,
  resolveNativeVariantUrl,
} from "../src/player/quality.js";
import {
  createHlsPlayerAdapter,
  type HlsInstanceLike,
  type VideoElementLike,
} from "../src/player/adapter.js";

describe("player quality helpers", () => {
  it("defaults to 720p and exposes only manual 720p, 540p, 360p options without Auto", () => {
    expect(DEFAULT_QUALITY).toBe("720p");
    expect(QUALITY_OPTIONS).toEqual(["720p", "540p", "360p"]);
  });

  it("resolves native Safari variant playlist URL relative to master.m3u8", () => {
    expect(resolveNativeVariantUrl("/hls/lease-1/gen-abc/master.m3u8", "720p")).toBe(
      "/hls/lease-1/gen-abc/720p/index.m3u8",
    );
    expect(resolveNativeVariantUrl("/hls/lease-1/gen-abc/master.m3u8", "540p")).toBe(
      "/hls/lease-1/gen-abc/540p/index.m3u8",
    );
    expect(resolveNativeVariantUrl("/hls/lease-1/gen-abc/master.m3u8", "360p")).toBe(
      "/hls/lease-1/gen-abc/360p/index.m3u8",
    );
  });

  it("preserves origin when resolving an absolute master URL", () => {
    expect(
      resolveNativeVariantUrl("https://tv.local/hls/lease-1/gen-abc/master.m3u8", "720p"),
    ).toBe("https://tv.local/hls/lease-1/gen-abc/720p/index.m3u8");
  });

  it("finds the matching hls.js level index by height or variant path", () => {
    const levels = [
      { height: 720, url: ["/hls/l1/gen-1/720p/index.m3u8"] },
      { height: 540, url: ["/hls/l1/gen-1/540p/index.m3u8"] },
      { height: 360, url: ["/hls/l1/gen-1/360p/index.m3u8"] },
    ];

    expect(findHlsLevelIndex(levels, "720p")).toBe(0);
    expect(findHlsLevelIndex(levels, "540p")).toBe(1);
    expect(findHlsLevelIndex(levels, "360p")).toBe(2);
  });

  it("falls back to matching level URL when height metadata is absent", () => {
    const levels = [
      { height: 0, url: ["/hls/l1/gen-1/360p/index.m3u8"] },
      { height: 0, url: ["/hls/l1/gen-1/720p/index.m3u8"] },
    ];

    expect(findHlsLevelIndex(levels, "720p")).toBe(1);
    expect(findHlsLevelIndex(levels, "360p")).toBe(0);
    expect(findHlsLevelIndex(levels, "540p")).toBe(-1);
  });
});

describe("createHlsPlayerAdapter", () => {
  function createFakeVideo(playResult: () => Promise<void> = () => Promise.resolve()) {
    let srcValue = "";
    let srcSetCount = 0;
    let seekableRanges: Array<readonly [number, number]> = [];
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const video: VideoElementLike & {
      seeking?: boolean;
      getSrcSetCount(): number;
      emit(event: string, payload?: unknown): void;
      getListenerCount(event: string): number;
      setSeekableRanges(ranges: Array<readonly [number, number]>): void;
    } = {
      get src() {
        return srcValue;
      },
      set src(next: string) {
        srcValue = next;
        srcSetCount += 1;
      },
      currentTime: 0,
      seeking: false,
      seekable: {
        get length() {
          return seekableRanges.length;
        },
        start(index: number) {
          const range = seekableRanges[index];
          if (!range) {
            throw new RangeError(`Invalid seekable range index: ${index}`);
          }
          return range[0];
        },
        end(index: number) {
          const range = seekableRanges[index];
          if (!range) {
            throw new RangeError(`Invalid seekable range index: ${index}`);
          }
          return range[1];
        },
      },
      canPlayType: (type: string) =>
        type === "application/vnd.apple.mpegurl" ? "maybe" : "",
      play: vi.fn(playResult),
      pause: vi.fn(),
      load: vi.fn(),
      removeAttribute: vi.fn((name: string) => {
        if (name === "src") {
          srcValue = "";
        }
      }),
      addEventListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(listener);
      }),
      removeEventListener: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(listener);
      }),
      getSrcSetCount: () => srcSetCount,
      emit: (event: string, payload?: unknown) => {
        for (const fn of [...(listeners.get(event) ?? [])]) {
          fn(payload);
        }
      },
      getListenerCount: (event: string) => listeners.get(event)?.size ?? 0,
      setSeekableRanges: (ranges: Array<readonly [number, number]>) => {
        seekableRanges = ranges;
      },
    };

    return video;
  }

  function createFakeHls(
    initialLevels: HlsInstanceLike["levels"] = [
      { height: 720, url: ["/hls/l1/gen-1/720p/index.m3u8"] },
      { height: 540, url: ["/hls/l1/gen-1/540p/index.m3u8"] },
      { height: 360, url: ["/hls/l1/gen-1/360p/index.m3u8"] },
    ],
  ) {
    let levels = initialLevels;
    let liveSyncPosition: number | null = null;
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const fakeHls: HlsInstanceLike = {
      get levels() {
        return levels;
      },
      get liveSyncPosition() {
        return liveSyncPosition;
      },
      currentLevel: -1,
      loadLevel: -1,
      nextLevel: -1,
      attachMedia: vi.fn(),
      loadSource: vi.fn(),
      startLoad: vi.fn(),
      stopLoad: vi.fn(),
      recoverMediaError: vi.fn(),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers.set(event, cb);
      }),
      destroy: vi.fn(),
    };
    return {
      fakeHls,
      handlers,
      setLevels(next: HlsInstanceLike["levels"]) {
        levels = next;
      },
      setLiveSyncPosition(next: number | null) {
        liveSyncPosition = next;
      },
    };
  }

  it("locks the selected quality level in hls.js mode and updates on setQuality", async () => {
    const { fakeHls, handlers } = createFakeHls();

    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onAutoplayBlocked = vi.fn();
    adapter.attach(video, { onAutoplayBlocked, onError: vi.fn() });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    expect(fakeHls.attachMedia).toHaveBeenCalledWith(video);
    expect(fakeHls.loadSource).toHaveBeenCalledWith("/hls/l1/gen-1/master.m3u8");
    expect([...handlers.keys()]).toEqual(["hlsManifestParsed", "hlsError"]);

    // Simulate manifest parsed
    handlers.get("hlsManifestParsed")?.();
    expect(fakeHls.currentLevel).toBe(0);
    expect(fakeHls.loadLevel).toBe(0);

    // Switch quality to 360p
    adapter.setQuality("360p");
    expect(fakeHls.currentLevel).toBe(2);
    expect(fakeHls.loadLevel).toBe(2);

    adapter.destroy();
    expect(fakeHls.destroy).toHaveBeenCalled();
  });

  it("uses relative variant playlist URL in native Safari HLS mode and makes setQuality idempotent", async () => {
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError: vi.fn() });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(video.src).toBe("/hls/l1/gen-1/720p/index.m3u8");
    expect(video.getSrcSetCount()).toBe(1);
    expect(video.play).toHaveBeenCalledTimes(1);

    // Calling setQuality with the already-active quality must be a no-op
    adapter.setQuality("720p");
    expect(video.getSrcSetCount()).toBe(1);
    expect(video.play).toHaveBeenCalledTimes(1);

    adapter.setQuality("540p");
    expect(video.src).toBe("/hls/l1/gen-1/540p/index.m3u8");
    expect(video.getSrcSetCount()).toBe(2);
    expect(video.play).toHaveBeenCalledTimes(2);
  });

  it("handles only NotAllowedError as autoplay blocked, ignores AbortError, and reports other play errors", async () => {
    const onAutoplayBlocked = vi.fn();
    const onError = vi.fn();
    let playErr: Error = new DOMException("Autoplay blocked", "NotAllowedError");
    const video = createFakeVideo(() => Promise.reject(playErr));

    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    adapter.attach(video, { onAutoplayBlocked, onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(0);

    // AbortError must be ignored
    playErr = new DOMException("The play() request was interrupted", "AbortError");
    await adapter.play();
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(0);

    // Other errors report playback error instead of autoplay blocked
    playErr = new DOMException("Unsupported source", "NotSupportedError");
    await adapter.play();
    expect(onAutoplayBlocked).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("ignores stale async play rejections after stop or a newer load (load generation guard)", async () => {
    let rejectFirstPlay!: (err: unknown) => void;
    let call = 0;
    const video = createFakeVideo(() => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirstPlay = reject;
        });
      }
      return Promise.resolve();
    });

    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onAutoplayBlocked = vi.fn();
    const onPlaying = vi.fn();
    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked, onPlaying, onError });

    const firstLoad = adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    await adapter.load("/hls/l1/gen-2/master.m3u8", "720p");
    expect(onPlaying).toHaveBeenCalledTimes(1);

    // Now the stale play() from gen-1 rejects with NotAllowedError
    rejectFirstPlay(new DOMException("Autoplay blocked", "NotAllowedError"));
    await firstLoad;

    expect(onAutoplayBlocked).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("attaches native video error listener and cleans it up on stop/destroy", async () => {
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(video.getListenerCount("error")).toBe(1);

    video.emit("error");
    expect(onError).toHaveBeenCalledTimes(1);

    adapter.stop();
    expect(video.getListenerCount("error")).toBe(0);

    // Events after stop must not invoke onError
    video.emit("error");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not consume another recovery attempt for 429 errors during an active cooldown", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      maxNetworkRecoveryAttempts: 2,
    });
    const onError = vi.fn();

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
      const emitError = handlers.get("hlsError")!;

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "4" },
      });
      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "levelLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "5" },
      });
      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
      });

      expect(fakeHls.stopLoad).toHaveBeenCalledTimes(3);
      expect(fakeHls.destroy).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(1);

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "0" },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "0" },
      });
      expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("extends a 429 cooldown and blocks all load attempts until the latest Retry-After", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers, setLiveSyncPosition } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 3,
    });
    const onError = vi.fn();

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
      setLiveSyncPosition(120.5);

      handlers.get("hlsError")!("hlsError", {
        fatal: false,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: {
          getResponseHeader: (name: string) =>
            name.toLowerCase() === "retry-after" ? "2" : null,
        },
      });

      await vi.advanceTimersByTimeAsync(1_000);
      handlers.get("hlsError")!("hlsError", {
        fatal: false,
        type: "networkError",
        details: "levelLoadError",
        response: { code: 429 },
        networkDetails: {
          getResponseHeader: (name: string) =>
            name.toLowerCase() === "retry-after" ? "5" : null,
        },
      });
      handlers.get("hlsError")!("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
      });

      expect(fakeHls.stopLoad).toHaveBeenCalledTimes(2);
      await adapter.jumpToLive();
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      expect(video.currentTime).toBe(0);
      expect(onError).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(1);

      handlers.get("hlsError")!("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
      });
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("bounds repeated fatal 429 recoveries and reports the exhausted error", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      maxNetworkRecoveryAttempts: 2,
    });
    const onError = vi.fn();

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
      const emitError = handlers.get("hlsError")!;

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "manifestLoadError",
        response: { code: 429 },
        networkDetails: {
          headers: {
            get: () => "0",
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "manifestLoadError",
        response: { code: 429 },
        networkDetails: {
          getResponseHeader: () => "0",
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "manifestLoadError",
        response: { code: 429 },
      });

      expect(fakeHls.stopLoad).toHaveBeenCalledTimes(3);
      expect(fakeHls.loadSource).toHaveBeenCalledTimes(1);
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
      expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toMatch(/manifestLoadError/);
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("resets the 429 recovery budget after a successful fragment buffer", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      fragmentBufferedEvent: "hlsFragBuffered",
      networkErrorType: "networkError",
      maxNetworkRecoveryAttempts: 1,
    });
    const onError = vi.fn();

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
      const emitError = handlers.get("hlsError")!;
      const emitBuffered = handlers.get("hlsFragBuffered")!;

      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "0" },
      });
      await vi.advanceTimersByTimeAsync(0);
      emitBuffered();
      emitError("hlsError", {
        fatal: true,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: { getResponseHeader: () => "0" },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
      expect(fakeHls.destroy).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("waits for Retry-After and stops hls.js loading after a nonfatal 429", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers, setLiveSyncPosition } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
    });

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError: vi.fn() });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
      setLiveSyncPosition(120.5);

      handlers.get("hlsError")!("hlsError", {
        fatal: false,
        type: "networkError",
        details: "fragLoadError",
        response: { code: 429 },
        networkDetails: {
          getResponseHeader: (name: string) =>
            name.toLowerCase() === "retry-after" ? "2" : null,
        },
      });

      expect(fakeHls.stopLoad).toHaveBeenCalledTimes(1);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      await adapter.jumpToLive();
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      expect(video.currentTime).toBe(0);

      handlers.get("hlsError")!("hlsError", {
        fatal: false,
        type: "networkError",
        details: "levelLoadError",
        response: { code: 429 },
      });
      expect(fakeHls.stopLoad).toHaveBeenCalledTimes(2);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_999);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fakeHls.startLoad).toHaveBeenCalledTimes(1);
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("cancels a pending 429 recovery when playback stops", async () => {
    vi.useFakeTimers();
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
    });

    try {
      adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError: vi.fn() });
      await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

      handlers.get("hlsError")!("hlsError", {
        fatal: true,
        type: "networkError",
        details: "manifestLoadError",
        response: { code: 429 },
        networkDetails: {
          headers: {
            get: (name: string) => (name.toLowerCase() === "retry-after" ? "3" : null),
          },
        },
      });

      adapter.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fakeHls.loadSource).toHaveBeenCalledTimes(1);
      expect(fakeHls.startLoad).not.toHaveBeenCalled();
    } finally {
      adapter.destroy();
      vi.useRealTimers();
    }
  });

  it("performs bounded hls.js network and media recovery before invoking onError", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;

    // 2 fatal network errors -> recovered via startLoad(), no onError yet
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    // 2 fatal media errors -> recovered via recoverMediaError(), no onError yet
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    // 3rd fatal network error -> recovery exhausted, destroys hls and reports error
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/fragLoadError/);
  });

  it("retries master manifest with loadSource before levels load, within bounded attempts", async () => {
    const { fakeHls, handlers } = createFakeHls([]);
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(1);

    const emitError = handlers.get("hlsError")!;

    // 2 fatal network errors before levels load -> reload master via loadSource, never startLoad
    emitError("hlsError", { fatal: true, type: "networkError", details: "manifestLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "manifestLoadTimeOut" });
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(3);
    expect(fakeHls.loadSource).toHaveBeenLastCalledWith("/hls/l1/gen-1/master.m3u8");
    expect(fakeHls.startLoad).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // 3rd fatal network error -> recovery exhausted, destroys hls and reports error
    emitError("hlsError", { fatal: true, type: "networkError", details: "manifestLoadError" });
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(3);
    expect(fakeHls.startLoad).not.toHaveBeenCalled();
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/manifestLoadError/);
  });

  it("resets network recovery budget after manifestParsed so subsequent segment errors get fresh bounded retries", async () => {
    const { fakeHls, handlers, setLevels } = createFakeHls([]);
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(1);

    const emitError = handlers.get("hlsError")!;
    const emitManifestParsed = handlers.get("hlsManifestParsed")!;

    // Exhaust manifest retry budget (2 fatal manifest network errors -> loadSource retries)
    emitError("hlsError", { fatal: true, type: "networkError", details: "manifestLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "manifestLoadTimeOut" });
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(3);
    expect(fakeHls.startLoad).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Master manifest finally parses and populates levels -> network recovery budget resets
    setLevels([
      { height: 720, url: ["/hls/l1/gen-1/720p/index.m3u8"] },
      { height: 540, url: ["/hls/l1/gen-1/540p/index.m3u8"] },
      { height: 360, url: ["/hls/l1/gen-1/360p/index.m3u8"] },
    ]);
    emitManifestParsed();

    // 2 more fatal network errors with levels populated -> startLoad called twice, no destroy/onError
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
    expect(fakeHls.loadSource).toHaveBeenCalledTimes(3);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // 3rd fatal network error after reset -> budget exhausted again, destroys hls and reports error
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/fragLoadError/);
  });

  it("does not reset exhausted media recovery budget on manifestParsed", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;
    const emitManifestParsed = handlers.get("hlsManifestParsed")!;

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    // manifestParsed must not replenish media recovery attempts
    emitManifestParsed();

    // Next fatal media error must fail immediately
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("replenishes network recovery budget on fragmentBuffered but does not reset media recovery without playback progress", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      fragmentBufferedEvent: "hlsFragBuffered",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(video.getListenerCount("timeupdate")).toBe(1);

    const emitError = handlers.get("hlsError")!;
    const emitManifestParsed = handlers.get("hlsManifestParsed")!;
    const emitFragBuffered = handlers.get("hlsFragBuffered");
    expect(emitFragBuffered).toBeTypeOf("function");

    // Initial manifest parsed resets budgets as usual
    emitManifestParsed();

    // Consume 2 network recoveries and 2 media recoveries
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(2);
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Buffering the same fragment without playback progress replenishes network budget only
    emitFragBuffered!();

    // 2 more network recoveries succeed
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitError("hlsError", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
    expect(fakeHls.startLoad).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // 3rd media error without timeupdate progress fails instead of looping infinitely
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(video.getListenerCount("timeupdate")).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("resets media recovery budget only when finite currentTime strictly advances on timeupdate", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      fragmentBufferedEvent: "hlsFragBuffered",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;

    // Consume 2 media recoveries
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Non-advancing or non-finite timeupdate events must not reset media budget
    video.currentTime = Number.NaN;
    video.emit("timeupdate");
    video.currentTime = Number.POSITIVE_INFINITY;
    video.emit("timeupdate");
    video.currentTime = 0;
    video.emit("timeupdate");

    // Advancing currentTime and emitting timeupdate resets media recovery budget
    video.currentTime = 1.5;
    video.emit("timeupdate");

    // 2 more media errors recover
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Emitting timeupdate at the same currentTime (no strict increase) does not reset budget
    video.emit("timeupdate");
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(video.getListenerCount("timeupdate")).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("ignores stale fragmentBuffered events and detaches playback progress listener on reload, stop, and destroy", async () => {
    const first = createFakeHls();
    const second = createFakeHls();
    let createCall = 0;
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => {
        createCall += 1;
        return createCall === 1 ? first.fakeHls : second.fakeHls;
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      fragmentBufferedEvent: "hlsFragBuffered",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(video.getListenerCount("timeupdate")).toBe(1);
    expect(video.getListenerCount("seeking")).toBe(1);
    expect(video.getListenerCount("seeked")).toBe(1);

    await adapter.load("/hls/l1/gen-2/master.m3u8", "720p");
    expect(video.getListenerCount("timeupdate")).toBe(1);
    expect(video.getListenerCount("seeking")).toBe(1);
    expect(video.getListenerCount("seeked")).toBe(1);

    const emitSecondError = second.handlers.get("hlsError")!;
    const emitFirstFragBuffered = first.handlers.get("hlsFragBuffered");
    const emitSecondFragBuffered = second.handlers.get("hlsFragBuffered");
    expect(emitFirstFragBuffered).toBeTypeOf("function");
    expect(emitSecondFragBuffered).toBeTypeOf("function");

    // Exhaust network recovery on second load
    emitSecondError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitSecondError("hlsError", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
    expect(second.fakeHls.startLoad).toHaveBeenCalledTimes(2);

    // Stale fragmentBuffered from first (destroyed) instance must not reset second load's budget
    emitFirstFragBuffered!();

    // Current instance fragmentBuffered resets network budget
    emitSecondFragBuffered!();
    emitSecondError("hlsError", { fatal: true, type: "networkError", details: "fragLoadError" });
    emitSecondError("hlsError", { fatal: true, type: "networkError", details: "fragLoadTimeOut" });
    expect(second.fakeHls.startLoad).toHaveBeenCalledTimes(4);
    expect(second.fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // stop() detaches the playback progress and seek listeners
    adapter.stop();
    expect(video.getListenerCount("timeupdate")).toBe(0);
    expect(video.getListenerCount("seeking")).toBe(0);
    expect(video.getListenerCount("seeked")).toBe(0);
    expect(second.fakeHls.destroy).toHaveBeenCalledTimes(1);

    adapter.destroy();
    expect(video.getListenerCount("timeupdate")).toBe(0);
    expect(video.getListenerCount("seeking")).toBe(0);
    expect(video.getListenerCount("seeked")).toBe(0);
  });

  it("does not reset media recovery budget on a forward seek currentTime jump and timeupdate", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(video.getListenerCount("seeking")).toBe(1);
    expect(video.getListenerCount("seeked")).toBe(1);

    const emitError = handlers.get("hlsError")!;

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Forward seek jumps currentTime and emits timeupdate, which must not reset media budget
    video.seeking = true;
    video.emit("seeking");
    video.currentTime = 30;
    video.emit("timeupdate");

    // Next fatal media error must still fail
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(video.getListenerCount("timeupdate")).toBe(0);
    expect(video.getListenerCount("seeking")).toBe(0);
    expect(video.getListenerCount("seeked")).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("requires two advancing timeupdates after seeked before resetting media recovery budget", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Complete a forward seek
    video.seeking = true;
    video.emit("seeking");
    video.currentTime = 30;
    video.seeking = false;
    video.emit("seeked");

    // First forward timeupdate after rebase establishes the new baseline without resetting
    video.currentTime = 30.5;
    video.emit("timeupdate");

    // Second strictly increasing timeupdate proves real playback progress and resets budget
    video.currentTime = 31.0;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Verify a single advance after seeked is NOT sufficient to reset
    video.seeking = true;
    video.emit("seeking");
    video.currentTime = 60;
    video.seeking = false;
    video.emit("seeked");

    video.currentTime = 60.5;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("resets media recovery budget after a backward seek followed by forward playback", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    video.currentTime = 20;
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Seek backward to t=5
    video.seeking = true;
    video.emit("seeking");
    video.currentTime = 5;
    video.seeking = false;
    video.emit("seeked");

    // Rebase + subsequent forward playback at t=5.5 -> t=6.0 resets media budget
    video.currentTime = 5.5;
    video.emit("timeupdate");
    video.currentTime = 6.0;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("rebases playback observation on bufferReset so a discontinuity jump requires subsequent progress before resetting media budget", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    video.currentTime = 10;
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      bufferResetEvent: "hlsBufferReset",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;
    const emitBufferReset = handlers.get("hlsBufferReset");
    expect(emitBufferReset).toBeTypeOf("function");

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Buffer reset followed by a single discontinuity forward jump must NOT reset media budget
    emitBufferReset!();
    video.currentTime = 45;
    video.emit("timeupdate");

    // Subsequent strictly increasing timeupdate proves playback resumed and resets budget
    video.currentTime = 45.5;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // Another bufferReset + duplicate timeupdate at same position + single forward jump + error must fail immediately
    emitBufferReset!();
    video.emit("timeupdate");
    video.currentTime = 90;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toMatch(/bufferStalledError/);
  });

  it("resumes media recovery budget replenishment when video.seeking is false despite stale cached seeking without seeked", async () => {
    const { fakeHls, handlers } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitError = handlers.get("hlsError")!;

    // Exhaust media recovery budget
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // Seeking event sets cached isSeeking=true and rebases, then media/recovery clears video.seeking=false without firing seeked
    video.seeking = true;
    video.emit("seeking");
    video.seeking = false;

    // First advancing timeupdate clears awaitingRebaseTimeupdate; second replenishes media recovery budget
    video.currentTime = 10;
    video.emit("timeupdate");
    video.currentTime = 10.5;
    video.emit("timeupdate");

    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("falls back to cached seeking state when video.seeking is undefined", async () => {
    const first = createFakeHls();
    const second = createFakeHls();
    let createCall = 0;
    const video = createFakeVideo();
    video.seeking = undefined;

    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => {
        createCall += 1;
        return createCall === 1 ? first.fakeHls : second.fakeHls;
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
      networkErrorType: "networkError",
      mediaErrorType: "mediaError",
      maxNetworkRecoveryAttempts: 2,
      maxMediaRecoveryAttempts: 2,
    });

    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    const emitFirstError = first.handlers.get("hlsError")!;

    // Exhaust media recovery budget
    emitFirstError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitFirstError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(first.fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    // With video.seeking undefined, cached isSeeking=true must block progress until seeked fires
    video.emit("seeking");
    video.currentTime = 10;
    video.emit("timeupdate");
    video.currentTime = 10.5;
    video.emit("timeupdate");
    video.currentTime = 11.0;
    video.emit("timeupdate");

    emitFirstError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(first.fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(first.fakeHls.destroy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    // On a fresh load with video.seeking still undefined, firing seeked clears cached fallback and resumes progress
    await adapter.load("/hls/l1/gen-2/master.m3u8", "720p");
    const emitSecondError = second.handlers.get("hlsError")!;
    emitSecondError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitSecondError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(second.fakeHls.recoverMediaError).toHaveBeenCalledTimes(2);

    video.emit("seeking");
    video.currentTime = 20;
    video.emit("seeked");
    video.currentTime = 20.5;
    video.emit("timeupdate");
    video.currentTime = 21.0;
    video.emit("timeupdate");

    emitSecondError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    emitSecondError("hlsError", { fatal: true, type: "mediaError", details: "bufferStalledError" });
    expect(second.fakeHls.recoverMediaError).toHaveBeenCalledTimes(4);
    expect(second.fakeHls.destroy).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("jumps to liveSyncPosition in hls.js mode, restarts loading at target, seeks, and resumes playback", async () => {
    const { fakeHls, handlers, setLiveSyncPosition } = createFakeHls();
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onPlaying = vi.fn();
    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onPlaying, onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    handlers.get("hlsManifestParsed")?.();
    await Promise.resolve();

    video.currentTime = 12;
    setLiveSyncPosition(120.5);

    await adapter.jumpToLive();

    expect(fakeHls.startLoad).toHaveBeenCalledTimes(1);
    expect(fakeHls.startLoad).toHaveBeenCalledWith(120.5);
    expect(video.currentTime).toBe(120.5);
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(onPlaying).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("jumps to the final seekable range end in native HLS mode and resumes playback", async () => {
    const video = createFakeVideo();
    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onPlaying = vi.fn();
    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked: vi.fn(), onPlaying, onError });
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");

    video.currentTime = 15;
    video.setSeekableRanges([
      [0, 45],
      [50, 142.25],
    ]);

    await adapter.jumpToLive();

    expect(video.currentTime).toBe(142.25);
    expect(video.play).toHaveBeenCalledTimes(2);
    expect(onPlaying).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports unavailable live edge without seeking or playing when target is missing or no mode is active", async () => {
    const expectedMessage = "The live edge is not available yet. Try again in a moment.";

    // hls.js mode with missing liveSyncPosition
    const { fakeHls } = createFakeHls();
    const hlsVideo = createFakeVideo();
    const hlsAdapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });
    const onHlsError = vi.fn();
    hlsAdapter.attach(hlsVideo, { onAutoplayBlocked: vi.fn(), onError: onHlsError });
    await hlsAdapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    hlsVideo.currentTime = 18;

    await hlsAdapter.jumpToLive();

    expect(fakeHls.startLoad).not.toHaveBeenCalled();
    expect(hlsVideo.currentTime).toBe(18);
    expect(hlsVideo.play).not.toHaveBeenCalled();
    expect(onHlsError).toHaveBeenCalledTimes(1);
    expect(onHlsError).toHaveBeenCalledWith(expectedMessage);

    // native mode with empty seekable ranges
    const nativeVideo = createFakeVideo();
    const nativeAdapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });
    const onNativeError = vi.fn();
    nativeAdapter.attach(nativeVideo, { onAutoplayBlocked: vi.fn(), onError: onNativeError });
    await nativeAdapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    nativeVideo.currentTime = 22;

    await nativeAdapter.jumpToLive();

    expect(nativeVideo.currentTime).toBe(22);
    expect(nativeVideo.play).toHaveBeenCalledTimes(1);
    expect(onNativeError).toHaveBeenCalledTimes(1);
    expect(onNativeError).toHaveBeenCalledWith(expectedMessage);

    // stopped adapter (no active mode)
    nativeAdapter.stop();
    nativeVideo.currentTime = 9;
    await nativeAdapter.jumpToLive();

    expect(nativeVideo.currentTime).toBe(9);
    expect(nativeVideo.play).toHaveBeenCalledTimes(1);
    expect(onNativeError).toHaveBeenCalledTimes(2);
    expect(onNativeError).toHaveBeenLastCalledWith(expectedMessage);
  });

  it("rejects invalid live targets and handles currentTime setter errors without calling play", async () => {
    const expectedMessage = "The live edge is not available yet. Try again in a moment.";

    // hls.js invalid targets
    const { fakeHls, setLiveSyncPosition } = createFakeHls();
    const hlsVideo = createFakeVideo();
    const hlsAdapter = createHlsPlayerAdapter({
      isHlsSupported: () => true,
      createHls: () => fakeHls,
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });
    const onHlsError = vi.fn();
    hlsAdapter.attach(hlsVideo, { onAutoplayBlocked: vi.fn(), onError: onHlsError });
    await hlsAdapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    hlsVideo.currentTime = 30;

    for (const invalidTarget of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      setLiveSyncPosition(invalidTarget);
      await hlsAdapter.jumpToLive();
    }

    expect(fakeHls.startLoad).not.toHaveBeenCalled();
    expect(hlsVideo.currentTime).toBe(30);
    expect(hlsVideo.play).not.toHaveBeenCalled();
    expect(onHlsError).toHaveBeenCalledTimes(3);
    expect(onHlsError).toHaveBeenLastCalledWith(expectedMessage);

    // native invalid targets + throwing currentTime setter
    const nativeVideo = createFakeVideo();
    const nativeAdapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });
    const onNativeError = vi.fn();
    nativeAdapter.attach(nativeVideo, { onAutoplayBlocked: vi.fn(), onError: onNativeError });
    await nativeAdapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    nativeVideo.currentTime = 40;

    for (const invalidEnd of [Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      nativeVideo.setSeekableRanges([[0, invalidEnd]]);
      await nativeAdapter.jumpToLive();
    }

    expect(nativeVideo.currentTime).toBe(40);
    expect(nativeVideo.play).toHaveBeenCalledTimes(1);
    expect(onNativeError).toHaveBeenCalledTimes(3);

    nativeVideo.setSeekableRanges([[0, 99]]);
    Object.defineProperty(nativeVideo, "currentTime", {
      get: () => 40,
      set: () => {
        throw new DOMException("Seek not allowed", "InvalidStateError");
      },
      configurable: true,
    });

    await nativeAdapter.jumpToLive();

    expect(nativeVideo.play).toHaveBeenCalledTimes(1);
    expect(onNativeError).toHaveBeenCalledTimes(4);
    expect(onNativeError).toHaveBeenLastCalledWith(expectedMessage);
  });

  it("ignores stale jumpToLive play completion and rejection after a newer load or stop", async () => {
    let resolveJumpPlay!: () => void;
    let rejectJumpPlay!: (err: unknown) => void;
    let call = 0;

    const video = createFakeVideo(() => {
      call += 1;
      if (call === 2) {
        return new Promise<void>((resolve) => {
          resolveJumpPlay = resolve;
        });
      }
      if (call === 4) {
        return new Promise<void>((_resolve, reject) => {
          rejectJumpPlay = reject;
        });
      }
      return Promise.resolve();
    });

    const adapter = createHlsPlayerAdapter({
      isHlsSupported: () => false,
      createHls: () => {
        throw new Error("should not be called");
      },
      manifestParsedEvent: "hlsManifestParsed",
      errorEvent: "hlsError",
    });

    const onAutoplayBlocked = vi.fn();
    const onPlaying = vi.fn();
    const onError = vi.fn();
    adapter.attach(video, { onAutoplayBlocked, onPlaying, onError });

    // 1) Stale resolve after a newer load
    await adapter.load("/hls/l1/gen-1/master.m3u8", "720p");
    expect(onPlaying).toHaveBeenCalledTimes(1);

    video.setSeekableRanges([[0, 80]]);
    const firstJump = adapter.jumpToLive();
    await adapter.load("/hls/l1/gen-2/master.m3u8", "720p");
    expect(onPlaying).toHaveBeenCalledTimes(2);

    resolveJumpPlay();
    await firstJump;
    expect(onPlaying).toHaveBeenCalledTimes(2);
    expect(onAutoplayBlocked).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    // 2) Stale rejection after stop()
    const secondJump = adapter.jumpToLive();
    adapter.stop();
    rejectJumpPlay(new DOMException("Autoplay blocked", "NotAllowedError"));
    await secondJump;

    expect(onPlaying).toHaveBeenCalledTimes(2);
    expect(onAutoplayBlocked).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
