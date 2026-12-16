import { z } from "zod";
import { HDHR_TRANSCODE_PROFILES, type HdhrTranscodeProfile } from "./sessions/types.js";

const serverConfigSchema = z.object({
  HOST: z.string().trim().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
});

const CHANNEL_NUMBER_RE = /^[0-9]+(?:\.[0-9]+)?$/;
export const DEFAULT_CHANNEL_FILTERS = ["favorites", "all"] as const;
export type DefaultChannelFilter = (typeof DEFAULT_CHANNEL_FILTERS)[number];
export const TRANSCODE_HW_ACCEL_MODES = ["cpu", "auto", "vaapi", "qsv", "nvenc"] as const;
export type TranscodeHwAccelMode = (typeof TRANSCODE_HW_ACCEL_MODES)[number];
export const TRANSCODE_HW_FALLBACK_POLICIES = ["cpu", "fail"] as const;
export type TranscodeHwFallbackPolicy = (typeof TRANSCODE_HW_FALLBACK_POLICIES)[number];
export const DEFAULT_TRANSCODE_HW_DEVICE = "/dev/dri/renderD128";

const SAFE_HW_DEVICE_PATH_RE = /^\/dev(?:\/[A-Za-z0-9._-]+)+$/;

export function isValidHwDevicePath(raw: string): boolean {
  if (!SAFE_HW_DEVICE_PATH_RE.test(raw)) {
    return false;
  }
  const segments = raw.slice("/dev/".length).split("/");
  return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

export function resolveDefaultHwFallback(
  mode: TranscodeHwAccelMode,
): TranscodeHwFallbackPolicy {
  return mode === "cpu" || mode === "auto" ? "cpu" : "fail";
}
// Minimum headroom after STREAM_HEARTBEAT_INTERVAL_MS before STREAM_IDLE_TIMEOUT_MS:
// 5s initial heartbeat timeout + 2s quick retry delay + 5s retry deadline + 1s safety margin.
const MIN_HEARTBEAT_IDLE_HEADROOM_MS = 13_000;

function createHttpOriginUrlSchema(fieldName: string) {
  return z
    .string({ error: `${fieldName} is required` })
    .trim()
    .min(1, `${fieldName} must not be empty`)
    .superRefine((value, ctx) => {
      if (/\s/.test(value)) {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must not contain whitespace`,
        });
        return;
      }

      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must be a valid http or https URL`,
        });
        return;
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must be a valid http or https URL`,
        });
        return;
      }
      if (!parsed.hostname) {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must include a hostname`,
        });
        return;
      }
      if (parsed.username !== "" || parsed.password !== "") {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must not include credentials`,
        });
        return;
      }
      if (parsed.pathname !== "" && parsed.pathname !== "/") {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must not include a path`,
        });
        return;
      }
      if (
        parsed.search !== "" ||
        parsed.hash !== "" ||
        value.includes("?") ||
        value.includes("#")
      ) {
        ctx.addIssue({
          code: "custom",
          message: `${fieldName} must not include a query string or fragment`,
        });
      }
    })
    .transform((value) => new URL(value).origin);
}

const favoriteChannelsSchema = z
  .string()
  .default("")
  .superRefine((raw, ctx) => {
    for (const part of raw.split(",")) {
      const channel = part.trim();
      if (channel.length > 0 && !CHANNEL_NUMBER_RE.test(channel)) {
        ctx.addIssue({
          code: "custom",
          message: `FAVORITE_CHANNELS contains invalid channel number: ${channel}`,
        });
      }
    }
  })
  .transform((raw) => {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const part of raw.split(",")) {
      const channel = part.trim();
      if (channel.length > 0 && !seen.has(channel)) {
        seen.add(channel);
        result.push(channel);
      }
    }
    return result;
  });

const appConfigSchema = serverConfigSchema
  .extend({
    HDHOMERUN_URL: createHttpOriginUrlSchema("HDHOMERUN_URL"),
    HDHR_API_BASE_URL: createHttpOriginUrlSchema("HDHR_API_BASE_URL").default(
      "https://api.hdhomerun.com",
    ),
    HDHR_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    // Configurable stream open/readiness timeout (routed to streaming manager readinessTimeoutMs).
    STREAM_OPEN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
    GUIDE_REFRESH_INTERVAL_MS: z.coerce.number().int().min(10_000).default(900_000),
    FAVORITE_CHANNELS: favoriteChannelsSchema,
    DEFAULT_CHANNEL_FILTER: z.enum(DEFAULT_CHANNEL_FILTERS).default("favorites"),
    HLS_ROOT: z.string().trim().min(1).default("/tmp/subcarrier/hls"),
    STREAM_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(1_000).default(15_000),
    STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).default(30_000),
    STREAM_IDLE_GRACE_MS: z.coerce.number().int().min(0).default(5_000),
    HDHR_TRANSCODE_PROFILE: z.enum(HDHR_TRANSCODE_PROFILES).default("none"),
    FFMPEG_BIN: z.string().trim().min(1).default("ffmpeg"),
    TRANSCODE_HW_ACCEL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.enum(TRANSCODE_HW_ACCEL_MODES).default("cpu"),
    ),
    TRANSCODE_HW_FALLBACK: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.enum(TRANSCODE_HW_FALLBACK_POLICIES).optional(),
    ),
    TRANSCODE_HW_DEVICE: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .default(DEFAULT_TRANSCODE_HW_DEVICE)
        .refine(isValidHwDevicePath, {
          message:
            "TRANSCODE_HW_DEVICE must be a safe absolute /dev/ device path without traversal or option delimiters",
        }),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.STREAM_IDLE_TIMEOUT_MS < data.STREAM_HEARTBEAT_INTERVAL_MS + MIN_HEARTBEAT_IDLE_HEADROOM_MS) {
      ctx.addIssue({
        code: "custom",
        path: ["STREAM_IDLE_TIMEOUT_MS"],
        message: `STREAM_IDLE_TIMEOUT_MS must exceed STREAM_HEARTBEAT_INTERVAL_MS by at least ${MIN_HEARTBEAT_IDLE_HEADROOM_MS}ms`,
      });
    }
  });

export interface ServerConfig {
  host: string;
  port: number;
}

export interface AppConfig extends ServerConfig {
  hdhomerunUrl: string;
  hdhrApiBaseUrl: string;
  hdhrRequestTimeoutMs: number;
  streamOpenTimeoutMs: number;
  guideRefreshIntervalMs: number;
  favoriteChannels: string[];
  defaultChannelFilter: DefaultChannelFilter;
  hlsRoot: string;
  streamHeartbeatIntervalMs: number;
  streamIdleTimeoutMs: number;
  streamIdleGraceMs: number;
  hdhrTranscodeProfile: HdhrTranscodeProfile;
  ffmpegBin: string;
  transcodeHwAccel: TranscodeHwAccelMode;
  transcodeHwFallback: TranscodeHwFallbackPolicy;
  transcodeHwDevice: string;
}

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const config = serverConfigSchema.parse(env);

  return { host: config.HOST, port: config.PORT };
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const config = appConfigSchema.parse(env);

  return {
    host: config.HOST,
    port: config.PORT,
    hdhomerunUrl: config.HDHOMERUN_URL,
    hdhrApiBaseUrl: config.HDHR_API_BASE_URL,
    hdhrRequestTimeoutMs: config.HDHR_REQUEST_TIMEOUT_MS,
    streamOpenTimeoutMs: config.STREAM_OPEN_TIMEOUT_MS,
    guideRefreshIntervalMs: config.GUIDE_REFRESH_INTERVAL_MS,
    favoriteChannels: config.FAVORITE_CHANNELS,
    defaultChannelFilter: config.DEFAULT_CHANNEL_FILTER,
    hlsRoot: config.HLS_ROOT,
    streamHeartbeatIntervalMs: config.STREAM_HEARTBEAT_INTERVAL_MS,
    streamIdleTimeoutMs: config.STREAM_IDLE_TIMEOUT_MS,
    streamIdleGraceMs: config.STREAM_IDLE_GRACE_MS,
    hdhrTranscodeProfile: config.HDHR_TRANSCODE_PROFILE,
    ffmpegBin: config.FFMPEG_BIN,
    transcodeHwAccel: config.TRANSCODE_HW_ACCEL,
    transcodeHwFallback:
      config.TRANSCODE_HW_FALLBACK ?? resolveDefaultHwFallback(config.TRANSCODE_HW_ACCEL),
    transcodeHwDevice: config.TRANSCODE_HW_DEVICE,
  };
}
