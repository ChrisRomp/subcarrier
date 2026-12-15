import proxyAddr from "@fastify/proxy-addr";
import { loadAppConfig, type AppConfig, type DefaultChannelFilter } from "./config.js";
import { createCatalogService, type CatalogService } from "./hdhr/catalog.js";
import { createHdhrClient, type HdhrClient } from "./hdhr/client.js";
import type { HdhrTunerStatus } from "./hdhr/types.js";
import {
  TunerBroker,
  type BrokerSnapshot,
  type ChangeChannelOptions,
  type ChangeChannelResult,
  type ChangeQualityResult,
  type HdhrTranscodeProfile,
  type HeartbeatResult,
  type LeaseMutationOptions,
  type LeaveResult,
  type TuneRequest,
  type TuneResult,
  type ViewerSession,
} from "./sessions/index.js";
import {
  createFfmpegHlsManager,
  createFfmpegStreamDriver,
  type StreamStatus,
} from "./streaming/index.js";

export type TrustProxyConfig =
  | boolean
  | string
  | string[]
  | ((address: string, hop: number) => boolean);

export function scopeTrustProxyToImmediatePeer(config: TrustProxyConfig): TrustProxyConfig {
  if (config === false) {
    return false;
  }
  if (typeof config === "function") {
    return (address, hop) => hop === 0 && config(address, 0);
  }
  if (config === true) {
    return (_address, hop) => hop === 0;
  }

  const addresses = (Array.isArray(config) ? config : config.split(","))
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
  const matchesImmediatePeer = proxyAddr.compile(addresses);
  return (address, hop) => hop === 0 && matchesImmediatePeer(address, 0);
}

export interface HdhrStatusClient {
  getStatus(): Promise<HdhrTunerStatus[]>;
}

export interface TunerBrokerLike {
  setTunerIds(tunerIds: readonly string[]): void;
  tune(request: TuneRequest): Promise<TuneResult>;
  changeChannel(
    viewerToken: string,
    rawChannelId: string,
    options?: ChangeChannelOptions,
  ): Promise<ChangeChannelResult>;
  changeQuality(
    viewerToken: string,
    quality: HdhrTranscodeProfile,
    options?: LeaseMutationOptions,
  ): Promise<ChangeQualityResult>;
  leave(viewerToken: string, options?: LeaseMutationOptions): Promise<LeaveResult>;
  heartbeat(viewerToken: string, options?: LeaseMutationOptions): Promise<HeartbeatResult>;
  getSession(viewerToken: string): ViewerSession | undefined;
  getSnapshot(): BrokerSnapshot;
  dispose(): void;
}

export interface StreamManagerLike {
  status(): StreamStatus[];
  status(leaseId: string): StreamStatus | null;
  status(leaseId: string, generationId: string): StreamStatus | null;
  getOccupiedTuners?(): string[];
  shutdown(): Promise<void>;
}

export interface AppRuntime {
  readonly catalog: CatalogService;
  readonly hdhrClient: HdhrStatusClient;
  readonly broker: TunerBrokerLike;
  readonly streamManager: StreamManagerLike;
  readonly heartbeatIntervalMs: number;
  readonly defaultChannelFilter: DefaultChannelFilter;
  close(): Promise<void>;
}

export function parseTrustProxy(raw: string | undefined): TrustProxyConfig {
  if (!raw) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "true") {
    return true;
  }
  if (lower === "false") {
    return false;
  }
  if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new Error(
      `TRUST_PROXY does not support numeric hop counts ("${trimmed}") in Fastify 5 for forwarded host/proto; use "loopback,uniquelocal", an explicit proxy IP/CIDR, or a boolean.`,
    );
  }
  return trimmed;
}

export function createRuntime(config: AppConfig): AppRuntime {
  const hdhrClient: HdhrClient = createHdhrClient({
    baseUrl: config.hdhomerunUrl,
    apiBaseUrl: config.hdhrApiBaseUrl,
    timeoutMs: config.hdhrRequestTimeoutMs,
  });

  const catalog = createCatalogService({
    client: hdhrClient,
    favoriteChannels: config.favoriteChannels,
    guideRefreshIntervalMs: config.guideRefreshIntervalMs,
  });

  const brokerRef: { current: TunerBroker | null } = { current: null };

  const streamManager = createFfmpegHlsManager({
    tunerBaseUrl: config.hdhomerunUrl,
    ffmpegPath: config.ffmpegBin,
    hlsOutputRoot: config.hlsRoot,
    defaultTranscodeProfile: config.hdhrTranscodeProfile,
    readinessTimeoutMs: config.streamOpenTimeoutMs,
    onUnexpectedExit: (event) =>
      brokerRef.current?.handleStreamExit(event.leaseId, event.generationId),
    onConfirmedStop: (event) =>
      brokerRef.current?.handleConfirmedStop(event.leaseId, event.generationId),
  });

  const driver = createFfmpegStreamDriver(streamManager);

  const broker = new TunerBroker({
    tunerIds: [],
    driver,
    idleGraceMs: config.streamIdleGraceMs,
    heartbeatTimeoutMs: config.streamIdleTimeoutMs,
    getExternalOccupiedTuners: async () => {
      const statuses = await hdhrClient.getStatus();
      const occupied = new Set<string>(streamManager.getOccupiedTuners());
      for (const entry of statuses) {
        if (entry.busy) {
          occupied.add(entry.resource);
        }
      }
      return [...occupied];
    },
  });
  brokerRef.current = broker;

  let closePromise: Promise<void> | null = null;

  return {
    catalog,
    hdhrClient,
    broker,
    streamManager,
    heartbeatIntervalMs: config.streamHeartbeatIntervalMs,
    defaultChannelFilter: config.defaultChannelFilter,
    close(): Promise<void> {
      if (!closePromise) {
        closePromise = (async () => {
          broker.dispose();
          await streamManager.shutdown();
        })();
      }
      return closePromise;
    },
  };
}

export function createRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AppRuntime | null {
  const rawUrl = env.HDHOMERUN_URL;
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    return null;
  }
  const config = loadAppConfig(env);
  return createRuntime(config);
}
