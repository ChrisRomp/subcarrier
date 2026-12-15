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

  function createRuntimeWithStream(status: StreamStatus | null): AppRuntime {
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
      status: ((leaseId?: string) => {
        if (leaseId !== undefined) {
          return status && status.leaseId === leaseId ? status : null;
        }
        return status ? [status] : [];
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
