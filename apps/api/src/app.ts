import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { existsSync } from "node:fs";
import { open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { Address6 } from "ip-address";
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from "fastify";
import { z } from "zod";
import { MAX_HDHR_PHYSICAL_TUNERS, type HdhrTunerStatus } from "./hdhr/types.js";
import {
  scopeTrustProxy,
  type AppRuntime,
  type TrustProxyConfig,
} from "./runtime.js";
import {
  HLS_VARIANTS,
  type ViewerSession,
} from "./sessions/index.js";
import { toPublicTranscodeStatus } from "./streaming/index.js";

const healthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("subcarrier"),
});

const CHANNEL_ID_RE = /^[0-9]+(?:\.[0-9]+)?$/;
const LEASE_ID_PARAM_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const GENERATION_ID_PARAM_RE = /^gen-[a-zA-Z0-9_-]{1,120}$/;
const HLS_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

const watchRequestSchema = z
  .object({
    channelId: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(CHANNEL_ID_RE, "Invalid channelId format"),
    quality: z.enum(HLS_VARIANTS).optional(),
    replacementLeaseId: z.string().regex(LEASE_ID_PARAM_RE).optional(),
  })
  .strict();

const leaseIdParamsSchema = z.object({
  leaseId: z.string().regex(LEASE_ID_PARAM_RE, "Invalid leaseId"),
});

const changeChannelRequestSchema = z
  .object({
    channelId: z
      .string()
      .trim()
      .min(1)
      .max(32)
      .regex(CHANNEL_ID_RE, "Invalid channelId format"),
    quality: z.enum(HLS_VARIANTS).optional(),
  })
  .strict();

const changeQualityRequestSchema = z
  .object({
    quality: z.enum(HLS_VARIANTS),
  })
  .strict();

export interface CreateAppOptions {
  runtime?: AppRuntime | null;
  trustProxy?: TrustProxyConfig;
  trustProxyHops?: number;
  trustProxySecret?: string | null;
  allowedHosts?: string;
  logger?: boolean;
  logStream?: { write(message: string): void };
  webRoot?: string;
}

const PROXY_SECRET_HEADER = "x-subcarrier-proxy-secret";
const SAFE_HTTP_ERROR_CODES = new Set([
  "EACCES", "ECONNREFUSED", "ECONNRESET", "EIO", "EMFILE", "ENFILE", "ENOENT",
  "ENOSPC", "EPERM", "EPIPE", "ETIMEDOUT",
]);
const STATUS_REFRESH_INTERVAL_MS = 1_000;
const HOST_AUTHORITY_RE = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function parseAllowedHosts(raw: string | undefined): Set<string> {
  const entries = raw?.trim() ? raw.split(",").map((value) => value.trim().toLowerCase()) : [];
  for (const host of entries) {
    if (host.length > 253 || !host.split(".").every((label) => DNS_LABEL_RE.test(label))) {
      throw new Error("ALLOWED_HOSTS must contain only comma-separated DNS hostnames without ports or wildcards");
    }
  }
  return new Set(entries);
}

function isAllowedHost(authority: string, names: ReadonlySet<string>): boolean {
  const match = HOST_AUTHORITY_RE.exec(authority.toLowerCase());
  if (!match || (match[2] !== undefined && Number(match[2]) > 65_535)) {
    return false;
  }
  const host = match[1] ?? "";
  if (host.startsWith("[")) {
    return isIP(host.slice(1, -1)) === 6;
  }
  return host === "localhost" || isIP(host) === 4 || names.has(host);
}

const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  `req.headers.${PROXY_SECRET_HEADER}`,
  "req.headers.cookie",
  "*.viewerToken",
  "*.token",
  "*.viewerId",
  "*.leaseId",
  "*.generationId",
  "*.previousGenerationId",
  "*.deviceAuth",
  "*.DeviceAuth",
];

function matchesProxySecret(
  supplied: string | string[] | undefined,
  expected: string | null,
): boolean {
  if (!expected || typeof supplied !== "string") {
    return false;
  }
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return (
    suppliedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(suppliedBuffer, expectedBuffer)
  );
}

function normalizeRateLimitAddress(address: string): string {
  const withoutZone = address.split("%", 1)[0] ?? address;
  if (isIP(withoutZone) !== 6) {
    return withoutZone.toLowerCase();
  }
  const ipv6 = new Address6(withoutZone);
  if (ipv6.isMapped4()) {
    return ipv6.to4().correctForm();
  }
  return new Address6(`${withoutZone}/64`).startAddress().correctForm();
}

function createHlsRateLimitKeyGenerator(
  trustProxyEnabled: boolean,
  proxySecret: string | null,
) {
  return (request: FastifyRequest): string => {
    if (
      trustProxyEnabled &&
      matchesProxySecret(request.headers[PROXY_SECRET_HEADER], proxySecret) &&
      isIP(request.ip.split("%", 1)[0] ?? request.ip) !== 0
    ) {
      return `client|${normalizeRateLimitAddress(request.ip)}`;
    }
    // The app-level onRequest hook already confirmed this lease/generation.
    // Share the peer quota within a lease (including retunes), not across leases.
    const { leaseId } = request.params as { leaseId: string };
    const peer = normalizeRateLimitAddress(request.socket.remoteAddress ?? "local");
    return `lease|${peer}|${leaseId}`;
  };
}

function sendError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
) {
  return reply.code(statusCode).send({ error: { code, message } });
}

function requireRuntime(
  runtime: AppRuntime | null,
  reply: FastifyReply,
): AppRuntime | null {
  if (!runtime) {
    void sendError(
      reply,
      503,
      "service_unconfigured",
      "HDHOMERUN_URL is not configured",
    );
    return null;
  }
  return runtime;
}

function syncBrokerTunerIds(runtime: AppRuntime, tunerCount: number | undefined) {
  if (
    tunerCount !== undefined &&
    Number.isSafeInteger(tunerCount) &&
    tunerCount > 0 &&
    tunerCount <= MAX_HDHR_PHYSICAL_TUNERS &&
    runtime.broker.getSnapshot().tunerIds.length === 0
  ) {
    const ids = Array.from({ length: tunerCount }, (_, i) => `tuner${i}`);
    runtime.broker.setTunerIds(ids);
  }
}

function createTunerStatusReader() {
  let latest: Promise<HdhrTunerStatus[]> | undefined;
  let refreshAfter = 0;
  return (active: AppRuntime): Promise<HdhrTunerStatus[]> => {
    if (!latest || performance.now() >= refreshAfter) {
      // Share pending work and also hold either result briefly after settlement.
      // Only presentation uses this cache; allocation still checks live hardware.
      refreshAfter = Infinity;
      latest = Promise.resolve()
        .then(() => active.hdhrClient.getStatus())
        .finally(() => { refreshAfter = performance.now() + STATUS_REFRESH_INTERVAL_MS; });
    }
    return latest;
  };
}

function buildHlsUrl(leaseId: string, generation: string): string {
  return `/hls/${encodeURIComponent(leaseId)}/${encodeURIComponent(generation)}/master.m3u8`;
}

function extractBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string") {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) {
    return null;
  }
  const token = match[1];
  if (!token || token.length > 256) {
    return null;
  }
  return token;
}

type BrokerFailureReason =
  | "invalid"
  | "busy"
  | "overloaded"
  | "cancelled"
  | "viewer_limit"
  | "unavailable"
  | "stream_error"
  | "transcode_unavailable"
  | "not_found"
  | "forbidden";

function sendBrokerError(reply: FastifyReply, reason: BrokerFailureReason) {
  switch (reason) {
    case "invalid":
      return sendError(reply, 400, "invalid_request", "Invalid stream request");
    case "forbidden":
      return sendError(
        reply,
        403,
        "forbidden",
        "Only the session controller can perform this action",
      );
    case "not_found":
      return sendError(reply, 404, "session_not_found", "Watch session not found");
    case "busy":
      return sendError(reply, 409, "tuner_busy", "All tuners are currently busy");
    case "overloaded":
      return sendError(
        reply.header("retry-after", "1"),
        429,
        "broker_overloaded",
        "Tuner operations are busy. Try again shortly.",
      );
    case "viewer_limit":
      return sendError(reply, 429, "viewer_limit", "The maximum number of watch sessions is active");
    case "cancelled":
      return sendError(reply, 408, "request_cancelled", "Stream change cancelled");
    case "stream_error":
      return sendError(reply, 502, "stream_error", "Failed to start or retune stream");
    case "transcode_unavailable":
      return sendError(
        reply,
        503,
        "transcode_unavailable",
        "Hardware transcoding backend is currently unavailable",
      );
    case "unavailable":
      return sendError(
        reply,
        503,
        "tuner_unavailable",
        "Tuner status is currently unavailable",
      );
  }
}

async function validateChannelInCatalog(
  runtime: AppRuntime,
  channelId: string,
  reply: FastifyReply,
): Promise<boolean> {
  let snapshot;
  try {
    snapshot = await runtime.catalog.getCatalog();
  } catch {
    void sendError(
      reply,
      503,
      "upstream_unavailable",
      "Unable to validate channel against catalog",
    );
    return false;
  }
  syncBrokerTunerIds(runtime, snapshot.device?.tunerCount);

  const channel = snapshot.channels.find((ch) => ch.guideNumber === channelId);
  if (!channel) {
    void sendError(reply, 404, "channel_not_found", "Channel not found in catalog");
    return false;
  }
  if (channel.drm) {
    void sendError(
      reply,
      422,
      "drm_unsupported",
      "DRM-protected channels are not supported",
    );
    return false;
  }
  return true;
}

function buildSessionResponse(
  runtime: AppRuntime,
  session: ViewerSession,
  options: { includeToken: boolean },
) {
  const lease = runtime.broker
    .getSnapshot()
    .leases.find((entry) => entry.leaseId === session.leaseId);
  const streamStatus = runtime.streamManager.status(session.leaseId);

  if (options.includeToken) {
    return {
      leaseId: session.leaseId,
      tunerId: session.tunerId,
      channelId: session.channelId,
      quality: session.quality,
      generation: session.generation,
      role: session.role,
      hlsUrl: buildHlsUrl(session.leaseId, session.generation),
      token: session.viewerToken,
      heartbeatIntervalMs: runtime.heartbeatIntervalMs,
      viewerCount: lease?.viewerIds.length ?? 1,
    };
  }

  return {
    leaseId: session.leaseId,
    tunerId: session.tunerId,
    channelId: session.channelId,
    quality: session.quality,
    generation: session.generation,
    role: session.role,
    hlsUrl: buildHlsUrl(session.leaseId, session.generation),
    heartbeatIntervalMs: runtime.heartbeatIntervalMs,
    viewerCount: lease?.viewerIds.length ?? 1,
    inGracePeriod: lease?.inGracePeriod ?? false,
    streamState: streamStatus?.state ?? null,
  };
}

const EMPTIBLE_JSON_ROUTE_RE = /^\/api\/watch\/[^/]+\/(?:heartbeat|leave)$/;

function isEmptyBodyRequest(request: FastifyRequest): boolean {
  if (request.headers["transfer-encoding"] !== undefined) {
    return false;
  }
  const contentLength = request.headers["content-length"];
  return contentLength === undefined || contentLength.trim() === "0";
}

function isJsonContentType(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function normalizeHostForProtocol(host: string, protocol: string): string {
  const lower = host.trim().toLowerCase();
  if (protocol === "http:" && lower.endsWith(":80")) {
    return lower.slice(0, -3);
  }
  if (protocol === "https:" && lower.endsWith(":443")) {
    return lower.slice(0, -4);
  }
  return lower;
}

function isSameOriginUrl(
  candidateUrl: string,
  expectedProtocol: string,
  expectedHost: string,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.protocol !== expectedProtocol) {
    return false;
  }
  const originHost = normalizeHostForProtocol(parsed.host, parsed.protocol);
  const requestHost = normalizeHostForProtocol(expectedHost, expectedProtocol);
  return originHost === requestHost;
}

function rejectCrossSiteRequest(
  request: FastifyRequest,
  reply: FastifyReply,
): FastifyReply | null {
  const secFetchSite = request.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string") {
    const site = secFetchSite.toLowerCase();
    if (site !== "same-origin" && site !== "none") {
      return sendError(reply, 403, "csrf_rejected", "Cross-site request rejected");
    }
  }

  const origin = request.headers.origin;
  const referer = request.headers.referer;
  if (typeof origin === "string" || typeof referer === "string") {
    const expectedHost = request.host.trim();
    if (!expectedHost) {
      return sendError(reply, 403, "csrf_rejected", "Missing Host header");
    }
    const expectedProtocol = `${request.protocol.toLowerCase()}:`;
    const source = typeof origin === "string" ? origin : referer!;
    if (!isSameOriginUrl(source, expectedProtocol, expectedHost)) {
      return sendError(reply, 403, "csrf_rejected", "Cross-origin request rejected");
    }
  }

  return null;
}

function validateHlsRelativePath(rawWildcard: string, rawUrl: string): string | null {
  // Reject encoded traversal or backslash attempts in raw URL before normalization.
  const lowerUrl = rawUrl.split("?", 1)[0]?.toLowerCase() ?? "";
  if (
    lowerUrl.includes("%2e") ||
    lowerUrl.includes("%2f") ||
    lowerUrl.includes("%5c") ||
    lowerUrl.includes("%00") ||
    lowerUrl.includes("\\")
  ) {
    return null;
  }

  if (
    !rawWildcard ||
    rawWildcard.includes("\0") ||
    rawWildcard.includes("\\") ||
    rawWildcard.startsWith("/")
  ) {
    return null;
  }

  const segments = rawWildcard.split("/");
  if (segments.length === 0 || segments.length > 3) {
    return null;
  }
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || !HLS_SEGMENT_RE.test(segment)) {
      return null;
    }
  }

  const ext = path.extname(segments[segments.length - 1] ?? "").toLowerCase();
  if (ext !== ".m3u8" && ext !== ".ts") {
    return null;
  }

  return segments.join("/");
}

function parseHlsRequestPath(request: FastifyRequest):
  | { ok: true; leaseId: string; generationId: string; safeRelativePath: string }
  | { ok: false; statusCode: number; code: string; message: string } {
  const params = request.params as {
    leaseId?: string;
    generationId?: string;
    "*"?: string;
  };
  const leaseId = params.leaseId ?? "";
  const generationId = params.generationId ?? "";
  const wildcard = params["*"] ?? "";

  if (!LEASE_ID_PARAM_RE.test(leaseId) || !GENERATION_ID_PARAM_RE.test(generationId)) {
    return {
      ok: false,
      statusCode: 400,
      code: "invalid_path",
      message: "Invalid HLS path parameters",
    };
  }

  const safeRelativePath = validateHlsRelativePath(wildcard, request.url);
  if (!safeRelativePath) {
    return {
      ok: false,
      statusCode: 400,
      code: "invalid_path",
      message: "Invalid HLS file path",
    };
  }

  return { ok: true, leaseId, generationId, safeRelativePath };
}

export function resolveWebRoot(moduleUrl: string = import.meta.url): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  return path.resolve(moduleDir, "../../web/dist");
}

export function createApp(options: CreateAppOptions = {}): FastifyInstance {
  const runtime = options.runtime ?? null;
  const allowedHosts = parseAllowedHosts(options.allowedHosts);
  const readTunerStatus = createTunerStatusReader();
  const trustProxyOption = options.trustProxy ?? false;
  const trustProxyHops = options.trustProxyHops ?? 1;
  const trustProxySecret = options.trustProxySecret ?? null;
  const trustProxy = scopeTrustProxy(trustProxyOption, trustProxyHops, trustProxySecret);
  const hlsRateLimitKeyGenerator = createHlsRateLimitKeyGenerator(
    trustProxyOption !== false,
    trustProxySecret,
  );
  const enableLogger = options.logger ?? process.env.NODE_ENV === "production";

  const app = Fastify({
    logger: enableLogger
      ? {
          ...(options.logStream ? { stream: options.logStream } : {}),
          redact: {
            paths: LOG_REDACT_PATHS,
            censor: "[REDACTED]",
          },
        }
      : false,
    // Default access and not-found messages include raw URLs (HLS capabilities).
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy,
    bodyLimit: 16 * 1024,
  });

  if (enableLogger) {
    app.addHook("onResponse", async (request, reply) => {
      request.log.info({
        method: request.method,
        route: request.routeOptions.url ?? "unmatched",
        statusCode: reply.statusCode,
        responseTime: reply.elapsedTime,
      }, "request completed");
    });
  }

  if (runtime) {
    app.addHook("onClose", async () => {
      await runtime.close();
    });
  }

  app.setErrorHandler((error, request, reply) => {
    const statusCode =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;

    if (statusCode === 413) {
      return sendError(reply, 413, "payload_too_large", "Request payload too large");
    }
    if (statusCode === 415) {
      return sendError(reply, 415, "unsupported_media_type", "Unsupported media type");
    }
    if (statusCode === 429) {
      return sendError(
        reply,
        429,
        "rate_limited",
        "Too many HLS asset requests. Try again shortly.",
      );
    }
    if (statusCode === 400) {
      return sendError(reply, 400, "invalid_request", "Invalid request");
    }
    if (statusCode >= 400 && statusCode < 500) {
      return sendError(reply, statusCode, "request_error", "Request failed");
    }

    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const errorCode = typeof code === "string" && SAFE_HTTP_ERROR_CODES.has(code) ? code : "unexpected";
    request.log.error({ route: request.routeOptions.url ?? "unmatched", errorCode }, "request failed");
    return sendError(reply, 500, "internal_error", "Internal server error");
  });

  // Reject cross-site browser reads and require a live capability before HLS
  // requests reach the quota. Headerless native/CLI clients remain supported,
  // but made-up paths cannot consume the playback bucket.
  app.addHook("onRequest", async (request, reply) => {
    if (!isAllowedHost(request.host, allowedHosts)) {
      return sendError(reply, 403, "host_not_allowed", "Request host is not allowed");
    }
    const method = request.method.toUpperCase();
    const route = request.routeOptions.url ?? "";
    const isHlsRead =
      (method === "GET" || method === "HEAD") &&
      route === "/hls/:leaseId/:generationId/*";
    if (isHlsRead) {
      const crossSiteRejection = rejectCrossSiteRequest(request, reply);
      if (crossSiteRejection) {
        return crossSiteRejection;
      }

      const parsed = parseHlsRequestPath(request);
      if (!parsed.ok) {
        return sendError(reply, parsed.statusCode, parsed.code, parsed.message);
      }

      const active = requireRuntime(runtime, reply);
      if (!active) {
        return;
      }
      const streamStatus = active.streamManager.status(parsed.leaseId, parsed.generationId);
      if (
        !streamStatus ||
        streamStatus.leaseId !== parsed.leaseId ||
        streamStatus.generationId !== parsed.generationId
      ) {
        return sendError(reply, 404, "not_found", "Active HLS generation not found");
      }
      return;
    }

    if (method === "GET" || method === "HEAD") {
      if (route === "/api/tuners" || route === "/api/channels") {
        return rejectCrossSiteRequest(request, reply);
      }
      return;
    }
    if (method === "OPTIONS" || !route.startsWith("/api/")) {
      return;
    }

    const contentType = request.headers["content-type"];
    const allowEmptyBody =
      EMPTIBLE_JSON_ROUTE_RE.test(route) &&
      contentType === undefined &&
      isEmptyBodyRequest(request);

    if (!allowEmptyBody && !isJsonContentType(contentType)) {
      return sendError(
        reply,
        415,
        "unsupported_media_type",
        "Content-Type must be application/json",
      );
    }

    return rejectCrossSiteRequest(request, reply);
  });

  app.get("/api/health", async () =>
    healthResponseSchema.parse({ status: "ok", service: "subcarrier" }),
  );

  app.get("/api/health/live", async () =>
    healthResponseSchema.parse({ status: "ok", service: "subcarrier" }),
  );

  app.get("/api/health/ready", async (_request, reply) => {
    if (!runtime) {
      return reply.code(503).send({
        status: "not_ready",
        service: "subcarrier",
        reason: "unconfigured",
      });
    }
    try {
      const initializedProfile = runtime.init ? await runtime.init() : null;
      const transcodeProfile = runtime.getTranscodeProfile?.() ?? initializedProfile;
      if (transcodeProfile && !transcodeProfile.ready) {
        return reply.code(503).send({
          status: "not_ready",
          service: "subcarrier",
          reason: "transcode_unavailable",
          transcode: toPublicTranscodeStatus(transcodeProfile),
        });
      }

      let snapshot = runtime.catalog.getSnapshot();
      if (!snapshot.device) {
        snapshot = await runtime.catalog.refreshCatalogMetadata();
      }
      if (!snapshot.device) {
        return reply.code(503).send({
          status: "not_ready",
          service: "subcarrier",
          reason: "upstream_unavailable",
        });
      }
      return reply.code(200).send({
        status: "ready",
        service: "subcarrier",
        device: {
          friendlyName: snapshot.device.friendlyName,
          modelNumber: snapshot.device.modelNumber,
          tunerCount: snapshot.device.tunerCount,
        },
        ...(transcodeProfile
          ? { transcode: toPublicTranscodeStatus(transcodeProfile) }
          : {}),
      });
    } catch {
      return reply.code(503).send({
        status: "not_ready",
        service: "subcarrier",
        reason: "upstream_unavailable",
      });
    }
  });

  app.get("/api/channels", async (_request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }
    try {
      const snapshot = await active.catalog.getCatalog();
      syncBrokerTunerIds(active, snapshot.device?.tunerCount);
      return reply.code(200).send({
        device: snapshot.device,
        channels: snapshot.channels.map((ch) => ({
          channelId: ch.guideNumber,
          guideNumber: ch.guideNumber,
          guideName: ch.guideName,
          affiliate: ch.affiliate,
          imageUrl: ch.imageUrl,
          videoCodec: ch.videoCodec,
          audioCodec: ch.audioCodec,
          hd: ch.hd,
          favorite: ch.favorite,
          drm: ch.drm,
          current: ch.current,
          next: ch.next,
        })),
        defaultChannelFilter: active.defaultChannelFilter,
        catalogUpdatedAt: snapshot.catalogUpdatedAt,
        guideUpdatedAt: snapshot.guideUpdatedAt,
        guideStatus: snapshot.guideStatus,
        guideError: snapshot.guideError,
      });
    } catch {
      return sendError(
        reply,
        503,
        "upstream_unavailable",
        "Unable to load channel catalog",
      );
    }
  });

  app.get("/api/tuners", async (_request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }
    try {
      const hwStatuses = await readTunerStatus(active);
      const brokerSnapshot = active.broker.getSnapshot();

      const hwByTuner = new Map(hwStatuses.map((s) => [s.resource, s]));
      const leaseByTuner = new Map(
        brokerSnapshot.leases.map((lease) => [lease.tunerId, lease]),
      );
      const managerOccupiedTuners = new Set<string>(
        active.streamManager.getOccupiedTuners?.() ?? [],
      );

      const tunerIdSet = new Set<string>(brokerSnapshot.tunerIds);
      for (const hw of hwStatuses) {
        tunerIdSet.add(hw.resource);
      }
      for (const tunerId of managerOccupiedTuners) {
        tunerIdSet.add(tunerId);
      }

      const summary = {
        total: 0,
        idle: 0,
        leased: 0,
        grace: 0,
        external: 0,
      };

      const tuners = [...tunerIdSet].map((tunerId) => {
        const hw = hwByTuner.get(tunerId);
        const lease = leaseByTuner.get(tunerId);
        summary.total += 1;

        if (lease) {
          const state = lease.inGracePeriod ? "grace" : "leased";
          summary[state] += 1;
          return {
            tunerId,
            state,
            channelId: lease.channelId,
            channelName: hw?.channelName ?? null,
            viewerCount: lease.viewerIds.length,
            quality: lease.quality ?? null,
            signalStrengthPercent: hw?.signalStrengthPercent ?? null,
            signalQualityPercent: hw?.signalQualityPercent ?? null,
            symbolQualityPercent: hw?.symbolQualityPercent ?? null,
          };
        }

        if (hw?.busy) {
          summary.external += 1;
          return {
            tunerId,
            state: "external" as const,
            channelId: hw.channelNumber,
            channelName: hw.channelName,
            viewerCount: 0,
            quality: null,
            signalStrengthPercent: hw.signalStrengthPercent,
            signalQualityPercent: hw.signalQualityPercent,
            symbolQualityPercent: hw.symbolQualityPercent,
          };
        }

        if (managerOccupiedTuners.has(tunerId)) {
          summary.external += 1;
          return {
            tunerId,
            state: "external" as const,
            channelId: null,
            channelName: null,
            viewerCount: 0,
            quality: null,
            signalStrengthPercent: hw?.signalStrengthPercent ?? null,
            signalQualityPercent: hw?.signalQualityPercent ?? null,
            symbolQualityPercent: hw?.symbolQualityPercent ?? null,
          };
        }

        summary.idle += 1;
        return {
          tunerId,
          state: "idle" as const,
          channelId: null,
          channelName: null,
          viewerCount: 0,
          quality: null,
          signalStrengthPercent: hw?.signalStrengthPercent ?? null,
          signalQualityPercent: hw?.signalQualityPercent ?? null,
          symbolQualityPercent: hw?.symbolQualityPercent ?? null,
        };
      });

      return reply.code(200).send({ tuners, summary });
    } catch {
      return sendError(
        reply,
        503,
        "upstream_unavailable",
        "Unable to query tuner status",
      );
    }
  });

  app.post("/api/watch", async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const parsed = watchRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, "invalid_request", "Invalid watch request payload");
    }

    const { channelId, quality, replacementLeaseId } = parsed.data;
    let replacement: { viewerToken: string; leaseId: string } | undefined;
    if (replacementLeaseId !== undefined) {
      const token = extractBearerToken(request);
      if (!token) {
        return sendError(reply, 401, "unauthorized", "Missing or invalid Bearer token");
      }
      if (active.broker.getSession(token)?.leaseId !== replacementLeaseId) {
        return sendBrokerError(reply, "not_found");
      }
      replacement = { viewerToken: token, leaseId: replacementLeaseId };
    }
    const valid = await validateChannelInCatalog(active, channelId, reply);
    if (!valid) {
      return;
    }

    const result = await active.broker.tune({
      channelId,
      ...(quality !== undefined ? { quality } : {}),
      ...(replacement ? { replacement } : {}),
    });
    if (!result.ok) {
      return sendBrokerError(reply, result.reason);
    }

    return reply.code(200).send(
      buildSessionResponse(active, result.session, { includeToken: true }),
    );
  });

  app.post("/api/watch/:leaseId/heartbeat", async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const params = leaseIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, 400, "invalid_request", "Invalid leaseId");
    }

    const token = extractBearerToken(request);
    if (!token) {
      return sendError(reply, 401, "unauthorized", "Missing or invalid Bearer token");
    }

    const result = await active.broker.heartbeat(token, {
      expectedLeaseId: params.data.leaseId,
    });
    if (!result.ok) {
      return sendBrokerError(reply, result.reason);
    }

    return reply.code(200).send(
      buildSessionResponse(active, result.session, { includeToken: false }),
    );
  });

  app.post("/api/watch/:leaseId/leave", async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const params = leaseIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, 400, "invalid_request", "Invalid leaseId");
    }

    const token = extractBearerToken(request);
    if (!token) {
      return sendError(reply, 401, "unauthorized", "Missing or invalid Bearer token");
    }

    const result = await active.broker.leave(token, {
      expectedLeaseId: params.data.leaseId,
    });
    if (!result.ok) {
      return sendBrokerError(reply, result.reason);
    }

    return reply.code(200).send({ ok: true, leaseId: params.data.leaseId });
  });

  app.post("/api/watch/:leaseId/channel", async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const params = leaseIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, 400, "invalid_request", "Invalid leaseId");
    }

    const token = extractBearerToken(request);
    if (!token) {
      return sendError(reply, 401, "unauthorized", "Missing or invalid Bearer token");
    }

    const current = active.broker.getSession(token);
    if (!current || current.leaseId !== params.data.leaseId) {
      return sendError(reply, 404, "session_not_found", "Watch session not found");
    }

    if (current.role !== "controller") {
      return sendBrokerError(reply, "forbidden");
    }

    const parsed = changeChannelRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, "invalid_request", "Invalid channel change payload");
    }

    const valid = await validateChannelInCatalog(active, parsed.data.channelId, reply);
    if (!valid) {
      return;
    }

    const result = await active.broker.changeChannel(token, parsed.data.channelId, {
      expectedLeaseId: params.data.leaseId,
      controllerOnly: true,
      isAbandoned: () => reply.raw.destroyed,
      ...(parsed.data.quality !== undefined ? { quality: parsed.data.quality } : {}),
    });
    if (!result.ok) {
      return sendBrokerError(reply, result.reason);
    }

    return reply.code(200).send(
      buildSessionResponse(active, result.session, { includeToken: false }),
    );
  });

  app.post("/api/watch/:leaseId/quality", async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const params = leaseIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return sendError(reply, 400, "invalid_request", "Invalid leaseId");
    }

    const token = extractBearerToken(request);
    if (!token) {
      return sendError(reply, 401, "unauthorized", "Missing or invalid Bearer token");
    }

    const parsed = changeQualityRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, "invalid_request", "Invalid quality change payload");
    }

    const current = active.broker.getSession(token);
    if (!current || current.leaseId !== params.data.leaseId) {
      return sendBrokerError(reply, "not_found");
    }
    if (current.role !== "controller") {
      return sendBrokerError(reply, "forbidden");
    }

    const result = await active.broker.changeQuality(token, parsed.data.quality, {
      expectedLeaseId: params.data.leaseId,
      isAbandoned: () => reply.raw.destroyed,
    });
    if (!result.ok) {
      return sendBrokerError(reply, result.reason);
    }

    return reply.code(200).send(
      buildSessionResponse(active, result.session, { includeToken: false }),
    );
  });

  // v1 HLS assets use anonymous capability URLs: leaseId (UUID) and generationId
  // are unguessable and never exposed in /api/tuners or other enumeration APIs.
  // Separate HLS auth headers/cookies are intentionally omitted in v1 to keep
  // hls.js and native HLS playback simple.
  void app.register(async (hlsApp) => {
    await hlsApp.register(rateLimit, {
      global: false,
    });

    hlsApp.get(
      "/hls/:leaseId/:generationId/*",
      {
        onRequest: hlsApp.rateLimit({
          max: 600,
          timeWindow: "1 minute",
          keyGenerator: hlsRateLimitKeyGenerator,
        }),
      },
      async (request, reply) => {
    const active = requireRuntime(runtime, reply);
    if (!active) {
      return;
    }

    const parsed = parseHlsRequestPath(request);
    if (!parsed.ok) {
      return sendError(reply, parsed.statusCode, parsed.code, parsed.message);
    }
    const { leaseId, generationId, safeRelativePath } = parsed;

    const streamStatus = active.streamManager.status(leaseId, generationId);
    if (
      !streamStatus ||
      streamStatus.leaseId !== leaseId ||
      streamStatus.generationId !== generationId
    ) {
      return sendError(reply, 404, "not_found", "Active HLS generation not found");
    }

    const resolvedRoot = path.resolve(streamStatus.generationDir);
    const candidatePath = path.resolve(resolvedRoot, safeRelativePath);
    const relative = path.relative(resolvedRoot, candidatePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return sendError(reply, 400, "invalid_path", "HLS path escapes generation directory");
    }

    let realRoot: string;
    let realTarget: string;
    try {
      [realRoot, realTarget] = await Promise.all([
        realpath(resolvedRoot),
        realpath(candidatePath),
      ]);
    } catch {
      return sendError(reply, 404, "not_found", "HLS asset not found");
    }

    const realRelative = path.relative(realRoot, realTarget);
    if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
      return sendError(reply, 403, "forbidden", "HLS path escapes generation directory");
    }

    let handle: FileHandle;
    try {
      handle = await open(realTarget, "r");
    } catch {
      return sendError(reply, 404, "not_found", "HLS asset not found");
    }

    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close().catch(() => {});
        return sendError(reply, 404, "not_found", "HLS asset not found");
      }
    } catch {
      await handle.close().catch(() => {});
      return sendError(reply, 404, "not_found", "HLS asset not found");
    }

    const ext = path.extname(safeRelativePath).toLowerCase();
    reply.header("x-content-type-options", "nosniff");
    if (ext === ".m3u8") {
      reply.type("application/vnd.apple.mpegurl; charset=utf-8");
      reply.header("cache-control", "no-store");
    } else {
      reply.type("video/mp2t");
      reply.header("cache-control", "private, max-age=30, immutable");
    }

    try {
      return reply.send(handle.createReadStream({ autoClose: true }));
    } catch {
      await handle.close().catch(() => {});
      return sendError(reply, 500, "internal_error", "Internal server error");
    }
      },
    );
  });

  const webRoot = options.webRoot ?? resolveWebRoot();
  if (existsSync(webRoot)) {
    app.addHook("onSend", async (_request, reply, payload) => {
      const contentType = reply.getHeader("content-type");
      if (typeof contentType === "string" && /^text\/html(?:;|$)/i.test(contentType)) {
        reply.header("content-security-policy", "frame-ancestors 'none'");
        reply.header("x-frame-options", "DENY");
      }
      return payload;
    });
    void app.register(fastifyStatic, { root: webRoot, prefix: "/" });
    app.get("/", async (_request, reply) => reply.sendFile("index.html"));
  }

  return app;
}

export function buildApp(options: CreateAppOptions = {}): FastifyInstance {
  return createApp(options);
}
