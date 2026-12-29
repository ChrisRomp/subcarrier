import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { CatalogService, CatalogSnapshot } from "../src/hdhr/catalog.js";
import type { AppRuntime, StreamManagerLike, TunerBrokerLike } from "../src/runtime.js";
import type { StreamStatus } from "../src/streaming/index.js";

describe("GET /hls/:leaseId/:generationId/*", () => {
  let tempRoot: string;
  let generationDir: string;
  let app: ReturnType<typeof createApp> | undefined;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "subcarrier-hls-route-"));
    generationDir = path.join(tempRoot, "gen-active-001");
    await mkdir(path.join(generationDir, "720p"), { recursive: true });
    await writeFile(path.join(generationDir, "master.m3u8"), "#EXTM3U\n720p/index.m3u8\n");
    await writeFile(
      path.join(generationDir, "720p", "index.m3u8"),
      "#EXTM3U\nseg_00000.ts\n",
    );
    await writeFile(path.join(generationDir, "720p", "seg_00000.ts"), "FAKE-TS-BYTES");
    await writeFile(path.join(generationDir, "secret.txt"), "do-not-serve");
    await writeFile(path.join(tempRoot, "outside.m3u8"), "#EXTM3U\nOUTSIDE\n");
    await writeFile(path.join(tempRoot, "outside.ts"), "OUTSIDE-TS");
    await symlink(
      path.join(tempRoot, "outside.m3u8"),
      path.join(generationDir, "escape.m3u8"),
    );
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(tempRoot, { recursive: true, force: true });
  });

  function createRuntimeWithStream(status: StreamStatus | null, ...otherStreams: StreamStatus[]): AppRuntime {
    const streams = status ? [status, ...otherStreams] : otherStreams;
    const emptySnapshot: CatalogSnapshot = {
      device: null,
      channels: [],
      catalogUpdatedAt: null,
      guideUpdatedAt: null,
      guideStatus: "unavailable",
      guideError: null,
    };
    const catalog: CatalogService = {
      getSnapshot: () => emptySnapshot,
      getCatalog: async () => emptySnapshot,
      refreshCatalog: async () => emptySnapshot,
      refreshCatalogMetadata: async () => emptySnapshot,
      refreshGuide: async () => emptySnapshot,
    };
    const streamManager: StreamManagerLike = {
      status: ((leaseId?: string, generationId?: string) => {
        if (leaseId !== undefined) {
          return streams.find((stream) => stream.leaseId === leaseId &&
            (generationId === undefined || stream.generationId === generationId)) ?? null;
        }
        return streams;
      }) as StreamManagerLike["status"],
      shutdown: async () => {},
    };
    const broker = {
      setTunerIds() {},
      tune: async () => ({ ok: false as const, reason: "unavailable" as const }),
      changeChannel: async () => ({ ok: false as const, reason: "not_found" as const }),
      changeQuality: async () => ({ ok: false as const, reason: "not_found" as const }),
      leave: async () => ({ ok: false as const, reason: "not_found" as const }),
      heartbeat: async () => ({ ok: false as const, reason: "not_found" as const }),
      getSession: () => undefined,
      getSnapshot: () => ({ tunerIds: [], leases: [] }),
      dispose() {},
    } satisfies TunerBrokerLike;

    return {
      catalog,
      hdhrClient: { getStatus: async () => [] },
      broker,
      streamManager,
      heartbeatIntervalMs: 15_000,
      defaultChannelFilter: "favorites",
      close: async () => {},
    };
  }

  function activeStatus(): StreamStatus {
    return {
      leaseId: "lease-1",
      generationId: "gen-active-001",
      tunerId: "tuner0",
      channel: "2.1",
      transcodeProfile: null,
      state: "running",
      generationDir,
      masterPlaylistPath: path.join(generationDir, "master.m3u8"),
      variants: ["720p", "540p", "360p"],
      pid: 1234,
      startedAtMs: 1_700_000_000_000,
      readyAtMs: 1_700_000_001_000,
      stderrTail: "",
    };
  }

  it("serves .m3u8 with no-store and .ts with short generation-scoped cache and no CORS headers", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });

    const master = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/master.m3u8",
    });
    expect(master.statusCode).toBe(200);
    expect(master.body).toBe("#EXTM3U\n720p/index.m3u8\n");
    expect(master.headers["content-type"]).toBe(
      "application/vnd.apple.mpegurl; charset=utf-8",
    );
    expect(master.headers["cache-control"]).toBe("no-store");
    expect(master.headers["x-content-type-options"]).toBe("nosniff");
    expect(master.headers["access-control-allow-origin"]).toBeUndefined();

    const variant = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/720p/index.m3u8",
    });
    expect(variant.statusCode).toBe(200);
    expect(variant.headers["cache-control"]).toBe("no-store");

    const seg = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/720p/seg_00000.ts",
    });
    expect(seg.statusCode).toBe(200);
    expect(seg.body).toBe("FAKE-TS-BYTES");
    expect(seg.headers["content-type"]).toBe("video/mp2t");
    expect(seg.headers["cache-control"]).toContain("max-age=");
    expect(seg.headers["cache-control"]).not.toBe("no-store");
    expect(seg.headers["x-content-type-options"]).toBe("nosniff");
    expect(seg.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("serves retired old generation assets via exact status(leaseId, generationId) even when a newer generation is active", async () => {
    const newGenerationDir = path.join(tempRoot, "gen-active-002");
    await mkdir(path.join(newGenerationDir, "720p"), { recursive: true });
    await writeFile(path.join(newGenerationDir, "master.m3u8"), "#EXTM3U\n#NEW\n720p/index.m3u8\n");
    await writeFile(path.join(newGenerationDir, "720p", "seg_00000.ts"), "NEW-TS-BYTES");

    const retiredOld: StreamStatus = {
      ...activeStatus(),
      generationId: "gen-active-001",
      state: "stopped",
      generationDir,
    };
    const activeNew: StreamStatus = {
      ...activeStatus(),
      generationId: "gen-active-002",
      channel: "4.1",
      state: "running",
      generationDir: newGenerationDir,
      masterPlaylistPath: path.join(newGenerationDir, "master.m3u8"),
    };

    const retiredByGen = new Map<string, StreamStatus>([[retiredOld.generationId, retiredOld]]);
    const runtime = createRuntimeWithStream(activeNew);
    runtime.streamManager.status = ((leaseId?: string, generationId?: string) => {
      if (leaseId !== undefined) {
        if (generationId !== undefined) {
          if (activeNew.leaseId === leaseId && activeNew.generationId === generationId) {
            return activeNew;
          }
          const retired = retiredByGen.get(generationId);
          return retired && retired.leaseId === leaseId ? retired : null;
        }
        return activeNew.leaseId === leaseId ? activeNew : null;
      }
      return [activeNew];
    }) as StreamManagerLike["status"];

    app = createApp({ runtime });

    // Old retired generation must still be served with 200 while draining.
    const oldMaster = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/master.m3u8",
    });
    expect(oldMaster.statusCode).toBe(200);
    expect(oldMaster.body).toBe("#EXTM3U\n720p/index.m3u8\n");

    const oldSeg = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/720p/seg_00000.ts",
    });
    expect(oldSeg.statusCode).toBe(200);
    expect(oldSeg.body).toBe("FAKE-TS-BYTES");

    // New active generation is also served with 200.
    const newMaster = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-002/master.m3u8",
    });
    expect(newMaster.statusCode).toBe(200);
    expect(newMaster.body).toBe("#EXTM3U\n#NEW\n720p/index.m3u8\n");

    // Once retired generation is cleaned up, requests for it return 404.
    retiredByGen.delete(retiredOld.generationId);
    const cleanedOld = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/master.m3u8",
    });
    expect(cleanedOld.statusCode).toBe(404);
  });

  it("returns 404 for unknown leaseId, stale generationId, or missing HLS file", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });

    const unknownLease = await app.inject({
      method: "GET",
      url: "/hls/lease-unknown/gen-active-001/master.m3u8",
    });
    expect(unknownLease.statusCode).toBe(404);

    const staleGen = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-old-999/master.m3u8",
    });
    expect(staleGen.statusCode).toBe(404);

    const missingSeg = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/720p/seg_99999.ts",
    });
    expect(missingSeg.statusCode).toBe(404);
  });

  it("blocks path traversal, encoded traversal, backslashes, disallowed extensions, and symlink escapes", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });

    const attacks = [
      "/hls/lease-1/gen-active-001/../outside.m3u8",
      "/hls/lease-1/gen-active-001/720p/../../outside.ts",
      "/hls/lease-1/gen-active-001/%2e%2e/outside.m3u8",
      "/hls/lease-1/gen-active-001/720p/%2e%2e/%2e%2e/outside.ts",
      "/hls/lease-1/gen-active-001/..%5coutside.m3u8",
      "/hls/lease-1/gen-active-001/secret.txt",
      "/hls/lease-1/gen-active-001/escape.m3u8",
    ];

    for (const url of attacks) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, `Expected ${url} to be blocked`).toBeGreaterThanOrEqual(400);
      expect(res.statusCode, `Expected ${url} not to be 500`).toBeLessThan(500);
      expect(res.body).not.toContain("OUTSIDE");
      expect(res.body).not.toContain("do-not-serve");
      expect(res.body).not.toContain(tempRoot);
    }
  });

  it("rate-limits repeated HLS requests from the same client", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });
    const request = {
      method: "GET" as const,
      url: "/hls/lease-1/gen-active-001/720p/seg_99999.ts",
    };

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject(request);
      expect(response.statusCode).toBe(404);
    }

    const limitedHead = await app.inject({ ...request, method: "HEAD" });
    expect(limitedHead.statusCode).toBe(429);
    expect(limitedHead.headers["retry-after"]).toBeDefined();

    const limited = await app.inject(request);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({
      error: {
        code: "rate_limited",
        message: "Too many HLS asset requests. Try again shortly.",
      },
    });
    expect(limited.headers["retry-after"]).toBeDefined();
  }, 15_000);

  it.each([false, true])("scopes playback quotas across leases (authenticated proxy: %s)", async (authenticated) => {
    const secret = "fixture-proxy-secret-for-playback";
    const firstLease = activeStatus();
    // Two distinct lease identities backed by the same fixture files.
    const secondLease = { ...firstLease, leaseId: "lease-2", channel: "4.1", tunerId: "tuner1" };
    app = createApp({
      runtime: createRuntimeWithStream(firstLease, secondLease),
      ...(authenticated ? { trustProxy: "loopback", trustProxySecret: secret } : {}),
    });
    const request = {
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "192.0.2.10",
        ...(authenticated ? { "x-subcarrier-proxy-secret": secret } : {}),
      },
    };

    const playlist = await app.inject({ ...request, url: "/hls/lease-1/gen-active-001/master.m3u8" });
    const variant = await app.inject({ ...request, url: "/hls/lease-1/gen-active-001/720p/index.m3u8" });
    const otherPlaylist = await app.inject({ ...request, url: "/hls/lease-2/gen-active-001/master.m3u8" });

    expect([playlist.statusCode, variant.statusCode, otherPlaylist.statusCode]).toEqual([200, 200, 200]);
    expect(playlist.headers["x-ratelimit-remaining"]).toBe("599");
    expect(variant.headers["x-ratelimit-remaining"]).toBe("598");
    expect(otherPlaylist.headers["x-ratelimit-remaining"]).toBe(authenticated ? "597" : "599");
  });

  it("keeps HLS rate-limit buckets separate for authenticated proxy client addresses", async () => {
    const proxyMarker = "edge-secret-value-32-characters!";
    app = createApp({
      runtime: createRuntimeWithStream(activeStatus()),
      trustProxy: "loopback",
      trustProxySecret: proxyMarker,
    });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "x-subcarrier-proxy-secret": proxyMarker,
        },
      });
      expect(response.statusCode).toBe(404);
    }

    const firstClientLimited = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "203.0.113.10",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(firstClientLimited.statusCode).toBe(429);

    const secondClient = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "203.0.113.11",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(secondClient.statusCode).toBe(404);
  }, 15_000);

  it("groups IPv6 HLS quota keys by /64 like the rate-limit default", async () => {
    const proxyMarker = "edge-secret-value-32-characters!";
    app = createApp({
      runtime: createRuntimeWithStream(activeStatus()),
      trustProxy: "loopback",
      trustProxySecret: proxyMarker,
    });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": "2001:db8:abcd:12::1",
          "x-subcarrier-proxy-secret": proxyMarker,
        },
      });
      expect(response.statusCode).toBe(404);
    }

    const sameSubnet = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "2001:db8:abcd:12::ffff",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(sameSubnet.statusCode).toBe(429);

    const nextSubnet = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "2001:db8:abcd:13::1",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(nextSubnet.statusCode).toBe(404);
  }, 15_000);

  it("does not let forwarded headers bypass an HLS rate limit from an untrusted peer", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "203.0.113.20",
        headers: { "x-forwarded-for": "198.51.100.10" },
      });
      expect(response.statusCode).toBe(404);
    }

    const limited = await app.inject({
      method: "GET",
      url,
      remoteAddress: "203.0.113.20",
      headers: { "x-forwarded-for": "198.51.100.11" },
    });
    expect(limited.statusCode).toBe(429);
  }, 15_000);

  it("rejects cross-site HLS requests without consuming an active lease's quota", async () => {
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()), allowedHosts: "subcarrier.example.test" });
    const unknownUrl = "/hls/lease-unknown/gen-active-001/master.m3u8";
    const activeUrl = "/hls/lease-1/gen-active-001/master.m3u8";

    const originOnly = await app.inject({
      method: "GET",
      url: unknownUrl,
      headers: {
        host: "subcarrier.example.test",
        origin: "https://attacker.example",
      },
    });
    expect(originOnly.statusCode).toBe(403);

    for (const method of ["GET", "HEAD"] as const) {
      const encodedPrefix = await app.inject({
        method,
        url: "/%68ls/lease-unknown/gen-active-001/master.m3u8",
        headers: {
          host: "subcarrier.example.test",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
        },
      });
      expect(encodedPrefix.statusCode).toBe(403);
    }

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: attempt % 2 === 0 ? "GET" : "HEAD",
        url: activeUrl,
        headers: {
          host: "subcarrier.example.test",
          origin: "https://attacker.example",
          "sec-fetch-site": "cross-site",
        },
      });
      expect(response.statusCode).toBe(403);
    }

    const legitimate = await app.inject({ method: "GET", url: activeUrl });
    expect(legitimate.statusCode).toBe(200);
    expect(legitimate.body).toContain("#EXTM3U");

    const unknown = await app.inject({ method: "GET", url: unknownUrl });
    expect(unknown.statusCode).toBe(404);
  }, 15_000);

  it("keeps a private proxy client quota stable when an X-Forwarded-For prefix changes", async () => {
    app = createApp({
      runtime: createRuntimeWithStream(activeStatus()),
      trustProxy: "loopback,uniquelocal",
    });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "203.0.113.10, 192.168.1.20" },
      });
      expect(response.statusCode).toBe(404);
    }

    const sameClientNewPrefix = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.11, 192.168.1.20" },
    });
    expect(sameClientNewPrefix.statusCode).toBe(429);
  }, 15_000);

  it("keeps a stable proxy-peer quota when an unverified X-Forwarded-For rotates", async () => {
    app = createApp({
      runtime: createRuntimeWithStream(activeStatus()),
      trustProxy: "loopback,uniquelocal",
    });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": `198.18.${Math.floor(attempt / 256)}.${attempt % 256}`,
        },
      });
      expect(response.statusCode).toBe(404);
    }

    const rotatedAgain = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: { "x-forwarded-for": "203.0.113.254" },
    });
    expect(rotatedAgain.statusCode).toBe(429);
  }, 15_000);

  it("extracts separate clients through an explicitly authenticated two-proxy chain", async () => {
    const proxyMarker = "edge-secret-value-32-characters!";
    app = createApp({
      runtime: createRuntimeWithStream(activeStatus()),
      trustProxy: "127.0.0.1,172.18.0.2",
      trustProxyHops: 2,
      trustProxySecret: proxyMarker,
    });
    const url = "/hls/lease-1/gen-active-001/720p/seg_99999.ts";

    for (let attempt = 0; attempt < 600; attempt += 1) {
      const response = await app.inject({
        method: "GET",
        url,
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": "203.0.113.10, 172.18.0.2",
          "x-subcarrier-proxy-secret": proxyMarker,
        },
      });
      expect(response.statusCode).toBe(404);
    }

    const firstClientLimited = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "203.0.113.10, 172.18.0.2",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(firstClientLimited.statusCode).toBe(429);

    const secondClient = await app.inject({
      method: "GET",
      url,
      remoteAddress: "127.0.0.1",
      headers: {
        "x-forwarded-for": "203.0.113.11, 172.18.0.2",
        "x-subcarrier-proxy-secret": proxyMarker,
      },
    });
    expect(secondClient.statusCode).toBe(404);
  }, 15_000);

  it("returns 404 for a directory matching .m3u8 extension without leaking paths", async () => {
    await mkdir(path.join(generationDir, "dir.m3u8"), { recursive: true });
    app = createApp({ runtime: createRuntimeWithStream(activeStatus()) });

    const res = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/dir.m3u8",
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: "not_found", message: "HLS asset not found" },
    });
    expect(res.body).not.toContain(tempRoot);
  });

  it("masks unexpected internal errors via global error handler and never leaks filesystem paths", async () => {
    const runtime = createRuntimeWithStream(activeStatus());
    runtime.streamManager.status = (() => {
      throw new Error(`ENOENT: no such file or directory, open '${tempRoot}/secret/internal.ts'`);
    }) as StreamManagerLike["status"];
    app = createApp({ runtime });

    const res = await app.inject({
      method: "GET",
      url: "/hls/lease-1/gen-active-001/master.m3u8",
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: "internal_error", message: "Internal server error" },
    });
    expect(res.body).not.toContain(tempRoot);
    expect(res.body).not.toContain("ENOENT");
    expect(res.body).not.toContain("secret/internal.ts");

    // Malformed JSON also returns safe 400 error envelope without leaking parser details
    const badJson = await app.inject({
      method: "POST",
      url: "/api/watch",
      headers: { "content-type": "application/json" },
      payload: "{not-valid-json",
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toEqual({
      error: { code: "invalid_request", message: "Invalid request" },
    });
  });
});
