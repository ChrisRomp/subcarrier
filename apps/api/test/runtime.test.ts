import { describe, expect, it, vi } from "vitest";
import {
  createRuntime,
  createRuntimeFromEnv,
  parseTrustProxy,
  parseTrustProxyHops,
  parseTrustProxySecret,
  scopeTrustProxy,
  scopeTrustProxyToImmediatePeer,
} from "../src/runtime.js";
import { loadAppConfig } from "../src/config.js";

describe("parseTrustProxy", () => {
  it("defaults to false when unset or empty", () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy("")).toBe(false);
    expect(parseTrustProxy("   ")).toBe(false);
  });

  it("parses boolean and CIDR/named proxy values", () => {
    expect(parseTrustProxy("true")).toBe(true);
    expect(parseTrustProxy("TRUE")).toBe(true);
    expect(parseTrustProxy("false")).toBe(false);
    expect(parseTrustProxy("loopback")).toBe("loopback");
    expect(parseTrustProxy("loopback,uniquelocal")).toBe("loopback,uniquelocal");
    expect(parseTrustProxy("127.0.0.1,100.64.0.0/10")).toBe("127.0.0.1,100.64.0.0/10");
  });

  it("requires explicit proxy addresses and an authentication secret for multi-hop", () => {
    const proxyMarker = "edge-proxy-auth-test-value-32-chars!";
    expect(parseTrustProxySecret(undefined)).toBeNull();
    expect(parseTrustProxySecret("")).toBeNull();
    expect(parseTrustProxySecret(proxyMarker)).toBe(proxyMarker);
    expect(() => parseTrustProxySecret("short")).toThrow(/TRUST_PROXY_SECRET/i);
    expect(() => parseTrustProxySecret(` ${proxyMarker}`)).toThrow(/TRUST_PROXY_SECRET/i);

    expect(parseTrustProxyHops(undefined, "127.0.0.1", null)).toBe(1);
    expect(parseTrustProxyHops("1", "loopback,uniquelocal", null)).toBe(1);
    expect(parseTrustProxyHops("2", "127.0.0.1,172.18.0.2", proxyMarker)).toBe(2);

    expect(() => parseTrustProxyHops("2", "loopback,uniquelocal", proxyMarker)).toThrow(
      /explicit.*IP/i,
    );
    expect(() => parseTrustProxyHops("2", "127.0.0.1,172.18.0.2", null)).toThrow(
      /TRUST_PROXY_SECRET/i,
    );
    expect(() => parseTrustProxyHops("2", true, proxyMarker)).toThrow(/TRUST_PROXY=true/i);
    for (const raw of ["0", "-1", "1.5", "6", "nope"]) {
      expect(() => parseTrustProxyHops(raw, "127.0.0.1", proxyMarker)).toThrow(
        /TRUST_PROXY_HOPS/i,
      );
    }
  });

  it("supports an explicit, bounded multi-hop trust predicate", () => {
    const trust = scopeTrustProxy(
      "127.0.0.1,172.18.0.2",
      2,
      "edge-proxyMarker-value-32-characters!",
    );
    expect(typeof trust).toBe("function");
    if (typeof trust !== "function") {
      throw new Error("Expected a trust predicate");
    }

    expect(trust("127.0.0.1", 0)).toBe(true);
    expect(trust("172.18.0.2", 1)).toBe(true);
    expect(trust("172.18.0.2", 0)).toBe(false);
    expect(trust("172.18.0.3", 1)).toBe(false);
    expect(trust("203.0.113.10", 2)).toBe(false);
  });

  it("trusts configured peers only as the immediate proxy hop", () => {
    const trust = scopeTrustProxyToImmediatePeer("loopback,uniquelocal");
    expect(typeof trust).toBe("function");
    if (typeof trust !== "function") {
      throw new Error("Expected a trust predicate");
    }

    expect(trust("127.0.0.1", 0)).toBe(true);
    expect(trust("192.168.1.10", 0)).toBe(true);
    expect(trust("203.0.113.10", 0)).toBe(false);
    expect(trust("192.168.1.10", 1)).toBe(false);
    expect(trust("203.0.113.10", 1)).toBe(false);
  });

  it("limits custom trust predicates to the immediate hop", () => {
    const trust = scopeTrustProxyToImmediatePeer(() => true);
    expect(typeof trust).toBe("function");
    if (typeof trust !== "function") {
      throw new Error("Expected a trust predicate");
    }

    expect(trust("203.0.113.10", 0)).toBe(true);
    expect(trust("203.0.113.11", 1)).toBe(false);
  });

  it("limits TRUST_PROXY=true to the immediate hop", () => {
    const trust = scopeTrustProxyToImmediatePeer(true);
    expect(typeof trust).toBe("function");
    if (typeof trust !== "function") {
      throw new Error("Expected a trust predicate");
    }

    expect(trust("203.0.113.10", 0)).toBe(true);
    expect(trust("203.0.113.11", 1)).toBe(false);
  });

  it("rejects numeric hop counts with a clear error", () => {
    for (const raw of ["0", "1", "2", "-1", " 1 "]) {
      expect(() => parseTrustProxy(raw)).toThrow(/TRUST_PROXY.*numeric/i);
      expect(() => parseTrustProxy(raw)).toThrow(/TRUST_PROXY_HOPS/i);
    }
  });
});

describe("createRuntimeFromEnv", () => {
  it("returns null when HDHOMERUN_URL is missing or whitespace", () => {
    expect(createRuntimeFromEnv({})).toBeNull();
    expect(createRuntimeFromEnv({ HDHOMERUN_URL: "" })).toBeNull();
    expect(createRuntimeFromEnv({ HDHOMERUN_URL: "   " })).toBeNull();
  });

  it("throws when HDHOMERUN_URL is set to an invalid value", () => {
    expect(() =>
      createRuntimeFromEnv({ HDHOMERUN_URL: "ftp://invalid.example.test" }),
    ).toThrow(/HDHOMERUN_URL/i);
  });

  it("builds a wired runtime from valid env and closes broker and streamManager idempotently", async () => {
    const runtime = createRuntimeFromEnv({
      HDHOMERUN_URL: "http://192.168.50.10",
      FAVORITE_CHANNELS: "2.1, 4.1",
      DEFAULT_CHANNEL_FILTER: "all",
      STREAM_HEARTBEAT_INTERVAL_MS: "12000",
      STREAM_IDLE_TIMEOUT_MS: "36000",
      STREAM_IDLE_GRACE_MS: "4000",
    });

    expect(runtime).not.toBeNull();
    if (!runtime) {
      throw new Error("Expected runtime to be created");
    }

    expect(runtime.heartbeatIntervalMs).toBe(12_000);
    expect(runtime.defaultChannelFilter).toBe("all");
    expect(typeof runtime.catalog.getCatalog).toBe("function");
    expect(typeof runtime.hdhrClient.getStatus).toBe("function");
    expect(typeof runtime.broker.tune).toBe("function");
    expect(typeof runtime.streamManager.status).toBe("function");

    const disposeSpy = vi.spyOn(runtime.broker, "dispose");
    const shutdownSpy = vi.spyOn(runtime.streamManager, "shutdown");

    await runtime.close();
    await runtime.close();

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(shutdownSpy).toHaveBeenCalledTimes(1);
  });

  it("creates runtime directly from AppConfig", async () => {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
    });
    const runtime = createRuntime(config);
    expect(runtime.heartbeatIntervalMs).toBe(config.streamHeartbeatIntervalMs);
    expect(runtime.defaultChannelFilter).toBe("favorites");
    await runtime.close();
  });

  it("unions streamManager occupied tuners with HDHR busy tuners so broker skips manager-only stopping reservations", async () => {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
    });
    const runtime = createRuntime(config);
    runtime.broker.setTunerIds(["tuner0", "tuner1", "tuner2"]);

    vi.spyOn(runtime.hdhrClient, "getStatus").mockResolvedValue([
      {
        resource: "tuner0",
        busy: false,
        channelNumber: null,
        channelName: null,
        signalStrengthPercent: null,
        signalQualityPercent: null,
        symbolQualityPercent: null,
      },
      {
        resource: "tuner1",
        busy: true,
        channelNumber: "4.1",
        channelName: "NBC",
        signalStrengthPercent: 90,
        signalQualityPercent: 90,
        symbolQualityPercent: 100,
      },
      {
        resource: "tuner2",
        busy: false,
        channelNumber: null,
        channelName: null,
        signalStrengthPercent: null,
        signalQualityPercent: null,
        symbolQualityPercent: null,
      },
    ]);

    const managerWithStart = runtime.streamManager as typeof runtime.streamManager & {
      getOccupiedTuners: () => string[];
      start: (req: { leaseId: string; tunerId: string; channel: string }) => Promise<{
        generationId: string;
      }>;
    };

    const occupiedSpy = vi
      .spyOn(managerWithStart, "getOccupiedTuners")
      .mockReturnValue(["tuner0"]);
    const startSpy = vi
      .spyOn(managerWithStart, "start")
      .mockImplementation(async (req) => ({
        generationId: `gen-${req.tunerId}-0001`,
      }));

    const result = await runtime.broker.tune({ channelId: "2.1" });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error("Expected tune to succeed on tuner2");
    }
    expect(result.session.tunerId).toBe("tuner2");
    expect(occupiedSpy).toHaveBeenCalledTimes(1);
    expect(startSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tunerId: "tuner2",
        channel: "2.1",
      }),
    );

    // When only manager-reserved (tuner0) and HDHR-busy (tuner1) remain, broker reports busy.
    runtime.broker.setTunerIds(["tuner0", "tuner1"]);
    const busyResult = await runtime.broker.tune({ channelId: "7.1" });
    expect(busyResult).toEqual({ ok: false, reason: "busy" });

    await runtime.close();
  });

  it("wires streamManager onConfirmedStop to broker.handleConfirmedStop", async () => {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
    });
    const runtime = createRuntime(config);

    const brokerWithConfirmedStop = runtime.broker as typeof runtime.broker & {
      handleConfirmedStop: (leaseId: string, generationId: string) => Promise<void>;
    };
    const handleConfirmedStopSpy = vi
      .spyOn(brokerWithConfirmedStop, "handleConfirmedStop")
      .mockResolvedValue(undefined);

    const onConfirmedStop = (
      runtime.streamManager as unknown as {
        onConfirmedStop?: (event: {
          leaseId: string;
          generationId: string;
          tunerId: string;
          channel: string;
        }) => void | Promise<void>;
      }
    ).onConfirmedStop;

    expect(typeof onConfirmedStop).toBe("function");
    await onConfirmedStop?.({
      leaseId: "lease-confirmed-1",
      generationId: "gen-confirmed-1",
      tunerId: "tuner0",
      channel: "2.1",
    });

    expect(handleConfirmedStopSpy).toHaveBeenCalledTimes(1);
    expect(handleConfirmedStopSpy).toHaveBeenCalledWith("lease-confirmed-1", "gen-confirmed-1");

    await runtime.close();
  });

  it("wires probeTranscode with HW transcode config, caches runtime.init() single-flight, and exposes getTranscodeProfile()", async () => {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
      FFMPEG_BIN: "/usr/local/bin/ffmpeg",
      TRANSCODE_HW_ACCEL: "vaapi",
      TRANSCODE_HW_FALLBACK: "fail",
      TRANSCODE_HW_DEVICE: "/dev/dri/renderD129",
    });

    const probeTranscode = vi.fn(async () => ({
      requested: "vaapi" as const,
      active: "vaapi" as const,
      fallbackPolicy: "fail" as const,
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD129",
      vaapi: { lowPower: true, rateControl: "vbr" as const },
    }));

    const runtime = createRuntime(config, { probeTranscode });
    expect(runtime.getTranscodeProfile?.()).toBeNull();

    const [p1, p2] = await Promise.all([runtime.init!(), runtime.init!()]);
    expect(probeTranscode).toHaveBeenCalledTimes(1);
    expect(probeTranscode).toHaveBeenCalledWith({
      ffmpegPath: "/usr/local/bin/ffmpeg",
      mode: "vaapi",
      fallbackPolicy: "fail",
      devicePath: "/dev/dri/renderD129",
      signal: expect.any(AbortSignal),
    });
    expect(p1).toEqual(p2);
    expect(runtime.getTranscodeProfile?.()).toEqual(p1);

    await runtime.close();
  });

  it("forwards custom logger to streamManager", async () => {
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
    });
    const runtime = createRuntime(config, { logger });

    const managerLogger = (
      runtime.streamManager as unknown as {
        logger?: typeof logger;
      }
    ).logger;
    expect(managerLogger).toBe(logger);
    managerLogger?.warn("hardware transcode failed before readiness; retrying with cpu fallback", {
      failedBackend: "vaapi",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "hardware transcode failed before readiness; retrying with cpu fallback",
      { failedBackend: "vaapi" },
    );

    await runtime.close();
  });
});
