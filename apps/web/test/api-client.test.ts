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

  it("maps 503 transcode_unavailable to a hardware-transcoding message instead of HDHomeRun wording", () => {
    const message = formatApiError(503, "transcode_unavailable");
    expect(message).toMatch(/hardware video transcoding is currently unavailable/i);
    expect(message).not.toMatch(/hdhomerun/i);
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

  it("maps 404 channel_not_found to a channel-unavailable message instead of session-ended wording", () => {
    const message = formatApiError(404, "channel_not_found");
    expect(message).toBe("That channel is no longer available. Select another channel.");
    expect(message).not.toMatch(/viewing session ended/i);
  });

  it("preserves session-ended wording for other 404 responses", () => {
    expect(formatApiError(404, "lease_not_found")).toBe(
      "Your viewing session ended. Select a channel to start watching again.",
    );
    expect(formatApiError(404)).toBe(
      "Your viewing session ended. Select a channel to start watching again.",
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

  it("for follower channel change, only starts a new watch session and does not leave the old session", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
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
    const next = await client.switchChannel(current, "9.1", "540p");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/watch");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok-old");
    expect(JSON.parse(String(init?.body))).toEqual({
      channelId: "9.1",
      quality: "540p",
      replacementLeaseId: "lease-1",
    });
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
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/watch");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok-old");
    expect(JSON.parse(String(init?.body))).toEqual({
      channelId: "9.1",
      replacementLeaseId: "lease-1",
    });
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

  it("parses 404 channel_not_found JSON error into ApiRequestError with channel-unavailable message", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse(
        { error: { code: "channel_not_found", message: "Channel 99.1 not found" } },
        404,
      ),
    );

    const client = createApiClient(fetchMock);
    const error = await client
      .changeControllerChannel("lease-1", "tok-ctrl", "99.1")
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiRequestError);
    expect(error).toMatchObject({
      status: 404,
      code: "channel_not_found",
      message: "That channel is no longer available. Select another channel.",
    });
  });

  it("sends POST /api/watch/:leaseId/quality with Bearer token and quality payload", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        leaseId: "lease-1",
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "360p",
        generation: "gen-2",
        role: "controller",
        hlsUrl: "/hls/lease-1/gen-2/master.m3u8",
        heartbeatIntervalMs: 5000,
        viewerCount: 1,
        inGracePeriod: false,
        streamState: "running",
      }),
    );

    const client = createApiClient(fetchMock);
    const updated = await client.changeControllerQuality("lease-1", "tok-ctrl", "360p");

    expect(updated.quality).toBe("360p");
    expect(updated.generation).toBe("gen-2");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/watch/lease-1/quality");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok-ctrl");
    expect(JSON.parse(String(init?.body))).toEqual({ quality: "360p" });
  });

  it("forwards preferred quality when starting a watch session via switchChannel", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        leaseId: "lease-1",
        tunerId: "tuner0",
        channelId: "5.1",
        quality: "540p",
        generation: "gen-1",
        role: "controller",
        hlsUrl: "/hls/lease-1/gen-1/master.m3u8",
        token: "tok-1",
        heartbeatIntervalMs: 5000,
        viewerCount: 1,
      }),
    );

    const client = createApiClient(fetchMock);
    const session = await client.switchChannel(null, "5.1", "540p");

    expect(session.quality).toBe("540p");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/watch");
    expect(JSON.parse(String(init?.body))).toEqual({ channelId: "5.1", quality: "540p" });
  });

  it("matches backend contract types for ChannelsResponse timestamps and TunerItem fields", () => {
    expectTypeOf<ChannelsResponse["defaultChannelFilter"]>().toEqualTypeOf<"favorites" | "all">();
    expectTypeOf<ChannelsResponse["catalogUpdatedAt"]>().toEqualTypeOf<number | null>();
    expectTypeOf<ChannelsResponse["guideUpdatedAt"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Extract<keyof TunerItem, "leaseId" | "generation">>().toBeNever();
  });
});
