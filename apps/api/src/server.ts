import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config.js";

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

export interface SignalTarget {
  on(signal: (typeof SHUTDOWN_SIGNALS)[number], listener: () => void): unknown;
  off(signal: (typeof SHUTDOWN_SIGNALS)[number], listener: () => void): unknown;
}

export interface StartServerOptions {
  app?: FastifyInstance;
  env?: NodeJS.ProcessEnv;
  signalTarget?: SignalTarget;
}

function reportError(app: FastifyInstance, env: NodeJS.ProcessEnv, error: unknown) {
  app.log.error(error);
  if (env.NODE_ENV !== "production") {
    console.error(error);
  }
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<FastifyInstance | undefined> {
  const env = options.env ?? process.env;
  const app = options.app ?? buildApp();
  const signalTarget = options.signalTarget ?? process;

  let closing = false;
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
    void app.close().catch((error: unknown) => {
      reportError(app, env, error);
      process.exitCode = 1;
    });
  };

  app.addHook("onClose", async () => {
    detachSignals();
  });

  try {
    const { host, port } = loadServerConfig(env);
    await app.listen({ host, port });
    for (const signal of SHUTDOWN_SIGNALS) {
      signalTarget.on(signal, onShutdownSignal);
    }
    return app;
  } catch (error) {
    detachSignals();
    reportError(app, env, error);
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
