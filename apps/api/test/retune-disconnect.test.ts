import { once } from "node:events";
import { request } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { AppRuntime } from "../src/runtime.js";
import { TunerBroker, type StreamDriver } from "../src/sessions/index.js";

function fakeRuntime(broker: TunerBroker): AppRuntime {
  return {
    broker,
    catalog: {
      getCatalog: vi.fn().mockResolvedValue({ channels: [{ guideNumber: "4.1", drm: false }] }),
      getSnapshot: vi.fn(),
      refreshCatalog: vi.fn(),
      refreshCatalogMetadata: vi.fn(),
      refreshGuide: vi.fn(),
    },
    hdhrClient: { getStatus: vi.fn() },
    streamManager: { status: vi.fn().mockReturnValue(null), shutdown: vi.fn() },
    heartbeatIntervalMs: 15_000,
    defaultChannelFilter: "all",
    close: async () => broker.dispose(),
  };
}

function latch<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// Observe submission separately from completion without replacing the broker's queue.
function observe<Args extends unknown[], Result>(change: (...args: Args) => Promise<Result>) {
  const submitted = latch<{ result: Promise<Result> }>();
  const run = (...args: Args) => {
    const result = change(...args);
    submitted.resolve({ result });
    return result;
  };
  return { run, submitted: submitted.promise };
}

const payloads = { channel: { channelId: "4.1" }, quality: { quality: "360p" } };

it.each([
  { active: "channel", queued: "quality", channelId: "4.1", quality: "720p" },
  { active: "quality", queued: "channel", channelId: "2.1", quality: "360p" },
] as const)("disconnect skips queued $queued but finishes active $active retune", async ({
  active, queued, channelId, quality,
}) => {
  const started = latch();
  const release = latch();
  const retune = vi.fn<StreamDriver["retune"]>(async () => {
    started.resolve();
    await release.promise;
    return { generation: "gen-2" };
  });
  const broker = new TunerBroker({
    tunerIds: ["tuner0"],
    driver: { start: async () => ({ generation: "gen-1" }), retune, stop: vi.fn() },
  });
  const changes = {
    channel: observe(broker.changeChannel.bind(broker)),
    quality: observe(broker.changeQuality.bind(broker)),
  };
  broker.changeChannel = changes.channel.run;
  broker.changeQuality = changes.quality.run;

  const app = createApp({ runtime: fakeRuntime(broker) });
  const client = new AbortController();
  onTestFinished(async () => {
    client.abort();
    release.resolve();
    await app.close();
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const tuned = await broker.tune({ channelId: "2.1", quality: "720p" });
  if (!tuned.ok) throw new Error("expected initial tune to succeed");
  const { leaseId, viewerToken } = tuned.session;

  async function post(route: keyof typeof payloads) {
    const disconnected = latch<boolean>();
    app.server.once("request", (_, response) => {
      response.once("close", () => disconnected.resolve(!response.writableFinished));
    });
    const req = request(`${address}/api/watch/${leaseId}/${route}`, {
      method: "POST",
      agent: false,
      signal: client.signal,
      headers: { authorization: `Bearer ${viewerToken}`, "content-type": "application/json" },
    });
    const unexpected = once(req, "response").then(([response]) => {
      throw new Error(`Unexpected ${route} response: ${response.statusCode}`);
    });
    req.end(JSON.stringify(payloads[route]));
    const { result } = await Promise.race([changes[route].submitted, unexpected]);
    return { disconnected: disconnected.promise, result };
  }

  const running = await post(active);
  await started.promise;
  const waiting = await post(queued);
  client.abort();
  // Client abort alone does not mean Node has observed either socket closing yet.
  expect(await Promise.all([running.disconnected, waiting.disconnected])).toEqual([true, true]);
  release.resolve();

  const expected = { leaseId, channelId, quality, generation: "gen-2", role: "controller" };
  expect(await running.result).toMatchObject({ ok: true, session: expected });
  expect(await waiting.result).toEqual({ ok: false, reason: "cancelled" });
  expect(retune).toHaveBeenCalledExactlyOnceWith({
    leaseId, tunerId: "tuner0", channelId, quality, previousGeneration: "gen-1",
  });
  expect(broker.getSession(viewerToken)).toMatchObject(expected);
});
