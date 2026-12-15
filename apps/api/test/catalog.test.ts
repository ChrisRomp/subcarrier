import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createCatalogService } from "../src/hdhr/catalog.js";
import { createHdhrClient, HdhrClientError, type HdhrClient } from "../src/hdhr/client.js";

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), "utf8")) as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFixtureClient(options: {
  clock: () => number;
  includeDeviceAuth?: boolean;
  failGuide?: boolean;
  failLineup?: boolean;
}) {
  const rawDiscoverBase = loadFixture<Record<string, unknown>>("discover.json");
  const rawLineup = loadFixture<unknown[]>("lineup.json");
  const rawGuide = loadFixture<unknown[]>("guide.json");
  const rawStatus = loadFixture<unknown[]>("status.json");

  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url === "http://hdhr.example.test/discover.json") {
      return jsonResponse(
        options.includeDeviceAuth === false
          ? rawDiscoverBase
          : { ...rawDiscoverBase, DeviceAuth: "ephemeral-catalog-token" },
      );
    }
    if (url === "http://hdhr.example.test/lineup.json") {
      if (options.failLineup) {
        return new Response("Unavailable", { status: 503 });
      }
      return jsonResponse(rawLineup);
    }
    if (url === "http://hdhr.example.test/status.json") {
      return jsonResponse(rawStatus);
    }
    if (url.startsWith("https://api.hdhomerun.com/api/guide?")) {
      if (options.failGuide) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return jsonResponse(rawGuide);
    }
    return new Response("Not Found", { status: 404 });
  });

  const client = createHdhrClient({
    baseUrl: "http://hdhr.example.test",
    apiBaseUrl: "https://api.hdhomerun.com",
    fetch: fetchMock,
    clock: options.clock,
    timeoutMs: 1_000,
  });

  return { client, fetchMock };
}

describe("CatalogService", () => {
  it("returns safe empty defaults before any refresh", () => {
    const { client } = createFixtureClient({ clock: () => 1765758600 * 1_000 });
    const service = createCatalogService({ client });

    expect(service.getSnapshot()).toEqual({
      device: null,
      channels: [],
      catalogUpdatedAt: null,
      guideUpdatedAt: null,
      guideStatus: "unavailable",
      guideError: null,
    });
  });

  it("joins lineup with guide by channel number, applies favoriteChannels CSV, and advances current+next by clock without refetching", async () => {
    let nowMs = 1765758600 * 1_000;
    const { client, fetchMock } = createFixtureClient({ clock: () => nowMs });

    const service = createCatalogService({
      client,
      clock: () => nowMs,
      favoriteChannels: ["7.1"],
      lineupRefreshIntervalMs: 300_000,
      guideRefreshIntervalMs: 900_000,
    });

    const first = await service.getCatalog();

    expect(first.device?.friendlyName).toBe("HDHomeRun FLEX 4K");
    expect(first.guideStatus).toBe("ok");
    expect(first.guideError).toBeNull();
    expect(first.catalogUpdatedAt).toBe(nowMs);
    expect(first.guideUpdatedAt).toBe(nowMs);
    expect(first.channels).toHaveLength(3);

    const ch4 = first.channels.find((ch) => ch.guideNumber === "4.1");
    expect(ch4).toMatchObject({
      guideNumber: "4.1",
      guideName: "WEXA-HD",
      favorite: true,
      affiliate: "EXA",
      imageUrl: "https://img.hdhomerun.com/channels/US10001.png",
    });
    expect(ch4?.current?.title).toBe("Evening News");
    expect(ch4?.next?.title).toBe("Prime Documentary");

    const ch7 = first.channels.find((ch) => ch.guideNumber === "7.1");
    expect(ch7).toMatchObject({
      guideNumber: "7.1",
      favorite: true,
      affiliate: "EXB",
      imageUrl: null,
    });
    expect(ch7?.current).toBeNull();
    expect(ch7?.next?.title).toBe("Late Drama");

    const ch11 = first.channels.find((ch) => ch.guideNumber === "11.2");
    expect(ch11).toMatchObject({
      guideNumber: "11.2",
      favorite: false,
      affiliate: null,
      imageUrl: null,
      current: null,
      next: null,
      programs: [],
    });

    const callsAfterFirst = fetchMock.mock.calls.length;

    // Advance clock inside Prime Documentary / Late Drama (1765761000s),
    // while keeping both caches fresh by using a long TTL.
    const longTtlService = createCatalogService({
      client,
      clock: () => nowMs,
      favoriteChannels: ["7.1"],
      lineupRefreshIntervalMs: 3_600_000,
      guideRefreshIntervalMs: 3_600_000,
    });
    fetchMock.mockClear();
    await longTtlService.getCatalog();
    const callsInitial = fetchMock.mock.calls.length;
    expect(callsAfterFirst).toBe(callsInitial);

    nowMs = 1765761000 * 1_000;
    const second = await longTtlService.getCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(callsInitial);

    expect(second.channels.find((ch) => ch.guideNumber === "4.1")?.current?.title).toBe(
      "Prime Documentary",
    );
    expect(second.channels.find((ch) => ch.guideNumber === "4.1")?.next).toBeNull();
    expect(second.channels.find((ch) => ch.guideNumber === "7.1")?.current?.title).toBe(
      "Late Drama",
    );
  });

  it("refreshes guide independently when guide TTL expires", async () => {
    let nowMs = 1765758600 * 1_000;
    const discover = vi.fn(async () => ({
      friendlyName: "HDHomeRun FLEX 4K",
      modelNumber: "HDFX-4K",
      firmwareName: "hdhomerun_dvr_atsc3",
      firmwareVersion: "20260101",
      deviceId: "10A0B0C0",
      tunerCount: 4,
    }));
    const getLineup = vi.fn(async () => [
      {
        guideNumber: "4.1",
        guideName: "WEXA-HD",
        videoCodec: "MPEG2",
        audioCodec: "AC3",
        hd: true,
        favorite: false,
        drm: false,
      },
    ]);
    const getGuide = vi.fn(async () => []);
    const getStatus = vi.fn(async () => []);
    const client: HdhrClient = { discover, getLineup, getGuide, getStatus };

    const service = createCatalogService({
      client,
      clock: () => nowMs,
      lineupRefreshIntervalMs: 600_000,
      guideRefreshIntervalMs: 60_000,
    });

    await service.getCatalog();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(getLineup).toHaveBeenCalledTimes(1);
    expect(getGuide).toHaveBeenCalledTimes(1);

    // Advance 30s: neither TTL expired
    nowMs += 30_000;
    await service.getCatalog();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(getLineup).toHaveBeenCalledTimes(1);
    expect(getGuide).toHaveBeenCalledTimes(1);

    // Advance another 40s (total 70s): guide TTL expired, lineup still fresh
    nowMs += 40_000;
    await service.getCatalog();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(getLineup).toHaveBeenCalledTimes(1);
    expect(getGuide).toHaveBeenCalledTimes(2);
  });

  it("degrades guide separately while serving discovery and lineup", async () => {
    const nowMs = 1765758600 * 1_000;
    const { client } = createFixtureClient({
      clock: () => nowMs,
      failGuide: true,
    });

    const service = createCatalogService({
      client,
      clock: () => nowMs,
    });

    const snapshot = await service.refreshCatalog();

    expect(snapshot.device?.deviceId).toBe("10A0B0C0");
    expect(snapshot.channels).toHaveLength(3);
    expect(snapshot.guideStatus).toBe("degraded");
    expect(snapshot.guideUpdatedAt).toBeNull();
    expect(snapshot.guideError).toBeTruthy();
    expect(snapshot.guideError).not.toContain("ephemeral-catalog-token");
    expect(snapshot.channels[0]?.current).toBeNull();
    expect(snapshot.channels[0]?.next).toBeNull();
  });

  it("preserves last-known guide programs when a later guide refresh fails", async () => {
    let nowMs = 1765758600 * 1_000;
    let shouldFailGuide = false;

    const { client: fixtureClient } = createFixtureClient({ clock: () => nowMs });
    const client: HdhrClient = {
      discover: () => fixtureClient.discover(),
      getLineup: () => fixtureClient.getLineup(),
      getStatus: () => fixtureClient.getStatus(),
      getGuide: async () => {
        if (shouldFailGuide) {
          throw new HdhrClientError("TIMEOUT", "/api/guide", "Guide timed out");
        }
        return fixtureClient.getGuide();
      },
    };

    const service = createCatalogService({
      client,
      clock: () => nowMs,
    });

    const initial = await service.refreshCatalog();
    expect(initial.guideStatus).toBe("ok");
    expect(initial.channels.find((ch) => ch.guideNumber === "4.1")?.current?.title).toBe(
      "Evening News",
    );

    shouldFailGuide = true;
    nowMs += 60_000;
    const degraded = await service.refreshGuide();

    expect(degraded.guideStatus).toBe("degraded");
    expect(degraded.guideError).toContain("timed out");
    expect(degraded.channels.find((ch) => ch.guideNumber === "4.1")?.current?.title).toBe(
      "Evening News",
    );
  });

  it("preserves cached device and lineup if a subsequent catalog refresh fails", async () => {
    const nowMs = 1765758600 * 1_000;
    let shouldFailLineup = false;

    const { client: fixtureClient } = createFixtureClient({ clock: () => nowMs });
    const client: HdhrClient = {
      discover: () => fixtureClient.discover(),
      getStatus: () => fixtureClient.getStatus(),
      getGuide: () => fixtureClient.getGuide(),
      getLineup: async () => {
        if (shouldFailLineup) {
          throw new HdhrClientError("HTTP_ERROR", "/lineup.json", "HTTP 503", {
            status: 503,
          });
        }
        return fixtureClient.getLineup();
      },
    };

    const service = createCatalogService({ client, clock: () => nowMs });
    await service.refreshCatalog();

    shouldFailLineup = true;
    await expect(service.refreshCatalog()).rejects.toBeInstanceOf(HdhrClientError);

    const snapshot = service.getSnapshot();
    expect(snapshot.device?.deviceId).toBe("10A0B0C0");
    expect(snapshot.channels).toHaveLength(3);
  });

  it("coalesces concurrent catalog and guide refreshes to prevent refresh stampedes", async () => {
    const nowMs = 1765758600 * 1_000;
    let resolveDiscover!: () => void;
    let resolveLineup!: () => void;
    let resolveGuide!: () => void;

    const discover = vi.fn(
      () =>
        new Promise<{
          friendlyName: string;
          modelNumber: string;
          firmwareName: string;
          firmwareVersion: string;
          deviceId: string;
          tunerCount: number;
        }>((resolve) => {
          resolveDiscover = () =>
            resolve({
              friendlyName: "HDHomeRun FLEX 4K",
              modelNumber: "HDFX-4K",
              firmwareName: "hdhomerun_dvr_atsc3",
              firmwareVersion: "20260101",
              deviceId: "10A0B0C0",
              tunerCount: 4,
            });
        }),
    );
    const getLineup = vi.fn(
      () =>
        new Promise<
          {
            guideNumber: string;
            guideName: string;
            videoCodec: string | null;
            audioCodec: string | null;
            hd: boolean;
            favorite: boolean;
            drm: boolean;
          }[]
        >((resolve) => {
          resolveLineup = () =>
            resolve([
              {
                guideNumber: "4.1",
                guideName: "WEXA-HD",
                videoCodec: "MPEG2",
                audioCodec: "AC3",
                hd: true,
                favorite: false,
                drm: false,
              },
            ]);
        }),
    );
    const getGuide = vi.fn(
      () =>
        new Promise<[]>((resolve) => {
          resolveGuide = () => resolve([]);
        }),
    );
    const getStatus = vi.fn(async () => []);
    const client: HdhrClient = { discover, getLineup, getGuide, getStatus };

    const service = createCatalogService({ client, clock: () => nowMs });

    const pendingCatalog = Promise.all([
      service.getCatalog(),
      service.getCatalog(),
      service.refreshCatalog(),
    ]);

    expect(discover).toHaveBeenCalledTimes(1);
    expect(getLineup).toHaveBeenCalledTimes(1);
    resolveDiscover();
    resolveLineup();
    await vi.waitFor(() => {
      expect(getGuide).toHaveBeenCalledTimes(1);
    });
    resolveGuide();

    const snapshots = await pendingCatalog;
    expect(snapshots).toHaveLength(3);
    for (const snap of snapshots) {
      expect(snap.device?.deviceId).toBe("10A0B0C0");
      expect(snap.guideStatus).toBe("ok");
    }

    // Concurrent standalone refreshGuide calls also coalesce
    const pendingGuides = Promise.all([
      service.refreshGuide(),
      service.refreshGuide(),
      service.refreshGuide(),
    ]);
    expect(getGuide).toHaveBeenCalledTimes(2);
    resolveGuide();
    await pendingGuides;
  });

  it("retries failed guide refreshes after default 30s backoff instead of waiting 15m while preserving existing programs", async () => {
    let nowMs = 1765758600 * 1_000;
    let shouldFailGuide = false;

    const { client: fixtureClient } = createFixtureClient({ clock: () => nowMs });
    const getGuide = vi.fn(async () => {
      if (shouldFailGuide) {
        throw new HdhrClientError("HTTP_ERROR", "/api/guide", "HTTP 502", { status: 502 });
      }
      return fixtureClient.getGuide();
    });
    const client: HdhrClient = {
      discover: () => fixtureClient.discover(),
      getLineup: () => fixtureClient.getLineup(),
      getStatus: () => fixtureClient.getStatus(),
      getGuide,
    };

    const service = createCatalogService({
      client,
      clock: () => nowMs,
      lineupRefreshIntervalMs: 3_600_000,
      guideRefreshIntervalMs: 900_000,
    });

    // Initial successful load
    const initial = await service.getCatalog();
    expect(initial.guideStatus).toBe("ok");
    expect(getGuide).toHaveBeenCalledTimes(1);

    // Advance 15m so guide is stale, then fail guide refresh
    nowMs += 900_000;
    shouldFailGuide = true;
    const failed = await service.getCatalog();
    expect(failed.guideStatus).toBe("degraded");
    expect(failed.channels.find((ch) => ch.guideNumber === "4.1")?.programs.length).toBeGreaterThan(0);
    expect(getGuide).toHaveBeenCalledTimes(2);

    // Advance 15s (< 30s default retry interval): should not retry yet
    nowMs += 15_000;
    shouldFailGuide = false;
    const stillDegraded = await service.getCatalog();
    expect(stillDegraded.guideStatus).toBe("degraded");
    expect(getGuide).toHaveBeenCalledTimes(2);

    // Advance another 15s (total 30s since failure, far less than 15m): should retry and recover
    nowMs += 15_000;
    const recovered = await service.getCatalog();
    expect(recovered.guideStatus).toBe("ok");
    expect(recovered.guideError).toBeNull();
    expect(recovered.guideUpdatedAt).toBe(nowMs);
    expect(getGuide).toHaveBeenCalledTimes(3);
  });

  it("refreshes device and lineup via refreshCatalogMetadata without calling getGuide", async () => {
    const nowMs = 1765758600 * 1_000;
    const { client: fixtureClient } = createFixtureClient({ clock: () => nowMs });
    const getGuide = vi.fn(() => new Promise<never>(() => {}));
    const discover = vi.fn(() => fixtureClient.discover());
    const getLineup = vi.fn(() => fixtureClient.getLineup());

    const service = createCatalogService({
      client: {
        discover,
        getLineup,
        getGuide,
        getStatus: () => fixtureClient.getStatus(),
      },
      clock: () => nowMs,
    });

    const snapshot = await service.refreshCatalogMetadata();
    expect(snapshot.device?.friendlyName).toBe("HDHomeRun FLEX 4K");
    expect(snapshot.channels).toHaveLength(3);
    expect(snapshot.catalogUpdatedAt).toBe(nowMs);
    expect(snapshot.guideStatus).toBe("unavailable");
    expect(discover).toHaveBeenCalledTimes(1);
    expect(getLineup).toHaveBeenCalledTimes(1);
    expect(getGuide).not.toHaveBeenCalled();
  });

  it("isolates cached guide state by cloning program objects and filter arrays in snapshots", async () => {
    const nowMs = 1765758600 * 1_000;
    const { client } = createFixtureClient({ clock: () => nowMs });
    const service = createCatalogService({ client, clock: () => nowMs });

    const first = await service.refreshCatalog();
    const ch4 = first.channels.find((ch) => ch.guideNumber === "4.1");
    expect(ch4).toBeDefined();
    expect(ch4?.current?.title).toBe("Evening News");
    expect(ch4?.current?.filters).toEqual(["News"]);
    expect(ch4?.next?.title).toBe("Prime Documentary");
    expect(ch4?.next?.filters).toEqual(["Documentary"]);

    // Mutate returned snapshot objects and nested filter arrays in place.
    ch4!.current!.title = "MUTATED CURRENT";
    ch4!.current!.filters.push("InjectedCurrent");
    ch4!.next!.title = "MUTATED NEXT";
    ch4!.next!.filters.push("InjectedNext");
    ch4!.programs[0]!.title = "MUTATED PROGRAM 0";
    ch4!.programs[0]!.filters.push("InjectedProgram0");
    ch4!.programs[1]!.title = "MUTATED PROGRAM 1";
    ch4!.programs[1]!.filters.push("InjectedProgram1");
    ch4!.programs.pop();

    const fresh = service.getSnapshot();
    const freshCh4 = fresh.channels.find((ch) => ch.guideNumber === "4.1");
    expect(freshCh4?.programs).toHaveLength(3);
    expect(freshCh4?.programs[0]?.title).toBe("Earlier Show");
    expect(freshCh4?.programs[0]?.filters).toEqual([]);
    expect(freshCh4?.programs[1]?.title).toBe("Evening News");
    expect(freshCh4?.programs[1]?.filters).toEqual(["News"]);
    expect(freshCh4?.current?.title).toBe("Evening News");
    expect(freshCh4?.current?.filters).toEqual(["News"]);
    expect(freshCh4?.next?.title).toBe("Prime Documentary");
    expect(freshCh4?.next?.filters).toEqual(["Documentary"]);
  });
});
