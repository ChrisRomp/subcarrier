import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { startServer } from "../src/server.js";

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not determine free port")));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

describe("startServer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it("writes startup errors to stderr when NODE_ENV is not production", async () => {
    const app = buildApp();
    const listenError = new Error("EADDRINUSE");
    vi.spyOn(app, "listen").mockRejectedValue(listenError);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      app,
      env: { HOST: "127.0.0.1", PORT: "8080", NODE_ENV: "development" },
    });

    expect(started).toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalledWith(listenError);
    expect(process.exitCode).toBe(1);
    await app.close();
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "closes Fastify gracefully on %s and detaches signal handlers",
    async (signal) => {
      const app = buildApp();
      const signalTarget = new EventEmitter();
      const closeSpy = vi.spyOn(app, "close");
      const port = await getFreePort();

      try {
        const started = await startServer({
          app,
          env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
          signalTarget,
        });

        expect(started).toBe(app);
        expect(signalTarget.listenerCount("SIGTERM")).toBe(1);
        expect(signalTarget.listenerCount("SIGINT")).toBe(1);

        signalTarget.emit(signal);
        await vi.waitFor(() => {
          expect(closeSpy).toHaveBeenCalledTimes(1);
        });

        expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
        expect(signalTarget.listenerCount("SIGINT")).toBe(0);
      } finally {
        await app.close();
      }
    },
  );

  it("starts gracefully without HDHOMERUN_URL and serves live=200, ready=503", async () => {
    const signalTarget = new EventEmitter();
    const port = await getFreePort();
    const started = await startServer({
      env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
      signalTarget,
    });

    expect(started).toBeDefined();
    if (!started) {
      throw new Error("Expected server to start");
    }

    try {
      const live = await started.inject({ method: "GET", url: "/api/health/live" });
      expect(live.statusCode).toBe(200);

      const ready = await started.inject({ method: "GET", url: "/api/health/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toMatchObject({ reason: "unconfigured" });
    } finally {
      await started.close();
    }
  });

  it("closes injected runtime on SIGTERM and on startup failure", async () => {
    const closeSpy = vi.fn<() => Promise<void>>(async () => {});
    const fakeRuntime = {
      close: closeSpy,
    };
    const app = buildApp();
    const signalTarget = new EventEmitter();
    const port = await getFreePort();

    try {
      const started = await startServer({
        app,
        runtime: fakeRuntime,
        env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
        signalTarget,
      });
      expect(started).toBe(app);

      signalTarget.emit("SIGTERM");
      await vi.waitFor(() => {
        expect(closeSpy).toHaveBeenCalledTimes(1);
      });
    } finally {
      await app.close();
    }

    // Also closes runtime if listen fails
    const closeSpy2 = vi.fn<() => Promise<void>>(async () => {});
    const failingApp = buildApp();
    vi.spyOn(failingApp, "listen").mockRejectedValue(new Error("EADDRINUSE"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const failed = await startServer({
      app: failingApp,
      runtime: { close: closeSpy2 },
      env: { HOST: "127.0.0.1", PORT: "8080", NODE_ENV: "development" },
    });
    expect(failed).toBeUndefined();
    expect(closeSpy2).toHaveBeenCalledTimes(1);
    await failingApp.close();
  });

  it("falls back to console.error in production when startup fails before app is created", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      env: { HOST: "127.0.0.1", PORT: "not-a-port", NODE_ENV: "production" },
    });

    expect(started).toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("closes app on listen failure", async () => {
    const failingApp = buildApp();
    const closeAppSpy = vi.spyOn(failingApp, "close");
    vi.spyOn(failingApp, "listen").mockRejectedValue(new Error("EADDRINUSE"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      app: failingApp,
      env: { HOST: "127.0.0.1", PORT: "8080", NODE_ENV: "test" },
    });

    expect(started).toBeUndefined();
    expect(closeAppSpy).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it("uses injected runtime when building app without calling createRuntimeFromEnv", async () => {
    const port = await getFreePort();
    const signalTarget = new EventEmitter();
    const closeSpy = vi.fn<() => Promise<void>>(async () => {});
    const injectedRuntime = {
      catalog: {
        getSnapshot: () => ({
          device: {
            friendlyName: "Injected HDHR",
            modelNumber: "INJ-4K",
            firmwareName: "fw",
            firmwareVersion: "1",
            deviceId: "AABBCCDD",
            tunerCount: 2,
          },
          channels: [],
          catalogUpdatedAt: 1,
          guideUpdatedAt: null,
          guideStatus: "unavailable" as const,
          guideError: null,
        }),
        getCatalog: async () => injectedRuntime.catalog.getSnapshot(),
        refreshCatalog: async () => injectedRuntime.catalog.getSnapshot(),
        refreshCatalogMetadata: async () => injectedRuntime.catalog.getSnapshot(),
        refreshGuide: async () => injectedRuntime.catalog.getSnapshot(),
      },
      hdhrClient: { getStatus: async () => [] },
      broker: {
        setTunerIds() {},
        tune: async () => ({ ok: false as const, reason: "unavailable" as const }),
        changeChannel: async () => ({ ok: false as const, reason: "not_found" as const }),
        changeQuality: async () => ({ ok: false as const, reason: "not_found" as const }),
        leave: async () => ({ ok: false as const, reason: "not_found" as const }),
        heartbeat: async () => ({ ok: false as const, reason: "not_found" as const }),
        getSession: () => undefined,
        getSnapshot: () => ({ tunerIds: [], leases: [] }),
        dispose() {},
      },
      streamManager: {
        status: ((leaseId?: string) => (leaseId ? null : [])) as never,
        shutdown: async () => {},
      },
      heartbeatIntervalMs: 15_000,
      defaultChannelFilter: "favorites",
      close: closeSpy,
    };

    const started = await startServer({
      runtime: injectedRuntime,
      // Deliberately invalid HDHOMERUN_URL to prove createRuntimeFromEnv is skipped when runtime is injected
      env: {
        HOST: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "test",
        HDHOMERUN_URL: "ftp://should-not-be-parsed",
      },
      signalTarget,
    });

    expect(started).toBeDefined();
    if (!started) {
      throw new Error("Expected server to start with injected runtime");
    }

    try {
      const ready = await started.inject({ method: "GET", url: "/api/health/ready" });
      expect(ready.statusCode).toBe(200);
      expect(ready.json()).toMatchObject({
        status: "ready",
        device: { friendlyName: "Injected HDHR" },
      });
    } finally {
      await started.close();
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("fails startup when multi-hop proxy trust is not explicit and authenticated", async () => {
    const port = await getFreePort();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      env: {
        HOST: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "test",
        TRUST_PROXY: "loopback,uniquelocal",
        TRUST_PROXY_HOPS: "2",
        TRUST_PROXY_SECRET: "edge-secret-value-32-characters!",
      },
    });

    expect(started).toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(String(consoleErrorSpy.mock.calls[0]?.[0])).toMatch(/explicit.*IP/i);
    expect(process.exitCode).toBe(1);
  });

  it("fails startup when TRUST_PROXY is set to a numeric hop count", async () => {
    const port = await getFreePort();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const started = await startServer({
      env: {
        HOST: "127.0.0.1",
        PORT: String(port),
        NODE_ENV: "test",
        TRUST_PROXY: "1",
      },
    });

    expect(started).toBeUndefined();
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(String(consoleErrorSpy.mock.calls[0]?.[0])).toMatch(/TRUST_PROXY/i);
    expect(process.exitCode).toBe(1);
  });
});
