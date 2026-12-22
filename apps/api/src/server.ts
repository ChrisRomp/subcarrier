import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config.js";
import {
  createRuntimeFromEnv,
  parseTrustProxy,
  parseTrustProxyHops,
  parseTrustProxySecret,
  type AppRuntime,
} from "./runtime.js";
import type { StreamLogger } from "./streaming/index.js";

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

export interface SignalTarget {
  on(signal: (typeof SHUTDOWN_SIGNALS)[number], listener: () => void): unknown;
  off(signal: (typeof SHUTDOWN_SIGNALS)[number], listener: () => void): unknown;
}

export interface ClosableRuntime {
  close(): Promise<void>;
}

export interface StartServerOptions {
  app?: FastifyInstance;
  runtime?: AppRuntime | ClosableRuntime | null;
  env?: NodeJS.ProcessEnv;
  signalTarget?: SignalTarget;
}

function isAppRuntime(
  runtime: AppRuntime | ClosableRuntime | null | undefined,
): runtime is AppRuntime {
  return (
    runtime !== null &&
    runtime !== undefined &&
    "catalog" in runtime &&
    "broker" in runtime &&
    "hdhrClient" in runtime &&
    "streamManager" in runtime
  );
}

const STREAM_LOG_SENSITIVE_KEYS = new Set([
  "leaseId",
  "generationId",
  "previousGenerationId",
  "dirPath",
  "generationDir",
  "masterPlaylistPath",
]);

const STREAM_LOG_HLS_CAPABILITY_URL_RE = /(^|[\s"'=(])\/hls\/[^/\s"'?]+\/[^/\s"'?]+/g;
const STREAM_LOG_GENERATION_PATH_RE =
  /[^\s"'=:;,()]*[/\\]gen-[A-Za-z0-9_-]+(?:[/\\][^\s"'=:;,()]*)?/g;
const STREAM_LOG_GENERATION_ID_RE = /\bgen-[A-Za-z0-9_-]+\b/g;

function sanitizeStreamLogString(value: string): string {
  return value
    .replace(STREAM_LOG_HLS_CAPABILITY_URL_RE, "$1/hls/<REDACTED_LEASE>/<REDACTED_GENERATION>")
    .replace(STREAM_LOG_GENERATION_PATH_RE, "<REDACTED_GENERATION_PATH>")
    .replace(STREAM_LOG_GENERATION_ID_RE, "<REDACTED_GENERATION_ID>");
}

function sanitizeStreamLogValue(value: unknown): unknown {
  if (typeof value === "string") {
    return sanitizeStreamLogString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeStreamLogValue(item));
  }
  if (value !== null && typeof value === "object") {
    return sanitizeStreamLogMeta(value as Record<string, unknown>);
  }
  return value;
}

function sanitizeStreamLogMeta(
  meta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!meta) {
    return undefined;
  }
  const filtered: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(meta)) {
    if (STREAM_LOG_SENSITIVE_KEYS.has(key)) {
      continue;
    }
    filtered[key] = sanitizeStreamLogValue(value);
    hasKeys = true;
  }
  return hasKeys ? filtered : undefined;
}

export function createFastifyStreamLogger(
  getApp: () => FastifyInstance | undefined,
): StreamLogger {
  return {
    info(message, meta) {
      const target = getApp();
      if (!target) {
        return;
      }
      const safeMeta = sanitizeStreamLogMeta(meta);
      if (safeMeta) {
        target.log.info(safeMeta, message);
      } else {
        target.log.info(message);
      }
    },
    warn(message, meta) {
      const target = getApp();
      if (!target) {
        return;
      }
      const safeMeta = sanitizeStreamLogMeta(meta);
      if (safeMeta) {
        target.log.warn(safeMeta, message);
      } else {
        target.log.warn(message);
      }
    },
    error(message, meta) {
      const target = getApp();
      if (!target) {
        return;
      }
      const safeMeta = sanitizeStreamLogMeta(meta);
      if (safeMeta) {
        target.log.error(safeMeta, message);
      } else {
        target.log.error(message);
      }
    },
  };
}

function reportError(
  app: FastifyInstance | undefined,
  env: NodeJS.ProcessEnv,
  error: unknown,
) {
  if (app) {
    app.log.error(error);
  }
  if (!app || env.NODE_ENV !== "production") {
    console.error(error);
  }
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<FastifyInstance | undefined> {
  const env = options.env ?? process.env;
  const signalTarget = options.signalTarget ?? process;

  let runtime: ClosableRuntime | null = options.runtime ?? null;
  let app: FastifyInstance | undefined = options.app;
  let runtimeClosed = false;
  let appOwnsRuntime = false;

  const closeRuntimeOnce = async () => {
    if (runtimeClosed || !runtime) {
      return;
    }
    runtimeClosed = true;
    await runtime.close();
  };

  let closing = false;
  let shutdownPromise: Promise<void> | null = null;
  const detachSignals = () => {
    for (const signal of SHUTDOWN_SIGNALS) {
      signalTarget.off(signal, onShutdownSignal);
    }
  };
  const onShutdownSignal = () => {
    if (closing) {
      return;
    }
    closing = true;
    detachSignals();
    const targetApp = app;
    shutdownPromise = (async () => {
      try {
        if (targetApp) {
          await targetApp.close();
        }
        await closeRuntimeOnce();
      } catch (error: unknown) {
        reportError(targetApp, env, error);
        process.exitCode = 1;
      }
    })();
  };

  try {
    const { host, port } = loadServerConfig(env);
    if (!app) {
      let appRuntime: AppRuntime | null;
      if (options.runtime !== undefined) {
        runtime = options.runtime;
        appRuntime = isAppRuntime(options.runtime) ? options.runtime : null;
      } else {
        const createdRuntime = createRuntimeFromEnv(env, {
          logger: createFastifyStreamLogger(() => app),
        });
        runtime = createdRuntime;
        appRuntime = createdRuntime;
      }
      const trustProxy = parseTrustProxy(env.TRUST_PROXY);
      const trustProxySecret = parseTrustProxySecret(env.TRUST_PROXY_SECRET);
      const trustProxyHops = parseTrustProxyHops(
        env.TRUST_PROXY_HOPS,
        trustProxy,
        trustProxySecret,
      );
      app = buildApp({
        runtime: appRuntime,
        trustProxy,
        trustProxyHops,
        trustProxySecret,
        ...(env.ALLOWED_HOSTS !== undefined ? { allowedHosts: env.ALLOWED_HOSTS } : {}),
        logger: env.NODE_ENV === "production",
      });
      appOwnsRuntime = appRuntime !== null;
    }

    app.addHook("onClose", async () => {
      detachSignals();
      if (appOwnsRuntime) {
        runtimeClosed = true;
      } else {
        await closeRuntimeOnce();
      }
    });

    for (const signal of SHUTDOWN_SIGNALS) {
      signalTarget.on(signal, onShutdownSignal);
    }

    if (isAppRuntime(runtime) && runtime.init) {
      const transcodeProfile = await runtime.init();
      if (closing) {
        await shutdownPromise;
        return undefined;
      }
      const logFields = {
        requested: transcodeProfile.requested,
        active: transcodeProfile.active,
        fallbackActive: transcodeProfile.fallbackActive,
        ready: transcodeProfile.ready,
        ...(transcodeProfile.vaapi ? { vaapi: transcodeProfile.vaapi } : {}),
        ...(transcodeProfile.qsv ? { qsv: transcodeProfile.qsv } : {}),
        ...(transcodeProfile.reason ? { reason: transcodeProfile.reason } : {}),
        ...(transcodeProfile.diagnostic ? { diagnostic: transcodeProfile.diagnostic } : {}),
      };
      if (!transcodeProfile.ready) {
        app.log.error(
          { transcode: logFields },
          "hardware transcode unavailable; readiness will report 503",
        );
      } else if (transcodeProfile.fallbackActive) {
        app.log.warn(
          { transcode: logFields },
          "hardware transcode unavailable; fell back to cpu",
        );
      } else {
        app.log.info({ transcode: logFields }, "transcode backend initialized");
      }
    }

    if (closing) {
      await shutdownPromise;
      return undefined;
    }

    await app.listen({ host, port });
    if (closing) {
      await shutdownPromise;
      return undefined;
    }
    return app;
  } catch (error) {
    if (closing) {
      await shutdownPromise;
      return undefined;
    }
    reportError(app, env, error);
    detachSignals();
    if (app) {
      await app.close().catch(() => {});
    }
    await closeRuntimeOnce().catch(() => {});
    process.exitCode = 1;
    return undefined;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMainModule()) {
  await startServer();
}
