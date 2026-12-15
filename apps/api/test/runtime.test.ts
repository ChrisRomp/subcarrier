import { describe, expect, it, vi } from "vitest";
import {
  createRuntime,
  createRuntimeFromEnv,
  parseTrustProxy,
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

  it("rejects numeric hop counts with a clear error", () => {
    for (const raw of ["0", "1", "2", "-1", " 1 "]) {
      expect(() => parseTrustProxy(raw)).toThrow(/TRUST_PROXY.*numeric/i);
      expect(() => parseTrustProxy(raw)).toThrow(/loopback,uniquelocal/i);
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
      STREAM_HEARTBEAT_INTERVAL_MS: "12000",
      STREAM_IDLE_TIMEOUT_MS: "36000",
      STREAM_IDLE_GRACE_MS: "4000",
    });

    expect(runtime).not.toBeNull();
    if (!runtime) {
      throw new Error("Expected runtime to be created");
    }

    expect(runtime.heartbeatIntervalMs).toBe(12_000);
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
    await runtime.close();
  });
});
