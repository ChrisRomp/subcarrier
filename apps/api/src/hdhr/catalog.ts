import { HdhrClientError, type HdhrClient } from "./client.js";
import {
  selectCurrentAndNextPrograms,
  type HdhrChannel,
  type HdhrChannelGuide,
  type HdhrDeviceInfo,
  type HdhrGuideProgram,
} from "./types.js";

export type GuideStatus = "unavailable" | "ok" | "degraded";

export interface CatalogChannel extends HdhrChannel {
  affiliate: string | null;
  imageUrl: string | null;
  current: HdhrGuideProgram | null;
  next: HdhrGuideProgram | null;
  programs: HdhrGuideProgram[];
}

export interface CatalogSnapshot {
  device: HdhrDeviceInfo | null;
  channels: CatalogChannel[];
  catalogUpdatedAt: number | null;
  guideUpdatedAt: number | null;
  guideStatus: GuideStatus;
  guideError: string | null;
}

export interface CatalogServiceOptions {
  client: HdhrClient;
  clock?: () => number;
  favoriteChannels?: readonly string[];
  lineupRefreshIntervalMs?: number;
  guideRefreshIntervalMs?: number;
  guideRetryIntervalMs?: number;
}

export interface CatalogService {
  getSnapshot(): CatalogSnapshot;
  getCatalog(options?: { forceRefresh?: boolean }): Promise<CatalogSnapshot>;
  refreshCatalog(): Promise<CatalogSnapshot>;
  refreshCatalogMetadata(): Promise<CatalogSnapshot>;
  refreshGuide(): Promise<CatalogSnapshot>;
}

const DEFAULT_LINEUP_REFRESH_INTERVAL_MS = 300_000;
const DEFAULT_GUIDE_REFRESH_INTERVAL_MS = 900_000;
const DEFAULT_GUIDE_RETRY_INTERVAL_MS = 30_000;

function formatSafeGuideError(error: unknown): string {
  if (error instanceof HdhrClientError) {
    return error.message;
  }
  return "Guide refresh failed";
}

function cloneGuideProgram(program: HdhrGuideProgram): HdhrGuideProgram {
  return {
    ...program,
    filters: [...program.filters],
  };
}

export function createCatalogService(
  options: CatalogServiceOptions,
): CatalogService {
  const { client } = options;
  const clock = options.clock ?? (() => Date.now());
  const favoriteSet = new Set(
    (options.favoriteChannels ?? [])
      .map((channel) => channel.trim())
      .filter((channel) => channel.length > 0),
  );
  const lineupRefreshIntervalMs =
    options.lineupRefreshIntervalMs ?? DEFAULT_LINEUP_REFRESH_INTERVAL_MS;
  const guideRefreshIntervalMs =
    options.guideRefreshIntervalMs ?? DEFAULT_GUIDE_REFRESH_INTERVAL_MS;
  const guideRetryIntervalMs =
    options.guideRetryIntervalMs ?? DEFAULT_GUIDE_RETRY_INTERVAL_MS;

  let cachedDevice: HdhrDeviceInfo | null = null;
  let cachedLineup: HdhrChannel[] = [];
  let cachedGuideByChannel = new Map<string, HdhrChannelGuide>();
  let catalogUpdatedAt: number | null = null;
  let guideUpdatedAt: number | null = null;
  let guideFailedAt: number | null = null;
  let guideStatus: GuideStatus = "unavailable";
  let guideError: string | null = null;
  let inFlightCatalogRefresh: Promise<void> | null = null;
  let inFlightGuideRefresh: Promise<void> | null = null;

  function buildSnapshot(): CatalogSnapshot {
    const nowMs = clock();
    const channels: CatalogChannel[] = cachedLineup.map((channel) => {
      const guide = cachedGuideByChannel.get(channel.guideNumber);
      const programs = guide ? guide.programs.map(cloneGuideProgram) : [];
      const { current, next } = selectCurrentAndNextPrograms(programs, nowMs);

      return {
        ...channel,
        favorite: channel.favorite || favoriteSet.has(channel.guideNumber),
        affiliate: guide?.affiliate ?? null,
        imageUrl: guide?.imageUrl ?? null,
        current: current ? cloneGuideProgram(current) : null,
        next: next ? cloneGuideProgram(next) : null,
        programs,
      };
    });

    return {
      device: cachedDevice ? { ...cachedDevice } : null,
      channels,
      catalogUpdatedAt,
      guideUpdatedAt,
      guideStatus,
      guideError,
    };
  }

  async function refreshDiscoveryAndLineup(): Promise<void> {
    if (inFlightCatalogRefresh) {
      return inFlightCatalogRefresh;
    }
    inFlightCatalogRefresh = (async () => {
      try {
        const [device, lineup] = await Promise.all([
          client.discover(),
          client.getLineup(),
        ]);
        cachedDevice = device;
        cachedLineup = lineup;
        catalogUpdatedAt = clock();
      } finally {
        inFlightCatalogRefresh = null;
      }
    })();
    return inFlightCatalogRefresh;
  }

  async function refreshGuideInternal(): Promise<void> {
    if (inFlightGuideRefresh) {
      return inFlightGuideRefresh;
    }
    inFlightGuideRefresh = (async () => {
      try {
        const entries = await client.getGuide();
        const nextMap = new Map<string, HdhrChannelGuide>();
        for (const entry of entries) {
          nextMap.set(entry.guideNumber, entry);
        }
        cachedGuideByChannel = nextMap;
        guideUpdatedAt = clock();
        guideFailedAt = null;
        guideStatus = "ok";
        guideError = null;
      } catch (error) {
        guideFailedAt = clock();
        guideStatus = "degraded";
        guideError = formatSafeGuideError(error);
      } finally {
        inFlightGuideRefresh = null;
      }
    })();
    return inFlightGuideRefresh;
  }

  function isCatalogStale(nowMs: number): boolean {
    return (
      catalogUpdatedAt === null || nowMs - catalogUpdatedAt >= lineupRefreshIntervalMs
    );
  }

  function isGuideStale(nowMs: number): boolean {
    if (guideStatus === "degraded" && guideFailedAt !== null) {
      return nowMs - guideFailedAt >= guideRetryIntervalMs;
    }
    return guideUpdatedAt === null || nowMs - guideUpdatedAt >= guideRefreshIntervalMs;
  }

  return {
    getSnapshot(): CatalogSnapshot {
      return buildSnapshot();
    },

    async refreshCatalog(): Promise<CatalogSnapshot> {
      await refreshDiscoveryAndLineup();
      await refreshGuideInternal();
      return buildSnapshot();
    },

    async refreshCatalogMetadata(): Promise<CatalogSnapshot> {
      await refreshDiscoveryAndLineup();
      return buildSnapshot();
    },

    async refreshGuide(): Promise<CatalogSnapshot> {
      await refreshGuideInternal();
      return buildSnapshot();
    },

    async getCatalog(
      getOptions?: { forceRefresh?: boolean },
    ): Promise<CatalogSnapshot> {
      const force = getOptions?.forceRefresh === true;

      if (force || isCatalogStale(clock())) {
        await refreshDiscoveryAndLineup();
      }
      if (force || isGuideStale(clock())) {
        await refreshGuideInternal();
      }

      return buildSnapshot();
    },
  };
}
