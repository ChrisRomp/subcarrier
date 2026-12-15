import { expect, test, type Page } from "@playwright/test";

const MOCK_CHANNELS = {
  device: {
    friendlyName: "HDHomeRun FLEX 4K",
    modelNumber: "HDFX-4K",
    firmwareName: "hdhomerun_dvr",
    firmwareVersion: "20260101",
    deviceId: "10A0B0C0",
    tunerCount: 2,
  },
  channels: [
    {
      channelId: "11.1",
      guideNumber: "11.1",
      guideName: "WTTW-HD",
      affiliate: "PBS",
      imageUrl: null,
      videoCodec: "MPEG2",
      audioCodec: "AC3",
      hd: true,
      favorite: false,
      drm: false,
      current: {
        startTime: 1_700_000_000,
        endTime: 1_700_003_600,
        title: "Nature Documentary",
        episodeNumber: "S12E03",
        episodeTitle: "Coastal Winds",
        synopsis: "Exploring coastal ecosystems.",
        originalAirdate: null,
        imageUrl: null,
        filters: [],
      },
      next: {
        startTime: 1_700_003_600,
        endTime: 1_700_007_200,
        title: "NOVA Science",
        episodeNumber: null,
        episodeTitle: null,
        synopsis: null,
        originalAirdate: null,
        imageUrl: null,
        filters: [],
      },
    },
    {
      channelId: "5.1",
      guideNumber: "5.1",
      guideName: "WMAQ-HD",
      affiliate: "NBC",
      imageUrl: null,
      videoCodec: "MPEG2",
      audioCodec: "AC3",
      hd: true,
      favorite: true,
      drm: false,
      current: {
        startTime: 1_700_000_000,
        endTime: 1_700_003_600,
        title: "Evening News",
        episodeNumber: null,
        episodeTitle: "Live Edition",
        synopsis: "Top local and national headlines.",
        originalAirdate: null,
        imageUrl: null,
        filters: [],
      },
      next: {
        startTime: 1_700_003_600,
        endTime: 1_700_007_200,
        title: "Nightly Sports",
        episodeNumber: null,
        episodeTitle: null,
        synopsis: null,
        originalAirdate: null,
        imageUrl: null,
        filters: [],
      },
    },
    {
      channelId: "2.1",
      guideNumber: "2.1",
      guideName: "WBBM-HD",
      affiliate: "CBS",
      imageUrl: null,
      videoCodec: "MPEG2",
      audioCodec: "AC3",
      hd: true,
      favorite: true,
      drm: false,
      current: {
        startTime: 1_700_000_000,
        endTime: 1_700_003_600,
        title: "Morning Recap",
        episodeNumber: null,
        episodeTitle: null,
        synopsis: null,
        originalAirdate: null,
        imageUrl: null,
        filters: [],
      },
      next: null,
    },
    {
      channelId: "50.1",
      guideNumber: "50.1",
      guideName: "DRM-TEST",
      affiliate: "ATSC3",
      imageUrl: null,
      videoCodec: "HEVC",
      audioCodec: "AC4",
      hd: true,
      favorite: false,
      drm: true,
      current: null,
      next: null,
    },
  ],
  catalogUpdatedAt: 1_797_271_200_000,
  guideUpdatedAt: 1_797_271_200_000,
  guideStatus: "ok",
  guideError: null,
};

const MOCK_TUNERS_SHARED = {
  tuners: [
    {
      tunerId: "tuner0",
      state: "leased",
      channelId: "5.1",
      channelName: "WMAQ-HD",
      viewerCount: 2,
      quality: null,
      signalStrengthPercent: 92,
      signalQualityPercent: 98,
      symbolQualityPercent: 100,
    },
    {
      tunerId: "tuner1",
      state: "idle",
      channelId: null,
      channelName: null,
      viewerCount: 0,
      quality: null,
      signalStrengthPercent: null,
      signalQualityPercent: null,
      symbolQualityPercent: null,
    },
  ],
  summary: {
    total: 2,
    idle: 1,
    leased: 1,
    grace: 0,
    external: 0,
  },
};

async function installMockPlayer(page: Page, options?: { blockFirstAutoplay?: boolean }) {
  await page.addInitScript((opts) => {
    const events: Array<{ type: string; args: unknown[] }> = [];
    let loadCount = 0;

    (window as unknown as Record<string, unknown>).__PLAYER_EVENTS__ = events;
    (window as unknown as Record<string, unknown>).__SUBCARRIER_PLAYER_FACTORY__ = () => {
      let callbacks: {
        onAutoplayBlocked: () => void;
        onError: (msg: string) => void;
        onPlaying?: () => void;
      } | null = null;

      return {
        attach(_video: unknown, cbs: typeof callbacks) {
          callbacks = cbs;
          (window as unknown as Record<string, unknown>).__TRIGGER_PLAYER_ERROR__ = (msg: string) => {
            callbacks?.onError(msg);
          };
          events.push({ type: "attach", args: [] });
        },
        async load(masterUrl: string, quality: string) {
          loadCount += 1;
          events.push({ type: "load", args: [masterUrl, quality] });
          if (opts.blockFirstAutoplay && loadCount === 1) {
            callbacks?.onAutoplayBlocked();
          } else {
            callbacks?.onPlaying?.();
          }
        },
        setQuality(quality: string) {
          events.push({ type: "setQuality", args: [quality] });
        },
        async play() {
          events.push({ type: "play", args: [] });
          callbacks?.onPlaying?.();
        },
        stop() {
          events.push({ type: "stop", args: [] });
        },
        destroy() {
          events.push({ type: "destroy", args: [] });
        },
      };
    };
  }, { blockFirstAutoplay: options?.blockFirstAutoplay ?? false });
}

test("renders channel list with favorites first, search/filtering, badges, and shared viewer count", async ({
  page,
}) => {
  await installMockPlayer(page);
  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );

  await page.goto("/");

  await expect(page.getByRole("heading", { level: 1, name: "Subcarrier" })).toBeVisible();
  await expect(page.getByText("Scaffold ready.")).toHaveCount(0);

  // Favorites appear first in numeric order (2.1, 5.1) followed by non-favorites (11.1, 50.1)
  const channelButtons = page.locator('[data-testid="channel-item"]');
  await expect(channelButtons).toHaveCount(4);
  const numbers = await channelButtons.locator('[data-testid="channel-number"]').allTextContents();
  expect(numbers).toEqual(["2.1", "5.1", "11.1", "50.1"]);

  // Shared watching indicator and badges
  await expect(page.getByText("2 watching").first()).toBeVisible();
  await expect(channelButtons.nth(1).getByText("Fav", { exact: true })).toBeVisible();
  await expect(channelButtons.nth(1).getByText("HD", { exact: true })).toBeVisible();
  await expect(channelButtons.nth(3).getByText("DRM", { exact: true })).toBeVisible();

  // Favorites filter toggle
  await page.getByRole("button", { name: /^Favorites/i }).click();
  await expect(channelButtons).toHaveCount(2);

  // Switch back to All and search
  await page.getByRole("button", { name: /^All/i }).click();
  await expect(channelButtons).toHaveCount(4);
  await page.getByRole("searchbox", { name: /Search channels/i }).fill("PBS");
  await expect(channelButtons).toHaveCount(1);
  await expect(channelButtons.first()).toContainText("WTTW-HD");
});

test("starts playback on click, handles autoplay block, switches manual quality (no Auto), and leaves on Stop", async ({
  page,
}) => {
  await installMockPlayer(page, { blockFirstAutoplay: true });

  let leaveAuthHeader: string | null = null;
  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );
  await page.route("**/api/watch", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-1",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
        token: "tok-e2e-1",
        heartbeatIntervalMs: 30_000,
        viewerCount: 2,
      }),
    }),
  );
  await page.route("**/api/watch/lease-1/leave", (route) => {
    leaveAuthHeader = route.request().headers()["authorization"] ?? null;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, leaseId: "lease-1" }),
    });
  });

  await page.goto("/");

  // Click channel 5.1
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();

  // Current channel, current show, and next show are visible
  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();
  await expect(page.getByText("Evening News").first()).toBeVisible();
  await expect(page.getByText(/Up next:.*Nightly Sports/i)).toBeVisible();

  // Autoplay blocked overlay appears and clears on click
  const playOverlayBtn = page.getByRole("button", { name: /Resume playback/i });
  await expect(playOverlayBtn).toBeVisible();
  await playOverlayBtn.click();
  await expect(playOverlayBtn).toHaveCount(0);

  // Quality selector defaults to 720p, has 720p/540p/360p and NO Auto
  const qualityGroup = page.getByRole("group", { name: /Video quality/i });
  await expect(qualityGroup.getByRole("button", { name: "720p" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(qualityGroup.getByRole("button", { name: "Auto" })).toHaveCount(0);

  await qualityGroup.getByRole("button", { name: "360p" }).click();
  await expect(qualityGroup.getByRole("button", { name: "360p" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  // Stop watching sends Bearer leave
  await page.getByRole("button", { name: /Stop watching/i }).click();
  await expect.poll(() => leaveAuthHeader).toBe("Bearer tok-e2e-1");

  const playerEvents = await page.evaluate(
    () => (window as unknown as { __PLAYER_EVENTS__: Array<{ type: string; args: unknown[] }> }).__PLAYER_EVENTS__,
  );
  expect(playerEvents).toContainEqual({
    type: "load",
    args: ["/hls/lease-1/gen-1/master.m3u8", "720p"],
  });
  expect(playerEvents).toContainEqual({ type: "play", args: [] });
  expect(playerEvents).toContainEqual({ type: "setQuality", args: ["360p"] });
  expect(playerEvents).toContainEqual({ type: "stop", args: [] });
});

test("keeps follower session intact on 409 busy and adopts heartbeat channel/role/generation updates", async ({
  page,
}) => {
  await installMockPlayer(page);

  let watchCallCount = 0;
  let leaveCalled = false;
  let heartbeatCallCount = 0;

  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tuners: [
          {
            tunerId: "tuner0",
            state: "leased",
            channelId: "5.1",
            channelName: "WMAQ-HD",
            viewerCount: 2,
            quality: null,
            signalStrengthPercent: 90,
            signalQualityPercent: 95,
            symbolQualityPercent: 100,
          },
          {
            tunerId: "tuner1",
            state: "external",
            channelId: "9.1",
            channelName: "WGN",
            viewerCount: 0,
            quality: null,
            signalStrengthPercent: 88,
            signalQualityPercent: 90,
            symbolQualityPercent: 100,
          },
        ],
        summary: { total: 2, idle: 0, leased: 1, grace: 0, external: 1 },
      }),
    }),
  );
  await page.route("**/api/watch", (route) => {
    watchCallCount += 1;
    if (watchCallCount === 1) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          leaseId: "lease-1",
          tunerId: "tuner0",
          channelId: "5.1",
          generation: "gen-1",
          role: "follower",
          hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
          token: "tok-follower",
          heartbeatIntervalMs: 250,
          viewerCount: 2,
        }),
      });
    }
    return route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "tuner_busy", message: "All tuners are currently busy" },
      }),
    });
  });
  await page.route("**/api/watch/lease-1/leave", (route) => {
    leaveCalled = true;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, leaseId: "lease-1" }),
    });
  });
  await page.route("**/api/watch/lease-1/heartbeat", (route) => {
    heartbeatCallCount += 1;
    if (heartbeatCallCount >= 2) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          leaseId: "lease-1",
          tunerId: "tuner0",
          channelId: "2.1",
          generation: "gen-2",
          role: "controller",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 250,
          viewerCount: 1,
          inGracePeriod: false,
          streamState: "running",
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-1",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "follower",
        hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
        heartbeatIntervalMs: 250,
        viewerCount: 2,
        inGracePeriod: false,
        streamState: "running",
      }),
    });
  });

  await page.goto("/");

  // All tuners busy indicator is shown
  await expect(page.getByText(/All 2 tuners busy/i)).toBeVisible();

  // Join 5.1 as follower
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();

  // Attempt to switch to 11.1 -> 409 busy error, old session stays intact (no leave called)
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WTTW-HD" }).click();
  await expect(page.getByRole("alert")).toContainText(/All tuners are currently busy/i);
  expect(leaveCalled).toBe(false);

  // Heartbeat promotes follower to controller on channel 2.1 with gen-2
  await expect(page.getByRole("heading", { level: 2, name: /2\.1\s+WBBM-HD/i })).toBeVisible();
  await expect(page.getByText(/Controller/i)).toBeVisible();

  const playerEvents = await page.evaluate(
    () => (window as unknown as { __PLAYER_EVENTS__: Array<{ type: string; args: unknown[] }> }).__PLAYER_EVENTS__,
  );
  expect(playerEvents).toContainEqual({
    type: "load",
    args: ["/hls/lease-1/gen-2/master.m3u8", "720p"],
  });
});

test("displays plain-language DRM message when selecting a DRM channel", async ({ page }) => {
  await installMockPlayer(page);
  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );
  await page.route("**/api/watch", (route) =>
    route.fulfill({
      status: 422,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "drm_unsupported", message: "DRM-protected channels are not supported" },
      }),
    }),
  );

  await page.goto("/");
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "DRM-TEST" }).click();
  await expect(page.getByRole("alert")).toContainText(/DRM-protected/i);
});

test("preserves watch session across page reload without calling leave", async ({ page }) => {
  await installMockPlayer(page);

  let leaveCount = 0;
  let heartbeatAuthHeader: string | null = null;

  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );
  await page.route("**/api/watch", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-reload",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-reload/gen-1/master.m3u8",
        token: "tok-reload",
        heartbeatIntervalMs: 30_000,
        viewerCount: 1,
      }),
    }),
  );
  await page.route("**/api/watch/lease-reload/leave", (route) => {
    leaveCount += 1;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, leaseId: "lease-reload" }),
    });
  });
  await page.route("**/api/watch/lease-reload/heartbeat", (route) => {
    heartbeatAuthHeader = route.request().headers()["authorization"] ?? null;
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-reload",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-reload/gen-1/master.m3u8",
        heartbeatIntervalMs: 30_000,
        viewerCount: 1,
        inGracePeriod: false,
        streamState: "running",
      }),
    });
  });

  await page.goto("/");
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();

  await page.reload();

  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();
  expect(leaveCount).toBe(0);
  expect(heartbeatAuthHeader).toBe("Bearer tok-reload");
});

test("clears stale session state on 404 retune and supports active channel retry on playback error", async ({
  page,
}) => {
  await installMockPlayer(page);

  await page.route("**/api/channels", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ...MOCK_CHANNELS,
        guideStatus: "degraded",
        guideError: "Guide upstream timeout",
      }),
    }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );
  await page.route("**/api/watch", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-retry",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-retry/gen-1/master.m3u8",
        token: "tok-retry",
        heartbeatIntervalMs: 30_000,
        viewerCount: 1,
      }),
    }),
  );
  await page.route("**/api/watch/lease-retry/channel", (route) =>
    route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "session_not_found", message: "Session not found" },
      }),
    }),
  );

  await page.goto("/");

  // Guide degraded notice is visible
  await expect(page.getByText(/Guide data degraded/i)).toBeVisible();

  // Tune to 5.1 -> loads once with no redundant setQuality call
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();

  let playerEvents = await page.evaluate(
    () => (window as unknown as { __PLAYER_EVENTS__: Array<{ type: string; args: unknown[] }> }).__PLAYER_EVENTS__,
  );
  expect(playerEvents.filter((e) => e.type === "load")).toHaveLength(1);
  expect(playerEvents.filter((e) => e.type === "setQuality")).toHaveLength(0);

  // Trigger playback error -> Retry button appears and reloads active channel
  await page.evaluate(() => {
    (window as unknown as { __TRIGGER_PLAYER_ERROR__: (m: string) => void }).__TRIGGER_PLAYER_ERROR__(
      "Playback error (fragLoadError).",
    );
  });
  await expect(page.getByRole("alert")).toContainText(/fragLoadError/i);
  await page.getByRole("button", { name: /^Retry$/i }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);

  playerEvents = await page.evaluate(
    () => (window as unknown as { __PLAYER_EVENTS__: Array<{ type: string; args: unknown[] }> }).__PLAYER_EVENTS__,
  );
  expect(playerEvents.filter((e) => e.type === "load")).toHaveLength(2);

  // Trigger playback error again -> clicking active channel in ChannelList retries it
  await page.evaluate(() => {
    (window as unknown as { __TRIGGER_PLAYER_ERROR__: (m: string) => void }).__TRIGGER_PLAYER_ERROR__(
      "Playback error (mediaError).",
    );
  });
  await expect(page.getByRole("alert")).toContainText(/mediaError/i);
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);

  playerEvents = await page.evaluate(
    () => (window as unknown as { __PLAYER_EVENTS__: Array<{ type: string; args: unknown[] }> }).__PLAYER_EVENTS__,
  );
  expect(playerEvents.filter((e) => e.type === "load")).toHaveLength(3);

  // Attempt retune to 2.1 -> 404 clears stale session state & sessionStorage
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WBBM-HD" }).click();
  await expect(page.getByRole("alert")).toContainText(/viewing session ended/i);
  await expect(page.getByRole("button", { name: /Stop watching/i })).toHaveCount(0);

  const stored = await page.evaluate(() => window.sessionStorage.getItem("subcarrier.watchSession"));
  expect(stored).toBeNull();
});

test("stale in-flight heartbeat does not overwrite controller retune", async ({ page }) => {
  await installMockPlayer(page);

  let releaseStaleHeartbeat!: () => void;
  let staleHeartbeatStarted!: () => void;
  const staleStartedPromise = new Promise<void>((resolve) => {
    staleHeartbeatStarted = resolve;
  });
  const staleReleasePromise = new Promise<void>((resolve) => {
    releaseStaleHeartbeat = resolve;
  });
  let hbCount = 0;

  await page.route("**/api/channels", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_CHANNELS) }),
  );
  await page.route("**/api/tuners", (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(MOCK_TUNERS_SHARED) }),
  );
  await page.route("**/api/watch", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-race",
        tunerId: "tuner0",
        channelId: "5.1",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-race/gen-1/master.m3u8",
        token: "tok-race",
        heartbeatIntervalMs: 120,
        viewerCount: 1,
      }),
    }),
  );
  await page.route("**/api/watch/lease-race/heartbeat", async (route) => {
    hbCount += 1;
    if (hbCount === 1) {
      staleHeartbeatStarted();
      await staleReleasePromise;
      try {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            leaseId: "lease-race",
            tunerId: "tuner0",
            channelId: "5.1",
            generation: "gen-1",
            role: "controller",
            hlsUrl: "/hls/lease-race/gen-1/master.m3u8",
            heartbeatIntervalMs: 30_000,
            viewerCount: 1,
            inGracePeriod: false,
            streamState: "running",
          }),
        });
      } catch {
        // Request may already be aborted by AbortController on retune
      }
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-race",
        tunerId: "tuner0",
        channelId: "2.1",
        generation: "gen-2",
        role: "controller",
        hlsUrl: "/hls/lease-race/gen-2/master.m3u8",
        heartbeatIntervalMs: 30_000,
        viewerCount: 1,
        inGracePeriod: false,
        streamState: "running",
      }),
    });
  });
  await page.route("**/api/watch/lease-race/channel", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        leaseId: "lease-race",
        tunerId: "tuner0",
        channelId: "2.1",
        generation: "gen-2",
        role: "controller",
        hlsUrl: "/hls/lease-race/gen-2/master.m3u8",
        heartbeatIntervalMs: 30_000,
        viewerCount: 1,
        inGracePeriod: false,
        streamState: "running",
      }),
    }),
  );

  await page.goto("/");
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WMAQ-HD" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /5\.1\s+WMAQ-HD/i })).toBeVisible();

  // Wait for first heartbeat to be in-flight
  await staleStartedPromise;

  // Retune to 2.1 while first heartbeat is in-flight
  await page.locator('[data-testid="channel-item"]').filter({ hasText: "WBBM-HD" }).click();
  await expect(page.getByRole("heading", { level: 2, name: /2\.1\s+WBBM-HD/i })).toBeVisible();

  // Release the stale heartbeat and confirm UI stays on 2.1
  releaseStaleHeartbeat();
  await page.waitForTimeout(150);
  await expect(page.getByRole("heading", { level: 2, name: /2\.1\s+WBBM-HD/i })).toBeVisible();
});
