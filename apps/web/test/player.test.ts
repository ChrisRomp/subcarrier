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
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();

    const video: VideoElementLike & {
      getSrcSetCount(): number;
      emit(event: string, payload?: unknown): void;
      getListenerCount(event: string): number;
    } = {
      get src() {
        return srcValue;
      },
      set src(next: string) {
        srcValue = next;
        srcSetCount += 1;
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
    };

    return video;
  }

  function createFakeHls() {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const fakeHls: HlsInstanceLike = {
      levels: [
        { height: 720, url: ["/hls/l1/gen-1/720p/index.m3u8"] },
        { height: 540, url: ["/hls/l1/gen-1/540p/index.m3u8"] },
        { height: 360, url: ["/hls/l1/gen-1/360p/index.m3u8"] },
      ],
      currentLevel: -1,
      loadLevel: -1,
      nextLevel: -1,
      attachMedia: vi.fn(),
      loadSource: vi.fn(),
      startLoad: vi.fn(),
      recoverMediaError: vi.fn(),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers.set(event, cb);
      }),
      destroy: vi.fn(),
    };
    return { fakeHls, handlers };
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
});
