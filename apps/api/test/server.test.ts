import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadAppConfig } from "../src/config.js";
import { createRuntime } from "../src/runtime.js";
import { createFastifyStreamLogger, startServer } from "../src/server.js";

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

  it("initializes runtime transcode probe on startup, logs without device path, and serves live=200 ready=503 when unready", async () => {
    const port = await getFreePort();
    const signalTarget = new EventEmitter();
    const probeTranscode = vi.fn(async () => ({
      requested: "vaapi" as const,
      active: "vaapi" as const,
      fallbackPolicy: "fail" as const,
      fallbackActive: false,
      ready: false,
      devicePath: "/dev/dri/renderD128",
      reason: "device_unavailable" as const,
      diagnostic: "render node missing",
    }));

    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
      TRANSCODE_HW_ACCEL: "vaapi",
    });
    const runtime = createRuntime(config, { probeTranscode });
    const app = buildApp({ runtime });
    const errorLogSpy = vi.spyOn(app.log, "error");

    const started = await startServer({
      app,
      runtime,
      env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
      signalTarget,
    });

    expect(started).toBe(app);
    expect(probeTranscode).toHaveBeenCalledTimes(1);
    expect(errorLogSpy).toHaveBeenCalledTimes(1);
    const loggedPayload = JSON.stringify(errorLogSpy.mock.calls[0]);
    expect(loggedPayload).toContain("vaapi");
    expect(loggedPayload).not.toContain("/dev/dri/renderD128");

    try {
      const live = await app.inject({ method: "GET", url: "/api/health/live" });
      expect(live.statusCode).toBe(200);

      const ready = await app.inject({ method: "GET", url: "/api/health/ready" });
      expect(ready.statusCode).toBe(503);
      expect(ready.json()).toEqual({
        status: "not_ready",
        service: "subcarrier",
        reason: "transcode_unavailable",
        transcode: {
          requested: "vaapi",
          active: "vaapi",
          fallbackActive: false,
        },
      });
    } finally {
      await app.close();
    }
  });

  it("aborts in-flight hardware probe and skips listen when SIGTERM arrives during runtime.init()", async () => {
    const port = await getFreePort();
    const signalTarget = new EventEmitter();
    let probeStarted!: () => void;
    const probeStartedPromise = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    let observedAbort = false;

    const probeTranscode = vi.fn(
      async (input: { signal?: AbortSignal }) =>
        await new Promise<{
          requested: "vaapi";
          active: "vaapi";
          fallbackPolicy: "fail";
          fallbackActive: false;
          ready: false;
          reason: "probe_failed";
          diagnostic: string;
        }>((resolve) => {
          probeStarted();
          input.signal?.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              resolve({
                requested: "vaapi",
                active: "vaapi",
                fallbackPolicy: "fail",
                fallbackActive: false,
                ready: false,
                reason: "probe_failed",
                diagnostic: "aborted",
              });
            },
            { once: true },
          );
        }),
    );

    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
      TRANSCODE_HW_ACCEL: "vaapi",
    });
    const runtime = createRuntime(config, { probeTranscode });
    const app = buildApp({ runtime });
    const listenSpy = vi.spyOn(app, "listen");

    const startPromise = startServer({
      app,
      runtime,
      env: { HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "test" },
      signalTarget,
    });

    await probeStartedPromise;
    expect(signalTarget.listenerCount("SIGTERM")).toBe(1);
    expect(signalTarget.listenerCount("SIGINT")).toBe(1);

    signalTarget.emit("SIGTERM");
    const started = await startPromise;

    expect(started).toBeUndefined();
    expect(observedAbort).toBe(true);
    expect(listenSpy).not.toHaveBeenCalled();
    expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
    expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    expect(process.exitCode).toBeUndefined();
  });

  it("forwards StreamLogger calls to Fastify app.log once app is created", async () => {
    const appRef: { current: ReturnType<typeof buildApp> | undefined } = { current: undefined };
    const streamLogger = createFastifyStreamLogger(() => appRef.current);

    // Safe no-op before Fastify instance exists
    streamLogger.info("before-init");
    streamLogger.warn("before-init-warn", { failedBackend: "vaapi" });
    streamLogger.error("before-init-err");

    const targetApp = buildApp();
    appRef.current = targetApp;
    try {
      const infoSpy = vi.spyOn(targetApp.log, "info");
      const warnSpy = vi.spyOn(targetApp.log, "warn");
      const errorSpy = vi.spyOn(targetApp.log, "error");

      streamLogger.info("stream retuned", {
        leaseId: "lease-secret-1",
        generationId: "gen-secret-2",
        previousGenerationId: "gen-secret-1",
        dirPath: "/tmp/hls/gen-secret-1",
        tunerId: "tuner0",
        channel: "5.1",
      });
      streamLogger.warn("hardware transcode failed before readiness; retrying with cpu fallback", {
        leaseId: "lease-secret-1",
        failedBackend: "vaapi",
        error: "FFmpeg exited before HLS readiness (generation=gen-secret-2, code=1, signal=null).",
        stderrTail:
          "VA-API encode failed writing /tmp/subcarrier/hls/gen-secret-2/720p/seg_00001.ts for /hls/lease-secret-1/gen-secret-2/master.m3u8",
      });
      streamLogger.error("stream stopped unexpectedly");

      expect(infoSpy).toHaveBeenCalledWith(
        { tunerId: "tuner0", channel: "5.1" },
        "stream retuned",
      );
      expect(warnSpy).toHaveBeenCalledWith(
        {
          failedBackend: "vaapi",
          error:
            "FFmpeg exited before HLS readiness (generation=<REDACTED_GENERATION_ID>, code=1, signal=null).",
          stderrTail:
            "VA-API encode failed writing <REDACTED_GENERATION_PATH> for /hls/<REDACTED_LEASE>/<REDACTED_GENERATION>/master.m3u8",
        },
        "hardware transcode failed before readiness; retrying with cpu fallback",
      );
      expect(errorSpy).toHaveBeenCalledWith("stream stopped unexpectedly");
    } finally {
      await targetApp.close();
    }
  });
});
