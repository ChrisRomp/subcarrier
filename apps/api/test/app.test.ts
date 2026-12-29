import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp, resolveWebRoot } from "../src/app.js";
import { loadAppConfig } from "../src/config.js";
import { createRuntime } from "../src/runtime.js";
import type { ResolvedTranscodeProfile } from "../src/streaming/index.js";

describe("GET /api/health", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  it("returns the service health payload", async () => {
    app = buildApp();

    const response = await app.inject({ method: "GET", url: "/api/health" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ok", service: "subcarrier" });
  });
});

it("logs route templates and status without playback capabilities or query strings", async () => {
  const output: string[] = [];
  const app = buildApp({
    logger: true,
    logStream: new Writable({ write(chunk, _encoding, done) {
      output.push(String(chunk));
      done();
    } }),
    webRoot: "/nonexistent/web-root",
  });
  try {
    app.get("/test/safe-error", () => {
      throw Object.assign(new Error("private-error-detail"), { code: "EIO" });
    });
    const response = await app.inject({ url: "/hls/lease-log-fixture/gen-log-fixture/master.m3u8?diagnostic=query-fixture" });
    expect(response.statusCode).toBe(503);
    await app.inject({ url: "/not-found?diagnostic=query-fixture" });
    expect((await app.inject({ url: "/test/safe-error" })).statusCode).toBe(500);
    const logs = output.join("");
    expect(logs).toContain('"route":"/hls/:leaseId/:generationId/*"');
    expect(logs).toContain('"statusCode":503');
    expect(logs).toContain('"errorCode":"EIO"');
    for (const sensitive of ["lease-log-fixture", "gen-log-fixture", "query-fixture", "private-error-detail"]) {
      expect(logs).not.toContain(sensitive);
    }
  } finally {
    await app.close();
  }
});

describe("resolveWebRoot", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves apps/web/dist relative to the server module regardless of process.cwd()", () => {
    vi.spyOn(process, "cwd").mockReturnValue("/nonexistent/cwd");

    const expected = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../web/dist",
    );

    expect(resolveWebRoot()).toBe(expected);
    expect(resolveWebRoot("file:///app/apps/api/dist/app.js")).toBe("/app/apps/web/dist");
  });
});

it("serves the player document only as a top-level page", async () => {
  const webRoot = await mkdtemp(path.join(os.tmpdir(), "subcarrier-web-root-"));
  const app = buildApp({ webRoot });
  const document = "<!doctype html><title>Subcarrier</title>";
  try {
    await writeFile(path.join(webRoot, "index.html"), document);
    for (const url of ["/", "/index.html"]) {
      const response = await app.inject({ url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(document);
      expect(response.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
      expect(response.headers["x-frame-options"]).toBe("DENY");
    }
  } finally {
    await app.close();
    await rm(webRoot, { recursive: true, force: true });
  }
});

describe("hardware transcode readiness and watch error mapping", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    app = undefined;
  });

  function createRuntimeWithTranscode(profile: ResolvedTranscodeProfile) {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://192.168.50.10",
      TRANSCODE_HW_ACCEL: profile.requested,
      TRANSCODE_HW_FALLBACK: profile.fallbackPolicy,
      ...(profile.devicePath ? { TRANSCODE_HW_DEVICE: profile.devicePath } : {}),
    });
    const runtime = createRuntime(config, {
      probeTranscode: async () => profile,
    });
    vi.spyOn(runtime.catalog, "getSnapshot").mockReturnValue({
      device: {
        friendlyName: "HDHomeRun FLEX 4K",
        modelNumber: "HDFX-4K",
        deviceId: "12345678",
        firmwareName: "hdhomerun",
        firmwareVersion: "20240101",
        tunerCount: 2,
      },
      channels: [
        {
          guideNumber: "2.1",
          guideName: "WCBS",
          affiliate: "CBS",
          imageUrl: null,
          videoCodec: "MPEG2",
          audioCodec: "AC3",
          hd: true,
          favorite: true,
          drm: false,
          current: null,
          next: null,
          programs: [],
        },
      ],
      catalogUpdatedAt: 1_700_000_000_000,
      guideUpdatedAt: null,
      guideStatus: "unavailable",
      guideError: null,
    });
    vi.spyOn(runtime.catalog, "getCatalog").mockImplementation(async () =>
      runtime.catalog.getSnapshot(),
    );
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
        busy: false,
        channelNumber: null,
        channelName: null,
        signalStrengthPercent: null,
        signalQualityPercent: null,
        symbolQualityPercent: null,
      },
    ]);
    return runtime;
  }

  it("includes transcode summary in 200 GET /api/health/ready without exposing device paths", async () => {
    const runtime = createRuntimeWithTranscode({
      requested: "cpu",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
    });
    app = buildApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      status: "ready",
      service: "subcarrier",
      device: {
        friendlyName: "HDHomeRun FLEX 4K",
        modelNumber: "HDFX-4K",
        tunerCount: 2,
      },
      transcode: {
        requested: "cpu",
        active: "cpu",
        fallbackActive: false,
      },
    });
  });

  it("returns 503 transcode_unavailable from GET /api/health/ready even when HDHomeRun catalog is reachable", async () => {
    const runtime = createRuntimeWithTranscode({
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      devicePath: "/dev/dri/renderD128",
      reason: "device_unavailable",
      diagnostic: "missing /dev/dri/renderD128",
    });
    app = buildApp({ runtime });

    const response = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body).toEqual({
      status: "not_ready",
      service: "subcarrier",
      reason: "transcode_unavailable",
      transcode: {
        requested: "vaapi",
        active: "vaapi",
        fallbackActive: false,
      },
    });
    expect(JSON.stringify(body)).not.toContain("/dev/dri");
  });

  it("reports runtime CPU fallback in GET /api/health/ready after startup probed hardware", async () => {
    const startupProfile: ResolvedTranscodeProfile = {
      requested: "auto",
      active: "vaapi",
      fallbackPolicy: "cpu",
      fallbackActive: false,
      ready: true,
      devicePath: "/dev/dri/renderD128",
      vaapi: { lowPower: false, rateControl: "vbr" },
    };
    const runtime = createRuntimeWithTranscode(startupProfile);
    app = buildApp({ runtime });

    // Before fallback, readiness reports the probed VA-API backend.
    const initialRes = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(initialRes.statusCode).toBe(200);
    expect(initialRes.json().transcode).toEqual({
      requested: "auto",
      active: "vaapi",
      fallbackActive: false,
    });

    // Simulate an active stream having fallen back to CPU on runtime.getTranscodeProfile().
    vi.spyOn(runtime, "getTranscodeProfile").mockReturnValue({
      requested: "auto",
      active: "cpu",
      fallbackPolicy: "cpu",
      fallbackActive: true,
      ready: true,
      devicePath: "/dev/dri/renderD128",
    });

    const fallbackRes = await app.inject({ method: "GET", url: "/api/health/ready" });
    expect(fallbackRes.statusCode).toBe(200);
    const fallbackBody = fallbackRes.json();
    expect(fallbackBody.transcode).toEqual({
      requested: "auto",
      active: "cpu",
      fallbackActive: true,
    });
    expect(JSON.stringify(fallbackBody)).not.toContain("/dev/dri");
  });

  it("maps TranscodeUnavailableError on POST /api/watch to 503 transcode_unavailable and leaves no leaked tuner lease", async () => {
    const runtime = createRuntimeWithTranscode({
      requested: "vaapi",
      active: "vaapi",
      fallbackPolicy: "fail",
      fallbackActive: false,
      ready: false,
      devicePath: "/dev/dri/renderD128",
      reason: "device_unavailable",
      diagnostic: "missing /dev/dri/renderD128",
    });
    app = buildApp({ runtime });

    const response = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: { channelId: "2.1" },
    });

    expect(response.statusCode).toBe(503);
    const body = response.json();
    expect(body.error?.code).toBe("transcode_unavailable");
    expect(JSON.stringify(body)).not.toContain("/dev/dri");
    expect(runtime.broker.getSnapshot().leases).toEqual([]);
    expect(runtime.streamManager.status()).toEqual([]);
  });
});
