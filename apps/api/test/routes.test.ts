import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  createCatalogService,
  type CatalogChannel,
  type CatalogService,
  type CatalogSnapshot,
} from "../src/hdhr/catalog.js";
import type { HdhrDeviceInfo, HdhrTunerStatus } from "../src/hdhr/types.js";
import type { AppRuntime, HdhrStatusClient, StreamManagerLike, TunerBrokerLike } from "../src/runtime.js";
import { TunerBroker, type StreamDriver } from "../src/sessions/index.js";
import type { StreamStatus } from "../src/streaming/index.js";

const SAMPLE_DEVICE: HdhrDeviceInfo = {
  friendlyName: "HDHomeRun FLEX 4K",
  modelNumber: "HDFX-4K",
  firmwareName: "hdhomerun_atsc3",
  firmwareVersion: "20250101",
  deviceId: "10AA22BB",
  tunerCount: 2,
};

const SAMPLE_CHANNELS: CatalogChannel[] = [
  {
    guideNumber: "2.1",
    guideName: "WGBH-HD",
    videoCodec: "MPEG2",
    audioCodec: "AC3",
    hd: true,
    favorite: true,
    drm: false,
    affiliate: "PBS",
    imageUrl: "https://img.hdhomerun.com/channels/US201.png",
    current: {
      startTime: 1_700_000_000,
      endTime: 1_700_003_600,
      title: "NOVA",
      episodeNumber: "S51E01",
      episodeTitle: "Deep Space",
      synopsis: "Exploring distant galaxies.",
      originalAirdate: 1_700_000_000,
      imageUrl: "https://img.hdhomerun.com/titles/nova.jpg",
      filters: ["Science"],
    },
    next: {
      startTime: 1_700_003_600,
      endTime: 1_700_007_200,
      title: "Nature",
      episodeNumber: null,
      episodeTitle: null,
      synopsis: null,
      originalAirdate: null,
      imageUrl: null,
      filters: [],
    },
    programs: [],
  },
  {
    guideNumber: "4.1",
    guideName: "WBZ-HD",
    videoCodec: "MPEG2",
    audioCodec: "AC3",
    hd: true,
    favorite: false,
    drm: false,
    affiliate: "CBS",
    imageUrl: null,
    current: null,
    next: null,
    programs: [],
  },
  {
    guideNumber: "105.1",
    guideName: "DRM-ATSC3",
    videoCodec: "HEVC",
    audioCodec: "AC4",
    hd: true,
    favorite: false,
    drm: true,
    affiliate: "NBC",
    imageUrl: null,
    current: null,
    next: null,
    programs: [],
  },
];

function createFakeRuntime(overrides?: {
  catalog?: Partial<CatalogService>;
  hdhrStatuses?: HdhrTunerStatus[] | (() => Promise<HdhrTunerStatus[]>);
  driver?: StreamDriver;
  tunerIds?: string[];
  maxViewers?: number;
  streamStatuses?: Map<string, StreamStatus>;
  getOccupiedTuners?: () => string[];
  defaultChannelFilter?: "favorites" | "all";
}): {
  runtime: AppRuntime;
  broker: TunerBroker;
  streamStatuses: Map<string, StreamStatus>;
  closeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  const snapshot: CatalogSnapshot = {
    device: SAMPLE_DEVICE,
    channels: SAMPLE_CHANNELS,
    catalogUpdatedAt: 1_700_000_000_000,
    guideUpdatedAt: 1_700_000_000_000,
    guideStatus: "ok",
    guideError: null,
  };

  const catalog: CatalogService = {
    getSnapshot: () => snapshot,
    getCatalog: async () => snapshot,
    refreshCatalog: async () => snapshot,
    refreshCatalogMetadata: async () => snapshot,
    refreshGuide: async () => snapshot,
    ...overrides?.catalog,
  };

  const hdhrStatuses = overrides?.hdhrStatuses;
  const getStatusFn: () => Promise<HdhrTunerStatus[]> =
    typeof hdhrStatuses === "function"
      ? hdhrStatuses
      : async () =>
          hdhrStatuses ?? [
            {
              resource: "tuner0",
              busy: false,
              channelNumber: null,
              channelName: null,
              signalStrengthPercent: null,
              signalQualityPercent: null,
              symbolQualityPercent: null,
            },
            {
              resource: "tuner1",
              busy: false,
              channelNumber: null,
              channelName: null,
              signalStrengthPercent: null,
              signalQualityPercent: null,
              symbolQualityPercent: null,
            },
          ];

  const hdhrClient: HdhrStatusClient = {
    getStatus: getStatusFn,
  };

  const streamStatuses = overrides?.streamStatuses ?? new Map<string, StreamStatus>();
  let genCounter = 1;
  let idCounter = 1;

  const driver: StreamDriver = overrides?.driver ?? {
    async start(req) {
      const generation = `gen-test-${genCounter++}`;
      streamStatuses.set(req.leaseId, {
        leaseId: req.leaseId,
        generationId: generation,
        tunerId: req.tunerId,
        channel: req.channelId,
        transcodeProfile: null,
        state: "running",
        generationDir: `/tmp/fake-hls/${generation}`,
        masterPlaylistPath: `/tmp/fake-hls/${generation}/master.m3u8`,
        variants: [req.quality ?? "720p"],
        pid: 1234,
        startedAtMs: 1_700_000_000_000,
        readyAtMs: 1_700_000_001_000,
        stderrTail: "",
      });
      return { generation };
    },
    async retune(req) {
      const generation = `gen-test-${genCounter++}`;
      streamStatuses.set(req.leaseId, {
        leaseId: req.leaseId,
        generationId: generation,
        tunerId: req.tunerId,
        channel: req.channelId,
        transcodeProfile: null,
        state: "running",
        generationDir: `/tmp/fake-hls/${generation}`,
        masterPlaylistPath: `/tmp/fake-hls/${generation}/master.m3u8`,
        variants: [req.quality ?? "720p"],
        pid: 1235,
        startedAtMs: 1_700_000_002_000,
        readyAtMs: 1_700_000_003_000,
        stderrTail: "",
      });
      return { generation };
    },
    async stop(req) {
      streamStatuses.delete(req.leaseId);
    },
  };

  const broker = new TunerBroker({
    tunerIds: overrides?.tunerIds ?? ["tuner0", "tuner1"],
    driver,
    idleGraceMs: 5_000,
    heartbeatTimeoutMs: 30_000,
    ...(overrides?.maxViewers !== undefined ? { maxViewers: overrides.maxViewers } : {}),
    createId: () => `id-${idCounter++}`,
    createToken: () => `secret-token-${idCounter++}`,
  });

  const streamManager: StreamManagerLike = {
    status: ((leaseId?: string, generationId?: string) => {
      if (leaseId !== undefined) {
        const current = streamStatuses.get(leaseId) ?? null;
        if (generationId !== undefined && current?.generationId !== generationId) {
          return null;
        }
        return current;
      }
      return [...streamStatuses.values()];
    }) as StreamManagerLike["status"],
    ...(overrides?.getOccupiedTuners !== undefined
      ? { getOccupiedTuners: overrides.getOccupiedTuners }
      : {}),
    shutdown: async () => {
      streamStatuses.clear();
    },
  };

  const closeSpy = vi.fn<() => Promise<void>>(async () => {
    broker.dispose();
    await streamManager.shutdown();
  });

  const runtime: AppRuntime = {
    catalog,
    hdhrClient,
    broker: broker as TunerBrokerLike,
    streamManager,
    heartbeatIntervalMs: 15_000,
    defaultChannelFilter: overrides?.defaultChannelFilter ?? "favorites",
    close: closeSpy,
  };

  return { runtime, broker, streamStatuses, closeSpy };
}

describe("Health routes and unconfigured graceful degradation", () => {
  let app: ReturnType<typeof createApp> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("serves GET /api/health/live as 200 and /ready, /channels, /tuners as 503 when unconfigured", async () => {
    app = createApp({ runtime: null });

    const live = await app.inject({ method: "GET", url: "/api/health/live" });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: "ok", service: "subcarrier" });

    const ready = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toMatchObject({
      status: "not_ready",
      service: "subcarrier",
      reason: "unconfigured",
    });

    const channels = await app.inject({ method: "GET", url: "/api/channels" });
    expect(channels.statusCode).toBe(503);
    expect(channels.json()).toMatchObject({
      error: { code: "service_unconfigured" },
    });

    const tuners = await app.inject({ method: "GET", url: "/api/tuners" });
    expect(tuners.statusCode).toBe(503);
    expect(tuners.json()).toMatchObject({
      error: { code: "service_unconfigured" },
    });
  });

  it("serves GET /api/health/ready as 200 using cached snapshot without awaiting guide or upstream", async () => {
    const getCatalogSpy = vi.fn(async () => {
      throw new Error("should not call getCatalog when snapshot already has device");
    });
    const refreshMetadataSpy = vi.fn(async () => {
      throw new Error("should not call refreshCatalogMetadata when snapshot already has device");
    });
    const { runtime } = createFakeRuntime({
      catalog: {
        getCatalog: getCatalogSpy,
        refreshCatalogMetadata: refreshMetadataSpy,
      },
    });
    app = createApp({ runtime });

    const ready = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(ready.statusCode).toBe(200);
    const body = ready.json();
    expect(body).toEqual({
      status: "ready",
      service: "subcarrier",
      device: {
        friendlyName: "HDHomeRun FLEX 4K",
        modelNumber: "HDFX-4K",
        tunerCount: 2,
      },
    });
    expect(getCatalogSpy).not.toHaveBeenCalled();
    expect(refreshMetadataSpy).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain("DeviceAuth");
    expect(JSON.stringify(body)).not.toContain("deviceAuth");
  });

  it("serves GET /api/health/ready as 200 on cold start via refreshCatalogMetadata without waiting on guide", async () => {
    const getGuide = vi.fn(() => new Promise<never>(() => {}));
    const realCatalog = createCatalogService({
      client: {
        discover: async () => SAMPLE_DEVICE,
        getLineup: async () => [],
        getGuide,
        getStatus: async () => [],
      },
    });
    const { runtime } = createFakeRuntime({ catalog: realCatalog });
    app = createApp({ runtime });

    const ready = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({
      status: "ready",
      service: "subcarrier",
      device: {
        friendlyName: "HDHomeRun FLEX 4K",
        modelNumber: "HDFX-4K",
        tunerCount: 2,
      },
    });
    expect(getGuide).not.toHaveBeenCalled();
  });

  it("serves GET /api/health/ready as 503 when cold and upstream device is unreachable", async () => {
    const emptySnapshot: CatalogSnapshot = {
      device: null,
      channels: [],
      catalogUpdatedAt: null,
      guideUpdatedAt: null,
      guideStatus: "unavailable",
      guideError: null,
    };
    const { runtime } = createFakeRuntime({
      catalog: {
        getSnapshot: () => emptySnapshot,
        refreshCatalogMetadata: async () => {
          throw new Error("ETIMEDOUT");
        },
      },
    });
    app = createApp({ runtime });

    const ready = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({
      status: "not_ready",
      service: "subcarrier",
      reason: "upstream_unavailable",
    });
  });
});

describe("GET /api/channels and GET /api/tuners", () => {
  it("does not populate broker tuner IDs from an out-of-range catalog count", async () => {
    const { runtime, broker } = createFakeRuntime({ tunerIds: [] });
    vi.spyOn(runtime.catalog, "getCatalog").mockResolvedValue({
      ...runtime.catalog.getSnapshot(), device: { ...SAMPLE_DEVICE, tunerCount: 33 },
    });
    const candidate = createApp({ runtime });
    try {
      expect((await candidate.inject({ url: "/api/channels" })).statusCode).toBe(200);
      expect(broker.getSnapshot().tunerIds).toEqual([]);
    } finally {
      await candidate.close();
    }
  });

  it("shares one hardware status refresh between ordinary GET and HEAD pollers", async () => {
    let finish!: (value: HdhrTunerStatus[]) => void;
    const reading = new Promise<HdhrTunerStatus[]>((resolve) => { finish = resolve; });
    const status = vi.fn(() => reading);
    const { runtime } = createFakeRuntime({ hdhrStatuses: status });
    const candidate = createApp({ runtime });
    try {
      const responses = Promise.all([
        candidate.inject({ method: "GET", url: "/api/tuners" }),
        candidate.inject({ method: "HEAD", url: "/api/tuners" }),
      ]);
      await vi.waitFor(() => expect(status).toHaveBeenCalled());
      finish([]);
      expect((await responses).map((response) => response.statusCode)).toEqual([200, 200]);
      expect((await candidate.inject({ url: "/api/tuners" })).statusCode).toBe(200);
      expect(status).toHaveBeenCalledTimes(1);
    } finally {
      await candidate.close();
    }
  });

  it("does not poll the hardware for a cross-site tuner status read", async () => {
    const status = vi.fn(async () => []);
    const { runtime } = createFakeRuntime({ hdhrStatuses: status });
    const candidate = createApp({ runtime });
    try {
      const result = await candidate.inject({ url: "/api/tuners", headers: { "sec-fetch-site": "cross-site" } });
      expect(result.statusCode).toBe(403);
      expect(status).not.toHaveBeenCalled();
    } finally {
      await candidate.close();
    }
  });

  it("reuses tuner status failures for one second, then recovers and expires successful refreshes", async () => {
    let now = 10_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const status = vi.fn<() => Promise<HdhrTunerStatus[]>>();
    status
      .mockRejectedValueOnce(new Error("first status refresh failed"))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          resource: "tuner0",
          busy: true,
          channelNumber: "2.1",
          channelName: "WGBH-HD",
          signalStrengthPercent: 95,
          signalQualityPercent: 100,
          symbolQualityPercent: 100,
        },
      ]);
    const { runtime } = createFakeRuntime({ hdhrStatuses: status });
    const candidate = createApp({ runtime });
    try {
      const initialFailure = await candidate.inject({ method: "GET", url: "/api/tuners" });
      expect(initialFailure.statusCode).toBe(503);
      expect(status).toHaveBeenCalledTimes(1);

      now += 999;
      const cachedFailure = await candidate.inject({ method: "HEAD", url: "/api/tuners" });
      expect(cachedFailure.statusCode).toBe(503);
      expect(status).toHaveBeenCalledTimes(1);

      now += 1;
      const recovered = await candidate.inject({ method: "GET", url: "/api/tuners" });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json().tuners[0]).toMatchObject({ tunerId: "tuner0", state: "idle" });
      expect(status).toHaveBeenCalledTimes(2);

      now += 999;
      const cachedSuccess = await candidate.inject({ method: "HEAD", url: "/api/tuners" });
      expect(cachedSuccess.statusCode).toBe(200);
      expect(status).toHaveBeenCalledTimes(2);

      now += 1;
      const refreshed = await candidate.inject({ method: "GET", url: "/api/tuners" });
      expect(refreshed.statusCode).toBe(200);
      expect(refreshed.json().tuners[0]).toMatchObject({
        tunerId: "tuner0",
        state: "external",
        channelId: "2.1",
        channelName: "WGBH-HD",
      });
      expect(status).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
      await candidate.close();
    }
  });
  let app: ReturnType<typeof createApp> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("returns safe catalog snapshot with current/next programs and server-defined favorites", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/channels" });
    expect(response.statusCode).toBe(200);
    const body = response.json();

    expect(body.device).toEqual(SAMPLE_DEVICE);
    expect(body.defaultChannelFilter).toBe("favorites");
    expect(body.guideStatus).toBe("ok");
    expect(body.channels).toHaveLength(3);
    expect(body.channels[0]).toMatchObject({
      channelId: "2.1",
      guideNumber: "2.1",
      guideName: "WGBH-HD",
      affiliate: "PBS",
      favorite: true,
      drm: false,
      current: { title: "NOVA" },
      next: { title: "Nature" },
    });
    expect(body.channels[0]).not.toHaveProperty("programs");
    expect(body.channels[0]).not.toHaveProperty("streamUrl");
    expect(body.channels[0]).not.toHaveProperty("url");
    expect(body.channels[2]).toMatchObject({
      channelId: "105.1",
      drm: true,
      favorite: false,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("DeviceAuth");
    expect(serialized).not.toContain("deviceAuth");
    expect(serialized).not.toContain(":5004");
  });

  it("exposes configured defaultChannelFilter on GET /api/channels", async () => {
    const { runtime } = createFakeRuntime({ defaultChannelFilter: "all" });
    app = createApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/channels" });
    expect(response.statusCode).toBe(200);
    expect(response.json().defaultChannelFilter).toBe("all");
  });

  it("maps catalog upstream errors to 503", async () => {
    const { runtime } = createFakeRuntime({
      catalog: {
        getCatalog: async () => {
          throw new Error("HDHR unreachable");
        },
      },
    });
    app = createApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/channels" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: "upstream_unavailable" },
    });
  });

  it("returns sanitized tuner occupancy combining broker leases and hardware status without viewer IDs or tokens", async () => {
    const { runtime, broker } = createFakeRuntime({
      hdhrStatuses: [
        {
          resource: "tuner0",
          busy: true,
          channelNumber: "2.1",
          channelName: "WGBH-HD",
          signalStrengthPercent: 95,
          signalQualityPercent: 100,
          symbolQualityPercent: 100,
        },
        {
          resource: "tuner1",
          busy: true,
          channelNumber: "7.1",
          channelName: "WHDH",
          signalStrengthPercent: 80,
          signalQualityPercent: 90,
          symbolQualityPercent: 100,
        },
      ],
    });

    const tune = await broker.tune({ channelId: "2.1" });
    expect(tune.ok).toBe(true);
    const tune2 = await broker.tune({ channelId: "2.1" });
    expect(tune2.ok).toBe(true);

    app = createApp({ runtime });
    const response = await app.inject({ method: "GET", url: "/api/tuners" });
    expect(response.statusCode).toBe(200);
    const body = response.json();

    expect(body.summary).toEqual({
      total: 2,
      idle: 0,
      leased: 1,
      grace: 0,
      external: 1,
    });
    expect(body.tuners).toEqual([
      {
        tunerId: "tuner0",
        state: "leased",
        channelId: "2.1",
        channelName: "WGBH-HD",
        viewerCount: 2,
        quality: "720p",
        signalStrengthPercent: 95,
        signalQualityPercent: 100,
        symbolQualityPercent: 100,
      },
      {
        tunerId: "tuner1",
        state: "external",
        channelId: "7.1",
        channelName: "WHDH",
        viewerCount: 0,
        quality: null,
        signalStrengthPercent: 80,
        signalQualityPercent: 90,
        symbolQualityPercent: 100,
      },
    ]);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("leaseId");
    expect(serialized).not.toContain("generation");
    if (tune.ok) {
      expect(serialized).not.toContain(tune.session.leaseId);
      expect(serialized).not.toContain(tune.session.generation);
    }
    expect(serialized).not.toContain("viewerIds");
    expect(serialized).not.toContain("controllerViewerId");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("TargetIP");
  });

  it("reports manager-occupied tuners with no broker lease and idle HDHR hardware as external", async () => {
    const { runtime } = createFakeRuntime({
      tunerIds: ["tuner0"],
      hdhrStatuses: [
        {
          resource: "tuner0",
          busy: false,
          channelNumber: null,
          channelName: null,
          signalStrengthPercent: 85,
          signalQualityPercent: 95,
          symbolQualityPercent: 100,
        },
      ],
      getOccupiedTuners: () => ["tuner0"],
    });

    app = createApp({ runtime });
    const response = await app.inject({ method: "GET", url: "/api/tuners" });
    expect(response.statusCode).toBe(200);
    const body = response.json();

    expect(body.summary).toEqual({
      total: 1,
      idle: 0,
      leased: 0,
      grace: 0,
      external: 1,
    });
    expect(body.tuners).toEqual([
      {
        tunerId: "tuner0",
        state: "external",
        channelId: null,
        channelName: null,
        viewerCount: 0,
        quality: null,
        signalStrengthPercent: 85,
        signalQualityPercent: 95,
        symbolQualityPercent: 100,
      },
    ]);

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("leaseId");
    expect(serialized).not.toContain("generation");
    expect(serialized).not.toContain("viewerIds");
    expect(serialized).not.toContain("controllerViewerId");
    expect(serialized).not.toContain("secret-token");
  });

  it("maps tuner status upstream errors to 503", async () => {
    const { runtime } = createFakeRuntime({
      hdhrStatuses: async () => {
        throw new Error("status failed");
      },
    });
    app = createApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/tuners" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: "upstream_unavailable" },
    });
  });
});

describe("Watch session lifecycle routes (watch, heartbeat, leave)", () => {
  let app: ReturnType<typeof createApp> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("reserves the final viewer slot for an authenticated replacement without leaving the original session", async () => {
    const { runtime, broker } = createFakeRuntime({ maxViewers: 3 });
    app = createApp({ runtime });
    const watch = (channelId: string, replacementLeaseId?: string, token?: string) => app!.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: { channelId, ...(replacementLeaseId ? { replacementLeaseId } : {}) },
    });
    expect((await watch("2.1")).statusCode).toBe(200);
    const followerResponse = await watch("2.1");
    expect(followerResponse.statusCode).toBe(200);
    const follower = followerResponse.json();
    expect(follower.role).toBe("follower");
    expect((await watch("4.1")).statusCode).toBe(429);
    expect((await watch("4.1", follower.leaseId)).statusCode).toBe(401);
    expect((await watch("4.1", "previous-lease", follower.token)).statusCode).toBe(404);
    const switched = await watch("4.1", follower.leaseId, follower.token);
    expect(switched.statusCode).toBe(200);
    expect(switched.json()).toMatchObject({ channelId: "4.1", role: "controller" });
    expect(broker.getSession(follower.token)?.leaseId).toBe(follower.leaseId);
    expect((await watch("4.1", follower.leaseId, follower.token)).statusCode).toBe(429);
    expect(broker.getSnapshot().leases.flatMap((lease) => lease.viewerIds)).toHaveLength(3);
  });

  it("starts a watch session on POST /api/watch, returns token and hlsUrl without viewerId, and joins second tab as follower", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const res1 = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });

    expect(res1.statusCode).toBe(200);
    const body1 = res1.json();
    expect(body1).toMatchObject({
      tunerId: "tuner0",
      channelId: "2.1",
      role: "controller",
      heartbeatIntervalMs: 15_000,
      viewerCount: 1,
    });
    expect(body1.leaseId).toBeTruthy();
    expect(body1.generation).toMatch(/^gen-test-/);
    expect(body1.token).toBeTruthy();
    expect(body1.hlsUrl).toBe(`/hls/${body1.leaseId}/${body1.generation}/master.m3u8`);
    expect(body1).not.toHaveProperty("viewerId");
    expect(body1).not.toHaveProperty("viewerToken");

    const res2 = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });

    expect(res2.statusCode).toBe(200);
    const body2 = res2.json();
    expect(body2.role).toBe("follower");
    expect(body2.leaseId).toBe(body1.leaseId);
    expect(body2.generation).toBe(body1.generation);
    expect(body2.token).not.toBe(body1.token);
    expect(body2.viewerCount).toBe(2);
  });

  it("validates channel against catalog before tuning: 404 for unknown, 422 for DRM, 400 for malformed body", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const missing = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "99.1" },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "channel_not_found" } });

    const drm = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "105.1" },
    });
    expect(drm.statusCode).toBe(422);
    expect(drm.json()).toMatchObject({ error: { code: "drm_unsupported" } });

    const invalidChannel = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "../etc/passwd" },
    });
    expect(invalidChannel.statusCode).toBe(400);
    expect(invalidChannel.json()).toMatchObject({ error: { code: "invalid_request" } });

    const extraField = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1", unexpected: true },
    });
    expect(extraField.statusCode).toBe(400);

    const oversized = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ channelId: "2.1", pad: "a".repeat(20_000) }),
    });
    expect(oversized.statusCode).toBe(413);
  });

  it("maps broker tune errors: busy -> 409, unavailable -> 503, stream_error -> 502", async () => {
    const { runtime: busyRuntime } = createFakeRuntime({ tunerIds: [] });
    app = createApp({ runtime: busyRuntime });
    // Prevent auto-sync from populating tuners by returning device: null in snapshot?
    // Actually tunerIds is empty and device.tunerCount is 2, so test with 1 tuner occupied by external:
    await app.close();

    const { runtime: rtBusy, broker: busyBroker } = createFakeRuntime({
      tunerIds: ["tuner0"],
    });
    busyBroker.setExternalOccupiedTuners(["tuner0"]);
    app = createApp({ runtime: rtBusy });
    const busyRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    expect(busyRes.statusCode).toBe(409);
    expect(busyRes.json()).toMatchObject({ error: { code: "tuner_busy" } });
    await app.close();

    const { runtime: rtStreamErr } = createFakeRuntime({
      driver: {
        async start() {
          throw new Error("ffmpeg exited");
        },
        async retune() {
          throw new Error("ffmpeg exited");
        },
        async stop() {},
      },
    });
    app = createApp({ runtime: rtStreamErr });
    const errRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    expect(errRes.statusCode).toBe(502);
    expect(errRes.json()).toMatchObject({ error: { code: "stream_error" } });
    await app.close();

    const { runtime: rtUnavailable } = createFakeRuntime();
    vi.spyOn(rtUnavailable.broker, "tune").mockResolvedValue({
      ok: false,
      reason: "unavailable",
    });
    app = createApp({ runtime: rtUnavailable });
    const unavailRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    expect(unavailRes.statusCode).toBe(503);
    expect(unavailRes.json()).toMatchObject({ error: { code: "tuner_unavailable" } });
  });

  it("handles POST /api/watch/:leaseId/heartbeat with Bearer auth and returns rich lease state + hlsUrl", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const watchRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    const session = watchRes.json();

    // Missing Bearer token -> 401
    const noAuth = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: { "content-type": "application/json" },
      payload: {},
    });
    expect(noAuth.statusCode).toBe(401);

    // Mismatched leaseId -> 404
    const wrongLease = await app.inject({
      method: "POST",
      url: "/api/watch/wrong-lease/heartbeat",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      payload: {},
    });
    expect(wrongLease.statusCode).toBe(404);

    // Valid heartbeat -> 200 rich state
    const hb = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      payload: {},
    });
    expect(hb.statusCode).toBe(200);
    const hbBody = hb.json();
    expect(hbBody).toEqual({
      leaseId: session.leaseId,
      tunerId: "tuner0",
      channelId: "2.1",
      quality: "720p",
      generation: session.generation,
      role: "controller",
      hlsUrl: `/hls/${session.leaseId}/${session.generation}/master.m3u8`,
      heartbeatIntervalMs: 15_000,
      viewerCount: 1,
      inGracePeriod: false,
      streamState: "running",
    });
    expect(hbBody).not.toHaveProperty("viewerId");
    expect(hbBody).not.toHaveProperty("token");
  });

  it("handles POST /api/watch/:leaseId/leave with Bearer auth and invalidates subsequent heartbeats", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const watchRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    const session = watchRes.json();

    const leaveRes = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/leave`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      payload: {},
    });
    expect(leaveRes.statusCode).toBe(200);
    expect(leaveRes.json()).toEqual({ ok: true, leaseId: session.leaseId });

    const hbAfterLeave = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.token}`,
      },
      payload: {},
    });
    expect(hbAfterLeave.statusCode).toBe(404);
  });
});

describe("Controller-only watch mutations (channel and quality)", () => {
  let app: ReturnType<typeof createApp> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("allows controller to retune via POST /api/watch/:leaseId/channel and rejects follower with 403", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const ctrl = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1" },
      })
    ).json();

    const follower = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1" },
      })
    ).json();

    // Follower rejected with 403
    const followerAttempt = await app.inject({
      method: "POST",
      url: `/api/watch/${follower.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${follower.token}`,
      },
      payload: { channelId: "4.1" },
    });
    expect(followerAttempt.statusCode).toBe(403);
    expect(followerAttempt.json()).toMatchObject({ error: { code: "forbidden" } });

    // Controller changing to DRM channel rejected with 422
    const drmAttempt = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "105.1" },
    });
    expect(drmAttempt.statusCode).toBe(422);

    // Controller changing to valid channel succeeds with new generation and hlsUrl
    const retune = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "4.1" },
    });
    expect(retune.statusCode).toBe(200);
    const body = retune.json();
    expect(body.leaseId).toBe(ctrl.leaseId);
    expect(body.channelId).toBe("4.1");
    expect(body.generation).not.toBe(ctrl.generation);
    expect(body.hlsUrl).toBe(`/hls/${ctrl.leaseId}/${body.generation}/master.m3u8`);
    expect(body.role).toBe("controller");
    expect(body).not.toHaveProperty("viewerId");
  });

  it("forwards valid quality overrides on POST /api/watch/:leaseId/channel and rejects invalid quality without stopping the stream", async () => {
    let genCounter = 1;
    const retuneSpy = vi.fn(async () => ({ generation: `gen-custom-${genCounter++}` }));
    const stopSpy = vi.fn(async () => {});
    const { runtime } = createFakeRuntime({
      driver: {
        start: vi.fn(async () => ({ generation: `gen-custom-${genCounter++}` })),
        retune: retuneSpy,
        stop: stopSpy,
      },
    });
    app = createApp({ runtime });

    const ctrl = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1", quality: "720p" },
      })
    ).json();

    // Invalid quality override is rejected with 400 and does not stop or retune the active stream
    const invalidAttempt = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "4.1", quality: "mobile" },
    });
    expect(invalidAttempt.statusCode).toBe(400);
    expect(retuneSpy).not.toHaveBeenCalled();
    expect(stopSpy).not.toHaveBeenCalled();

    const hbAfterInvalid = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/heartbeat`,
      headers: { authorization: `Bearer ${ctrl.token}` },
    });
    expect(hbAfterInvalid.statusCode).toBe(200);
    expect(hbAfterInvalid.json()).toMatchObject({
      channelId: "2.1",
      quality: "720p",
      generation: ctrl.generation,
    });

    // Valid quality override reaches driver.retune and updates the returned session
    const validOverride = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "4.1", quality: "360p" },
    });
    expect(validOverride.statusCode).toBe(200);
    const updated = validOverride.json();
    expect(updated).toMatchObject({
      leaseId: ctrl.leaseId,
      channelId: "4.1",
      quality: "360p",
    });
    expect(updated.generation).not.toBe(ctrl.generation);
    expect(retuneSpy).toHaveBeenCalledTimes(1);
    expect(retuneSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        leaseId: ctrl.leaseId,
        channelId: "4.1",
        quality: "360p",
      }),
    );

    // Same-channel controller POST with a different quality retunes to the requested quality
    const sameChannelOverride = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "4.1", quality: "540p" },
    });
    expect(sameChannelOverride.statusCode).toBe(200);
    const sameChannelBody = sameChannelOverride.json();
    expect(sameChannelBody).toMatchObject({
      leaseId: ctrl.leaseId,
      channelId: "4.1",
      quality: "540p",
      role: "controller",
    });
    expect(sameChannelBody.generation).not.toBe(updated.generation);
    expect(retuneSpy).toHaveBeenCalledTimes(2);
    expect(retuneSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        leaseId: ctrl.leaseId,
        channelId: "4.1",
        quality: "540p",
        previousGeneration: updated.generation,
      }),
    );
  });

  it("allows controller to change quality via POST /api/watch/:leaseId/quality and rejects follower with 403", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const ctrl = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1" },
      })
    ).json();

    const follower = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1" },
      })
    ).json();

    const followerAttempt = await app.inject({
      method: "POST",
      url: `/api/watch/${follower.leaseId}/quality`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${follower.token}`,
      },
      payload: { quality: "540p" },
    });
    expect(followerAttempt.statusCode).toBe(403);

    const invalidQuality = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/quality`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { quality: "mobile" },
    });
    expect(invalidQuality.statusCode).toBe(400);

    const noopSameQuality = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/quality`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { quality: "720p" },
    });
    expect(noopSameQuality.statusCode).toBe(200);
    expect(noopSameQuality.json().generation).toBe(ctrl.generation);

    const ok = await app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/quality`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { quality: "360p" },
    });
    expect(ok.statusCode).toBe(200);
    const body = ok.json();
    expect(body.quality).toBe("360p");
    expect(body.generation).not.toBe(ctrl.generation);
    expect(body.hlsUrl).toBe(`/hls/${ctrl.leaseId}/${body.generation}/master.m3u8`);
  });

  it("passes expectedLeaseId and controllerOnly into broker mutations to prevent TOCTOU races", async () => {
    let resolveCatalog!: () => void;
    let delayCatalog = false;
    const { runtime, broker } = createFakeRuntime();
    const origGetCatalog = runtime.catalog.getCatalog;
    runtime.catalog.getCatalog = async () => {
      if (delayCatalog) {
        await new Promise<void>((resolve) => {
          resolveCatalog = resolve;
        });
      }
      return origGetCatalog();
    };
    app = createApp({ runtime });

    const ctrl = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "2.1" },
      })
    ).json();
    const other = (
      await app.inject({
        method: "POST",
        url: "/api/watch",
        headers: { "content-type": "application/json" },
        payload: { channelId: "4.1" },
      })
    ).json();

    // Start a channel change that pauses during catalog validation
    delayCatalog = true;
    const inFlightChange = app.inject({
      method: "POST",
      url: `/api/watch/${ctrl.leaseId}/channel`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctrl.token}`,
      },
      payload: { channelId: "4.1" },
    });

    await vi.waitFor(() => {
      expect(resolveCatalog).toBeDefined();
    });

    // While catalog validation is in flight, ctrl switches to other's lease (4.1)
    const moved = await broker.changeChannel(ctrl.token, "4.1");
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.session.leaseId).toBe(other.leaseId);
    }

    // Resume the stale request targeting ctrl.leaseId -> broker must reject with 404
    delayCatalog = false;
    resolveCatalog();
    const staleRes = await inFlightChange;
    expect(staleRes.statusCode).toBe(404);
  });
});

describe("CSRF, Origin/Host same-origin, JSON content-type, and reverse proxy trust", () => {
  let app: ReturnType<typeof createApp> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("rejects non-JSON Content-Type on mutating API routes with 415", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const res = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: {
        "content-type": "text/plain",
        host: "localhost:8080",
        origin: "http://localhost:8080",
      },
      payload: JSON.stringify({ channelId: "2.1" }),
    });
    expect(res.statusCode).toBe(415);
  });

  it("only serves configured DNS names, localhost, or a literal IP", async () => {
    app = createApp({ allowedHosts: "screen.home.test" });
    for (const host of ["screen.home.test:8080", "localhost:8080", "192.168.10.20:8080", "[fd00::1]:8080"]) {
      expect((await app.inject({ url: "/api/health", headers: { host } })).statusCode).toBe(200);
    }
    const other = await app.inject({ url: "/api/health", headers: { host: "other.home.test" } });
    expect(other.statusCode).toBe(403);
    expect(other.json()).toMatchObject({ error: { code: "host_not_allowed" } });
  });

  it("rejects malformed or wildcard hostname configuration", () => {
    for (const allowedHosts of ["*.home.test", "https://screen.home.test", "screen.home.test:8080", "screen.home.test,,other.home.test"]) {
      expect(() => createApp({ allowedHosts })).toThrow(/ALLOWED_HOSTS/);
    }
  });

  it("uses the direct authority by default for a private-network peer", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime, allowedHosts: "screen.home.test" });
    const response = await app.inject({
      url: "/api/channels",
      remoteAddress: "172.18.0.1",
      headers: {
        host: "screen.home.test:8080",
        origin: "http://screen.home.test:8080",
        "x-forwarded-host": "edge.home.test",
        "x-forwarded-proto": "https",
      },
    });
    expect(response.statusCode).toBe(200);
  });

  it("rejects cross-origin Origin or Sec-Fetch-Site: cross-site with 403", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime, allowedHosts: "subcarrier.tail1234.ts.net" });

    const badOrigin = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: {
        "content-type": "application/json",
        host: "subcarrier.tail1234.ts.net",
        origin: "https://evil.example.com",
      },
      payload: { channelId: "2.1" },
    });
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.json()).toMatchObject({ error: { code: "csrf_rejected" } });

    const crossSite = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: {
        "content-type": "application/json",
        host: "subcarrier.tail1234.ts.net",
        "sec-fetch-site": "cross-site",
      },
      payload: { channelId: "2.1" },
    });
    expect(crossSite.statusCode).toBe(403);
    expect(crossSite.json()).toMatchObject({ error: { code: "csrf_rejected" } });
  });

  it("allows same-origin Tailscale MagicDNS Origin/Host headers with matching scheme", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime, trustProxy: "loopback", allowedHosts: "subcarrier.tail1234.ts.net" });

    const okHttps = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json; charset=utf-8",
        host: "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
        "sec-fetch-site": "same-origin",
      },
      payload: { channelId: "2.1" },
    });
    expect(okHttps.statusCode).toBe(200);

    const okHttp = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: {
        "content-type": "application/json; charset=utf-8",
        host: "subcarrier.tail1234.ts.net",
        origin: "http://subcarrier.tail1234.ts.net",
        "sec-fetch-site": "same-origin",
      },
      payload: { channelId: "2.1" },
    });
    expect(okHttp.statusCode).toBe(200);
  });

  it("rejects scheme mismatch between Origin and request protocol with 403", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime, trustProxy: "loopback", allowedHosts: "subcarrier.tail1234.ts.net" });

    // Direct HTTP request with https:// Origin -> scheme mismatch -> 403
    const httpWithHttpsOrigin = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json",
        host: "subcarrier.tail1234.ts.net",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(httpWithHttpsOrigin.statusCode).toBe(403);
    expect(httpWithHttpsOrigin.json()).toMatchObject({ error: { code: "csrf_rejected" } });

    // Trusted HTTPS proxied request with http:// Origin -> scheme mismatch -> 403
    const httpsWithHttpOrigin = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json",
        host: "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "http://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(httpsWithHttpOrigin.statusCode).toBe(403);
    expect(httpsWithHttpOrigin.json()).toMatchObject({ error: { code: "csrf_rejected" } });
  });

  it("honors X-Forwarded-Host/Proto only for peers matching trustProxy scope and rejects spoofed headers", async () => {
    const { runtime: rtUntrusted } = createFakeRuntime();
    app = createApp({ runtime: rtUntrusted, trustProxy: false });

    const rejectedWhenDisabled = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(rejectedWhenDisabled.statusCode).toBe(403);
    await app.close();

    // Scoped trustProxy: "loopback" must reject spoofed XFH/XFP from a non-loopback peer
    const { runtime: rtScoped } = createFakeRuntime();
    app = createApp({ runtime: rtScoped, trustProxy: "loopback", allowedHosts: "subcarrier.tail1234.ts.net" });

    const spoofedFromUntrustedPeer = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "203.0.113.50",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(spoofedFromUntrustedPeer.statusCode).toBe(403);
    expect(spoofedFromUntrustedPeer.json()).toMatchObject({ error: { code: "csrf_rejected" } });

    const rejectedDockerBridgeWhenLoopbackOnly = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "172.18.0.1",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(rejectedDockerBridgeWhenLoopbackOnly.statusCode).toBe(403);
    expect(rejectedDockerBridgeWhenLoopbackOnly.json()).toMatchObject({
      error: { code: "csrf_rejected" },
    });

    const acceptedFromTrustedPeer = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(acceptedFromTrustedPeer.statusCode).toBe(200);
    await app.close();

    // Docker Compose + host-loopback Tailscale Serve default: "loopback,uniquelocal"
    // trusts loopback and RFC1918/ULA bridge peers while rejecting non-private peers
    const { runtime: rtBridge } = createFakeRuntime();
    app = createApp({ runtime: rtBridge, trustProxy: "loopback,uniquelocal", allowedHosts: "subcarrier.tail1234.ts.net" });

    const acceptedFromDockerBridge = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "172.18.0.1",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(acceptedFromDockerBridge.statusCode).toBe(200);

    const acceptedFromLoopbackWithBridgeTrust = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "127.0.0.1",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(acceptedFromLoopbackWithBridgeTrust.statusCode).toBe(200);

    const rejectedPublicPeerWithBridgeTrust = await app.inject({
      method: "POST",
      url: "/api/watch",
      remoteAddress: "203.0.113.50",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(rejectedPublicPeerWithBridgeTrust.statusCode).toBe(403);
    expect(rejectedPublicPeerWithBridgeTrust.json()).toMatchObject({
      error: { code: "csrf_rejected" },
    });
    await app.close();

    // Unscoped trustProxy: true accepts forwarded host + proto
    const { runtime: rtTrue } = createFakeRuntime();
    app = createApp({ runtime: rtTrue, trustProxy: true, allowedHosts: "subcarrier.tail1234.ts.net" });

    const acceptedWithTrustTrue = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:8080",
        "x-forwarded-host": "subcarrier.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://subcarrier.tail1234.ts.net",
      },
      payload: { channelId: "2.1" },
    });
    expect(acceptedWithTrustTrue.statusCode).toBe(200);
  });

  it("allows bodyless heartbeat and leave without Content-Type while preserving CSRF and non-JSON rejections", async () => {
    const { runtime } = createFakeRuntime();
    app = createApp({ runtime });

    const watchRes = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });
    const session = watchRes.json();

    // Bodyless heartbeat without Content-Type -> 200
    const hbBodyless = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: {
        authorization: `Bearer ${session.token}`,
        host: "localhost:8080",
        origin: "http://localhost:8080",
      },
    });
    expect(hbBodyless.statusCode).toBe(200);

    // Heartbeat with non-JSON Content-Type -> still 415
    const hbTextPlain = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: {
        "content-type": "text/plain",
        authorization: `Bearer ${session.token}`,
      },
      payload: "hi",
    });
    expect(hbTextPlain.statusCode).toBe(415);

    // Bodyless heartbeat with cross-origin Origin -> still 403
    const hbCrossOrigin = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/heartbeat`,
      headers: {
        authorization: `Bearer ${session.token}`,
        host: "localhost:8080",
        origin: "http://evil.example.com",
      },
    });
    expect(hbCrossOrigin.statusCode).toBe(403);

    // Non-empty-body route POST /api/watch without Content-Type -> still 415
    const watchNoCt = await app.inject({
      method: "POST",
      url: "/api/watch",
    });
    expect(watchNoCt.statusCode).toBe(415);

    // Bodyless leave without Content-Type -> 200
    const leaveBodyless = await app.inject({
      method: "POST",
      url: `/api/watch/${session.leaseId}/leave`,
      headers: {
        authorization: `Bearer ${session.token}`,
        host: "localhost:8080",
        origin: "http://localhost:8080",
      },
    });
    expect(leaveBodyless.statusCode).toBe(200);
    expect(leaveBodyless.json()).toEqual({ ok: true, leaseId: session.leaseId });
  });
});
