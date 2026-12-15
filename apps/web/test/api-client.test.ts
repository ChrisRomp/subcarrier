import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  ApiRequestError,
  createApiClient,
  formatApiError,
} from "../src/api/client.js";
import type { ChannelsResponse, TunerItem, WatchSession } from "../src/api/types.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("formatApiError", () => {
  it("maps 409, 422, 503, and 502 to plain-language messages", () => {
    expect(formatApiError(409, "tuner_busy")).toMatch(/all tuners are currently busy/i);
    expect(formatApiError(422, "drm_unsupported")).toMatch(/drm-protected/i);
    expect(formatApiError(503, "tuner_unavailable")).toMatch(/currently unavailable/i);
    expect(formatApiError(502, "stream_error")).toMatch(/unable to start the video stream/i);
  });

  it("maps 403 csrf_rejected to a proxy/origin configuration message instead of controller wording", () => {
    const message = formatApiError(403, "csrf_rejected");
    expect(message).toMatch(/proxy|origin/i);
    expect(message).not.toMatch(/only the active viewer|controlling this tuner/i);
  });

  it("preserves controller-only wording for 403 forbidden responses", () => {
    expect(formatApiError(403, "forbidden")).toMatch(
      /only the active viewer controlling this tuner can change its channel/i,
    );
    expect(formatApiError(403)).toMatch(
      /only the active viewer controlling this tuner can change its channel/i,
    );
  });
});

describe("createApiClient", () => {
  it("sends JSON Content-Type and Bearer header for heartbeat and keepalive leave", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          leaseId: "lease-1",
          tunerId: "tuner0",
          channelId: "5.1",
          generation: "gen-2",
          role: "controller",
          hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
          heartbeatIntervalMs: 5000,
          viewerCount: 2,
          inGracePeriod: false,
          streamState: "running",
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, leaseId: "lease-1" }));

    const client = createApiClient(fetchMock);
    const hb = await client.heartbeat("lease-1", "tok-123");
    expect(hb.generation).toBe("gen-2");
    expect(hb.viewerCount).toBe(2);

    const [hbUrl, hbInit] = fetchMock.mock.calls[0]!;
    expect(hbUrl).toBe("/api/watch/lease-1/heartbeat");
    expect(hbInit?.method).toBe("POST");
    expect(new Headers(hbInit?.headers).get("authorization")).toBe("Bearer tok-123");
    expect(new Headers(hbInit?.headers).get("content-type")).toBe("application/json");
    expect(hbInit?.body).toBe("{}");

    await client.leave("lease-1", "tok-123", { keepalive: true });
    const [leaveUrl, leaveInit] = fetchMock.mock.calls[1]!;
    expect(leaveUrl).toBe("/api/watch/lease-1/leave");
    expect(leaveInit?.keepalive).toBe(true);
    expect(new Headers(leaveInit?.headers).get("authorization")).toBe("Bearer tok-123");
    expect(new Headers(leaveInit?.headers).get("content-type")).toBe("application/json");
  });

  it("changes channel in-place when current viewer is controller", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        leaseId: "lease-1",
        tunerId: "tuner0",
        channelId: "7.1",
        generation: "gen-2",
        role: "controller",
        hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
        heartbeatIntervalMs: 5000,
        viewerCount: 1,
        inGracePeriod: false,
        streamState: "running",
      }),
    );

    const current: WatchSession = {
      leaseId: "lease-1",
      tunerId: "tuner0",
      channelId: "5.1",
      generation: "gen-1",
      role: "controller",
      hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
      token: "tok-ctrl",
      heartbeatIntervalMs: 5000,
      viewerCount: 1,
    };

    const client = createApiClient(fetchMock);
    const next = await client.switchChannel(current, "7.1");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/watch/lease-1/channel");
    expect(next.channelId).toBe("7.1");
    expect(next.token).toBe("tok-ctrl");
    expect(next.generation).toBe("gen-2");
  });

  it("for follower channel change, creates new watch session first and then leaves old session", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          leaseId: "lease-2",
          tunerId: "tuner1",
          channelId: "9.1",
          generation: "gen-9",
          role: "controller",
          hlsUrl: "/hls/lease-2/gen-9/master.m3u8",
          token: "tok-new",
          heartbeatIntervalMs: 5000,
          viewerCount: 1,
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ ok: true, leaseId: "lease-1" }));

    const current: WatchSession = {
      leaseId: "lease-1",
      tunerId: "tuner0",
      channelId: "5.1",
      generation: "gen-1",
      role: "follower",
      hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
      token: "tok-old",
      heartbeatIntervalMs: 5000,
      viewerCount: 2,
    };

    const client = createApiClient(fetchMock);
    const next = await client.switchChannel(current, "9.1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/watch");
    expect(fetchMock.mock.calls[1]![0]).toBe("/api/watch/lease-1/leave");
    expect(new Headers(fetchMock.mock.calls[1]![1]?.headers).get("authorization")).toBe(
      "Bearer tok-old",
    );
    expect(next.leaseId).toBe("lease-2");
    expect(next.token).toBe("tok-new");
  });

  it("for follower channel change, keeps old session intact (does not leave) when new watch fails with 409 busy", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        { error: { code: "tuner_busy", message: "All tuners are currently busy" } },
        409,
      ),
    );

    const current: WatchSession = {
      leaseId: "lease-1",
      tunerId: "tuner0",
      channelId: "5.1",
      generation: "gen-1",
      role: "follower",
      hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
      token: "tok-old",
      heartbeatIntervalMs: 5000,
      viewerCount: 2,
    };

    const client = createApiClient(fetchMock);
    await expect(client.switchChannel(current, "9.1")).rejects.toBeInstanceOf(
      ApiRequestError,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/watch");
  });

  it("forwards AbortSignal on heartbeat and rethrows AbortError without wrapping as network_error", async () => {
    const controller = new AbortController();
    const abortErr = new DOMException("The operation was aborted", "AbortError");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      expect(init?.signal).toBe(controller.signal);
      return Promise.reject(abortErr);
    });

    const client = createApiClient(fetchMock);
    controller.abort();

    await expect(
      client.heartbeat("lease-1", "tok-123", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("matches backend contract types for ChannelsResponse timestamps and TunerItem fields", () => {
    expectTypeOf<ChannelsResponse["catalogUpdatedAt"]>().toEqualTypeOf<number | null>();
    expectTypeOf<ChannelsResponse["guideUpdatedAt"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Extract<keyof TunerItem, "leaseId" | "generation">>().toBeNever();
  });
});
