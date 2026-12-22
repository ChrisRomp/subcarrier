import { isIP } from "node:net";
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
  type HeartbeatResult,
  type HlsVariant,
  type LeaseMutationOptions,
  type StreamMutationOptions,
  type LeaveResult,
  type TuneRequest,
  type TuneResult,
  type ViewerSession,
} from "./sessions/index.js";
import {
  createFfmpegHlsManager,
  createFfmpegStreamDriver,
  probeTranscodeCapabilities,
  type ResolvedTranscodeProfile,
  type StreamLogger,
  type StreamStatus,
} from "./streaming/index.js";

export type TrustProxyConfig =
  | boolean
  | string
  | string[]
  | ((address: string, hop: number) => boolean);

export function parseTrustProxySecret(raw: string | undefined): string | null {
  if (raw === undefined || raw.length === 0) {
    return null;
  }
  if (/\s/.test(raw) || raw.length < 16) {
    throw new Error(
      "TRUST_PROXY_SECRET must be at least 16 characters and contain no whitespace",
    );
  }
  return raw;
}

const MAX_TRUST_PROXY_HOPS = 5;

function validateTrustProxyHops(hops: number) {
  if (!Number.isInteger(hops) || hops < 1 || hops > MAX_TRUST_PROXY_HOPS) {
    throw new Error(`TRUST_PROXY_HOPS must be an integer from 1 to ${MAX_TRUST_PROXY_HOPS}`);
  }
}

function validateMultiHopTrust(
  config: TrustProxyConfig,
  hops: number,
  secret: string | null,
) {
  validateTrustProxyHops(hops);
  if (secret && (/\s/.test(secret) || secret.length < 16)) {
    throw new Error(
      "TRUST_PROXY_SECRET must be at least 16 characters and contain no whitespace",
    );
  }
  if (hops === 1) {
    return;
  }
  if (!secret) {
    throw new Error("TRUST_PROXY_HOPS greater than 1 requires TRUST_PROXY_SECRET");
  }
  if (config === true) {
    throw new Error("TRUST_PROXY=true is not supported for multi-hop proxy trust");
  }
  if (config === false || typeof config === "function") {
    throw new Error("Multi-hop proxy trust requires an explicit TRUST_PROXY IP list");
  }

  const addresses = (Array.isArray(config) ? config : config.split(","))
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
  if (addresses.length < hops || addresses.some((address) => isIP(address) === 0)) {
    throw new Error(
      "Multi-hop TRUST_PROXY must list at least one explicit IP address per trusted hop; named ranges and CIDRs are not supported",
    );
  }
}

export function parseTrustProxyHops(
  raw: string | undefined,
  config: TrustProxyConfig,
  secret: string | null,
): number {
  if (raw === undefined || raw.trim().length === 0) {
    validateMultiHopTrust(config, 1, secret);
    return 1;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`TRUST_PROXY_HOPS must be an integer from 1 to ${MAX_TRUST_PROXY_HOPS}`);
  }
  const hops = Number(trimmed);
  validateMultiHopTrust(config, hops, secret);
  return hops;
}

export function scopeTrustProxy(
  config: TrustProxyConfig,
  hops = 1,
  secret: string | null = null,
): TrustProxyConfig {
  validateMultiHopTrust(config, hops, secret);
  if (config === false) {
    return false;
  }
  if (typeof config === "function") {
    return (address, hop) => hop < hops && config(address, hop);
  }
  if (config === true) {
    return (_address, hop) => hop < hops;
  }

  const addresses = (Array.isArray(config) ? config : config.split(","))
    .map((address) => address.trim())
    .filter((address) => address.length > 0);
  const matchesTrustedProxy = proxyAddr.compile(addresses);
  if (hops > 1) {
    const matchesProxyAtHop = addresses.map((address) => proxyAddr.compile([address]));
    return (address, hop) =>
      hop < hops && matchesProxyAtHop[hop]?.(address, hop) === true;
  }
  return (address, hop) => hop < hops && matchesTrustedProxy(address, hop);
}

export function scopeTrustProxyToImmediatePeer(config: TrustProxyConfig): TrustProxyConfig {
  return scopeTrustProxy(config, 1, null);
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
    quality: HlsVariant,
    options?: StreamMutationOptions,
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
  init?(): Promise<ResolvedTranscodeProfile>;
  getTranscodeProfile?(): ResolvedTranscodeProfile | null;
  close(): Promise<void>;
}

export interface CreateRuntimeOptions {
  probeTranscode?: typeof probeTranscodeCapabilities;
  logger?: StreamLogger;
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
      `TRUST_PROXY does not support numeric hop counts ("${trimmed}") in Fastify 5 for forwarded host/proto; configure TRUST_PROXY_HOPS separately and use explicit proxy IPs, or a boolean.`,
    );
  }
  return trimmed;
}

export function createRuntime(
  config: AppConfig,
  options: CreateRuntimeOptions = {},
): AppRuntime {
  const probeTranscode = options.probeTranscode ?? probeTranscodeCapabilities;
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
    resolveTranscodeProfile: (signal) =>
      probeTranscode({
        ffmpegPath: config.ffmpegBin,
        mode: config.transcodeHwAccel,
        fallbackPolicy: config.transcodeHwFallback,
        devicePath: config.transcodeHwDevice,
        ...(signal ? { signal } : {}),
      }),
    readinessTimeoutMs: config.streamOpenTimeoutMs,
    ...(options.logger ? { logger: options.logger } : {}),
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
    async init(): Promise<ResolvedTranscodeProfile> {
      await streamManager.ensureTranscodeProfile();
      return streamManager.getTranscodeProfile()!;
    },
    getTranscodeProfile(): ResolvedTranscodeProfile | null {
      return streamManager.getTranscodeProfile();
    },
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
  options: CreateRuntimeOptions = {},
): AppRuntime | null {
  const rawUrl = env.HDHOMERUN_URL;
  if (rawUrl === undefined || rawUrl.trim().length === 0) {
    return null;
  }
  const config = loadAppConfig(env);
  return createRuntime(config, options);
}
