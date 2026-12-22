import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createHdhrClient, HdhrClientError } from "../src/hdhr/client.js";
import {
  MAX_HDHR_PHYSICAL_TUNERS,
  sanitizeHdhrImageUrl,
} from "../src/hdhr/types.js";

const fixturesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function loadFixture<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(fixturesDir, name), "utf8")) as T;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("HdhrClient discover and lineup", () => {
  it("accepts the maximum supported physical tuner count", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      TunerCount: MAX_HDHR_PHYSICAL_TUNERS,
    };
    const fetchMock = vi.fn(async () => jsonResponse(rawDiscover));
    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.discover()).resolves.toMatchObject({
      tunerCount: MAX_HDHR_PHYSICAL_TUNERS,
    });
  });

  it("rejects a discovered physical tuner count above the maximum", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      TunerCount: MAX_HDHR_PHYSICAL_TUNERS + 1,
    };
    const fetchMock = vi.fn(async () => jsonResponse(rawDiscover));
    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "MALFORMED_RESPONSE";
    });
  });

  it("normalizes /discover.json and strips upstream URLs and DeviceAuth", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      DeviceAuth: "synthetic-ephemeral-token-value",
    };
    const fetchMock = vi.fn(async (input: string | URL) => {
      expect(String(input)).toBe("http://hdhr.example.test/discover.json");
      return jsonResponse(rawDiscover);
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test/",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    const device = await client.discover();

    expect(device).toEqual({
      friendlyName: "HDHomeRun FLEX 4K",
      modelNumber: "HDFX-4K",
      firmwareName: "hdhomerun_dvr_atsc3",
      firmwareVersion: "20260101",
      deviceId: "10A0B0C0",
      tunerCount: 4,
    });
    expect("deviceAuth" in device).toBe(false);
    expect("DeviceAuth" in device).toBe(false);
    expect("baseUrl" in device).toBe(false);
    expect("lineupUrl" in device).toBe(false);
  });

  it("normalizes /lineup.json and strips all upstream stream URLs", async () => {
    const rawLineup = loadFixture<unknown[]>("lineup.json");
    const fetchMock = vi.fn(async (input: string | URL) => {
      expect(String(input)).toBe("http://hdhr.example.test/lineup.json");
      return jsonResponse(rawLineup);
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    const channels = await client.getLineup();

    expect(channels).toEqual([
      {
        guideNumber: "4.1",
        guideName: "WEXA-HD",
        videoCodec: "MPEG2",
        audioCodec: "AC3",
        hd: true,
        favorite: true,
        drm: false,
      },
      {
        guideNumber: "7.1",
        guideName: "WEXB-HD",
        videoCodec: "H264",
        audioCodec: "AC3",
        hd: true,
        favorite: false,
        drm: false,
      },
      {
        guideNumber: "11.2",
        guideName: "WEXC-SD",
        videoCodec: null,
        audioCodec: null,
        hd: false,
        favorite: false,
        drm: true,
      },
    ]);
    for (const channel of channels) {
      expect("URL" in channel).toBe(false);
      expect("url" in channel).toBe(false);
    }
  });

  it("throws HdhrClientError with TIMEOUT when discover exceeds timeoutMs", async () => {
    const fetchMock = vi.fn((_input: string | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 25,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "TIMEOUT";
    });
  });

  it("throws HdhrClientError with TIMEOUT when response body read stalls past timeoutMs", async () => {
    let cancelled = false;
    const fetchMock = vi.fn(async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{\"FriendlyName\":\"Partial"));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 30,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "TIMEOUT";
    });
    expect(cancelled).toBe(true);
  });

  it("throws HdhrClientError with MALFORMED_RESPONSE when response body exceeds maxResponseBytes", async () => {
    let cancelled = false;
    const validDiscover = loadFixture<Record<string, unknown>>("discover.json");
    const encoded = new TextEncoder().encode(JSON.stringify(validDiscover));
    const mid = Math.floor(encoded.byteLength / 2);
    const fetchMock = vi.fn(async () => {
      const oversizedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoded.subarray(0, mid));
          controller.enqueue(encoded.subarray(mid));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(oversizedStream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
      maxResponseBytes: encoded.byteLength - 1,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof HdhrClientError &&
        error.code === "MALFORMED_RESPONSE" &&
        /size|limit|exceed/i.test(error.message)
      );
    });
    expect(cancelled).toBe(true);
  });

  it("does not emit unhandledRejection when signal is already aborted and reader.read throws synchronously", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
        await new Promise<void>((resolve) => {
          init?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader() {
              return {
                read() {
                  throw new Error("reader already closed");
                },
                cancel: async () => {},
                releaseLock() {},
              };
            },
          },
        } as unknown as Response;
      });

      const client = createHdhrClient({
        baseUrl: "http://hdhr.example.test",
        fetch: fetchMock,
        timeoutMs: 10,
      });

      await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
        return error instanceof HdhrClientError && error.code === "TIMEOUT";
      });

      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("throws HdhrClientError with MALFORMED_RESPONSE when Content-Length exceeds maxResponseBytes", async () => {
    const validDiscover = loadFixture<Record<string, unknown>>("discover.json");
    const fetchMock = vi.fn(async () => {
      return new Response(JSON.stringify(validDiscover), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-length": String(9 * 1024 * 1024),
        },
      });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return (
        error instanceof HdhrClientError &&
        error.code === "MALFORMED_RESPONSE" &&
        /size|limit|exceed/i.test(error.message)
      );
    });
  });

  it("throws HdhrClientError with MALFORMED_RESPONSE when lineup payload is invalid", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ not: "an-array" }));

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.getLineup()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "MALFORMED_RESPONSE";
    });
  });

  it("throws HdhrClientError with MALFORMED_RESPONSE when discover returns non-JSON", async () => {
    const fetchMock = vi.fn(
      async () => new Response("<html>not json</html>", { status: 200 }),
    );

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.discover()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "MALFORMED_RESPONSE";
    });
  });
});

describe("HdhrClient status", () => {
  it("maps explicit tuner resources and busy fields without leaking TargetIP", async () => {
    const rawStatus = loadFixture<unknown[]>("status.json");
    const fetchMock = vi.fn(async (input: string | URL) => {
      expect(String(input)).toBe("http://hdhr.example.test/status.json");
      return jsonResponse(rawStatus);
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    const tuners = await client.getStatus();

    expect(tuners).toEqual([
      {
        resource: "tuner0",
        busy: true,
        channelNumber: "4.1",
        channelName: "WEXA-HD",
        signalStrengthPercent: 92,
        signalQualityPercent: 100,
        symbolQualityPercent: 100,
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
      {
        resource: "tuner2",
        busy: true,
        channelNumber: null,
        channelName: null,
        signalStrengthPercent: 78,
        signalQualityPercent: 85,
        symbolQualityPercent: 100,
      },
    ]);
    for (const tuner of tuners) {
      expect("TargetIP" in tuner).toBe(false);
      expect("targetIp" in tuner).toBe(false);
    }
  });

  it("rejects status entries without an explicit Resource", async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ VctNumber: "4.1" }]));

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.getStatus()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "MALFORMED_RESPONSE";
    });
  });
});

describe("HdhrClient guide", () => {
  it("reads DeviceAuth from discovery at refresh time, requests Duration=8, validates image URLs, and computes current+next by fixed clock", async () => {
    const rawDiscoverBase = loadFixture<Record<string, unknown>>("discover.json");
    const rawGuide = loadFixture<unknown[]>("guide.json");
    const tokens = ["ephemeral-token-alpha", "ephemeral-token-beta"];
    let discoverCalls = 0;
    const requestedUrls: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "http://hdhr.example.test/discover.json") {
        const token = tokens[discoverCalls++] ?? "ephemeral-token-beta";
        return jsonResponse({ ...rawDiscoverBase, DeviceAuth: token });
      }
      if (url.startsWith("https://api.hdhomerun.com/api/guide?")) {
        return jsonResponse(rawGuide);
      }
      return new Response("Not Found", { status: 404 });
    });

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Fixed clock: 1765758600s = midway through "Evening News" (1765756800..1765760400)
    const fixedNowMs = 1765758600 * 1_000;
    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      apiBaseUrl: "https://api.hdhomerun.com",
      fetch: fetchMock,
      clock: () => fixedNowMs,
      timeoutMs: 1_000,
    });

    const guide1 = await client.getGuide();
    const guide2 = await client.getGuide();

    expect(requestedUrls).toEqual([
      "http://hdhr.example.test/discover.json",
      "https://api.hdhomerun.com/api/guide?DeviceAuth=ephemeral-token-alpha&Duration=8",
      "http://hdhr.example.test/discover.json",
      "https://api.hdhomerun.com/api/guide?DeviceAuth=ephemeral-token-beta&Duration=8",
    ]);

    expect(guide1).toHaveLength(2);
    expect(guide2).toHaveLength(2);

    const ch4 = guide1.find((entry) => entry.guideNumber === "4.1");
    expect(ch4).toBeDefined();
    expect(ch4?.imageUrl).toBe("https://img.hdhomerun.com/channels/US10001.png");
    expect(ch4?.current?.title).toBe("Evening News");
    expect(ch4?.current?.imageUrl).toBe("https://img.hdhomerun.com/titles/C10001.jpg");
    expect(ch4?.next?.title).toBe("Prime Documentary");
    // http://img.hdhomerun.com must be rejected -> null
    expect(ch4?.next?.imageUrl).toBeNull();

    const ch7 = guide1.find((entry) => entry.guideNumber === "7.1");
    expect(ch7).toBeDefined();
    // Spoofed host https://img.hdhomerun.com.evil.example must be rejected -> null
    expect(ch7?.imageUrl).toBeNull();
    expect(ch7?.current).toBeNull();
    expect(ch7?.next?.title).toBe("Late Drama");
    expect(ch7?.next?.originalAirdate).toBe(-141829440);
    // Unrelated host https://evil.example must be rejected -> null
    expect(ch7?.next?.imageUrl).toBeNull();

    const serialized = JSON.stringify(guide1);
    expect(serialized).not.toContain("ephemeral-token-alpha");
    expect(serialized).not.toContain("ephemeral-token-beta");
    expect(consoleSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();

    consoleSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  it("throws MISSING_DEVICE_AUTH when discovery omits DeviceAuth", async () => {
    const rawDiscover = loadFixture<Record<string, unknown>>("discover.json");
    const fetchMock = vi.fn(async () => jsonResponse(rawDiscover));

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    await expect(client.getGuide()).rejects.toSatisfy((error: unknown) => {
      return error instanceof HdhrClientError && error.code === "MISSING_DEVICE_AUTH";
    });
  });

  it("never leaks DeviceAuth in thrown errors when guide request fails", async () => {
    const secretToken = "never-leak-this-token-9999";
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      DeviceAuth: secretToken,
    };
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/discover.json")) {
        return jsonResponse(rawDiscover);
      }
      throw new Error(`connect failed for ${url}`);
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      timeoutMs: 1_000,
    });

    let caught: unknown;
    try {
      await client.getGuide();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HdhrClientError);
    const err = caught as HdhrClientError;
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.message).not.toContain(secretToken);
    expect(err.endpoint).not.toContain(secretToken);
  });

  it("accepts null optional fields across discover, lineup, status, and guide", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      DeviceAuth: null,
    };
    const rawLineup = [
      {
        GuideNumber: "4.1",
        GuideName: "WEXA-HD",
        VideoCodec: null,
        AudioCodec: null,
        HD: null,
        Favorite: null,
        DRM: null,
      },
    ];
    const rawStatus = [
      {
        Resource: "tuner0",
        VctNumber: null,
        VctName: null,
        Frequency: null,
        SignalStrengthPercent: null,
        SignalQualityPercent: null,
        SymbolQualityPercent: null,
        NetworkRate: null,
        TargetIP: null,
      },
    ];
    const rawGuide = [
      {
        GuideNumber: "4.1",
        GuideName: null,
        Affiliate: null,
        ImageURL: null,
        Guide: [
          {
            StartTime: 1765756800,
            EndTime: 1765760400,
            Title: "Null Fields Show",
            EpisodeNumber: null,
            EpisodeTitle: null,
            Synopsis: null,
            OriginalAirdate: null,
            ImageURL: null,
            Filter: null,
          },
        ],
      },
      {
        GuideNumber: "7.1",
        GuideName: "WEXB-HD",
        Affiliate: null,
        ImageURL: null,
        Guide: null,
      },
    ];

    let callDiscoverWithAuth = false;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/discover.json")) {
        return jsonResponse(
          callDiscoverWithAuth
            ? { ...rawDiscover, DeviceAuth: "valid-token" }
            : rawDiscover,
        );
      }
      if (url.endsWith("/lineup.json")) {
        return jsonResponse(rawLineup);
      }
      if (url.endsWith("/status.json")) {
        return jsonResponse(rawStatus);
      }
      if (url.startsWith("https://api.hdhomerun.com/api/guide?")) {
        return jsonResponse(rawGuide);
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      clock: () => 1765758600 * 1_000,
      timeoutMs: 1_000,
    });

    const device = await client.discover();
    expect(device.deviceId).toBe("10A0B0C0");

    const lineup = await client.getLineup();
    expect(lineup).toEqual([
      {
        guideNumber: "4.1",
        guideName: "WEXA-HD",
        videoCodec: null,
        audioCodec: null,
        hd: false,
        favorite: false,
        drm: false,
      },
    ]);

    const status = await client.getStatus();
    expect(status).toEqual([
      {
        resource: "tuner0",
        busy: false,
        channelNumber: null,
        channelName: null,
        signalStrengthPercent: null,
        signalQualityPercent: null,
        symbolQualityPercent: null,
      },
    ]);

    callDiscoverWithAuth = true;
    const guide = await client.getGuide();
    expect(guide).toHaveLength(2);
    expect(guide[0]?.guideName).toBeNull();
    expect(guide[0]?.affiliate).toBeNull();
    expect(guide[0]?.current).toEqual({
      startTime: 1765756800,
      endTime: 1765760400,
      title: "Null Fields Show",
      episodeNumber: null,
      episodeTitle: null,
      synopsis: null,
      originalAirdate: null,
      imageUrl: null,
      filters: [],
    });
    expect(guide[1]?.programs).toEqual([]);
  });

  it("skips malformed guide programs and malformed guide channel entries while keeping valid ones", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      DeviceAuth: "valid-token",
    };
    const rawGuide = [
      {
        GuideNumber: "4.1",
        GuideName: "WEXA-HD",
        Affiliate: "EXA",
        ImageURL: "https://img.hdhomerun.com/channels/US10001.png",
        Guide: [
          {
            StartTime: 1765756800,
            EndTime: 1765760400,
            Title: "Valid Show",
            Filter: ["News", "", null, "  Local  "],
          },
          {
            StartTime: "not-a-number",
            EndTime: 1765764000,
            Title: "Broken Program",
          },
        ],
      },
      {
        GuideName: "Missing GuideNumber Channel",
        Guide: [],
      },
    ];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/discover.json")) {
        return jsonResponse(rawDiscover);
      }
      if (url.startsWith("https://api.hdhomerun.com/api/guide?")) {
        return jsonResponse(rawGuide);
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      clock: () => 1765758600 * 1_000,
      timeoutMs: 1_000,
    });

    const guide = await client.getGuide();
    expect(guide).toHaveLength(1);
    expect(guide[0]?.guideNumber).toBe("4.1");
    expect(guide[0]?.programs).toHaveLength(1);
    expect(guide[0]?.programs[0]?.title).toBe("Valid Show");
    expect(guide[0]?.programs[0]?.filters).toEqual(["News", "Local"]);
  });

  it("rejects non-default ports and non-exact hosts in sanitizeHdhrImageUrl", () => {
    expect(
      sanitizeHdhrImageUrl("https://img.hdhomerun.com/channels/US10001.png"),
    ).toBe("https://img.hdhomerun.com/channels/US10001.png");
    expect(
      sanitizeHdhrImageUrl("https://img.hdhomerun.com:443/channels/US10001.png"),
    ).toBe("https://img.hdhomerun.com/channels/US10001.png");
    expect(
      sanitizeHdhrImageUrl("https://img.hdhomerun.com:8443/channels/US10001.png"),
    ).toBeNull();
    expect(
      sanitizeHdhrImageUrl("https://img.hdhomerun.com:80/channels/US10001.png"),
    ).toBeNull();
    expect(
      sanitizeHdhrImageUrl("https://sub.img.hdhomerun.com/channels/US10001.png"),
    ).toBeNull();
    expect(
      sanitizeHdhrImageUrl("https://user:pass@img.hdhomerun.com/channels/US10001.png"),
    ).toBeNull();
  });

  it("allows negative integer OriginalAirdate (pre-1970) and rejects non-integer values", async () => {
    const rawDiscover = {
      ...loadFixture<Record<string, unknown>>("discover.json"),
      DeviceAuth: "valid-token",
    };
    const rawGuide = [
      {
        GuideNumber: "4.1",
        GuideName: "WEXA-HD",
        Guide: [
          {
            StartTime: 1765756800,
            EndTime: 1765760400,
            Title: "Classic 1959 Film",
            OriginalAirdate: -347155200,
          },
          {
            StartTime: 1765760400,
            EndTime: 1765764000,
            Title: "Fractional Airdate",
            OriginalAirdate: -347155200.5,
          },
        ],
      },
    ];

    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/discover.json")) {
        return jsonResponse(rawDiscover);
      }
      if (url.startsWith("https://api.hdhomerun.com/api/guide?")) {
        return jsonResponse(rawGuide);
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = createHdhrClient({
      baseUrl: "http://hdhr.example.test",
      fetch: fetchMock,
      clock: () => 1765758600 * 1_000,
      timeoutMs: 1_000,
    });

    const guide = await client.getGuide();
    expect(guide).toHaveLength(1);
    expect(guide[0]?.programs).toHaveLength(1);
    expect(guide[0]?.programs[0]?.title).toBe("Classic 1959 Film");
    expect(guide[0]?.programs[0]?.originalAirdate).toBe(-347155200);
  });
});
