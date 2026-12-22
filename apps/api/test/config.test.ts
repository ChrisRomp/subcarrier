import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRANSCODE_HW_DEVICE,
  TRANSCODE_HW_ACCEL_MODES,
  TRANSCODE_HW_FALLBACK_POLICIES,
  loadAppConfig,
  loadServerConfig,
} from "../src/config.js";
import { HDHR_TRANSCODE_PROFILES } from "../src/sessions/types.js";

describe("server configuration", () => {
  it("binds all container interfaces by default", () => {
    expect(loadServerConfig({})).toEqual({ host: "0.0.0.0", port: 8080 });
  });

  it("rejects an empty or whitespace-only HOST", () => {
    expect(() => loadServerConfig({ HOST: "" })).toThrow();
    expect(() => loadServerConfig({ HOST: "   " })).toThrow();
  });
});

describe("app runtime configuration", () => {
  it("requires HDHOMERUN_URL when loading full app config", () => {
    expect(() => loadAppConfig({})).toThrow(/HDHOMERUN_URL/i);
    expect(() => loadAppConfig({ HDHOMERUN_URL: "   " })).toThrow();
    expect(() => loadAppConfig({ HDHOMERUN_URL: "ftp://hdhr.example.test" })).toThrow();
  });

  it("loads defaults for all runtime fields when HDHOMERUN_URL is valid", () => {
    const config = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test/",
    });

    expect(config).toEqual({
      host: "0.0.0.0",
      port: 8080,
      hdhomerunUrl: "http://hdhr.example.test",
      hdhrApiBaseUrl: "https://api.hdhomerun.com",
      hdhrRequestTimeoutMs: 5_000,
      streamOpenTimeoutMs: 15_000,
      guideRefreshIntervalMs: 900_000,
      favoriteChannels: [],
      defaultChannelFilter: "favorites",
      hlsRoot: process.platform === "darwin" ? "/private/tmp/subcarrier-hls" : "/tmp/subcarrier-hls",
      streamHeartbeatIntervalMs: 15_000,
      streamIdleTimeoutMs: 30_000,
      streamIdleGraceMs: 5_000,
      hdhrTranscodeProfile: "none",
      ffmpegBin: "ffmpeg",
      transcodeHwAccel: "cpu",
      transcodeHwFallback: "cpu",
      transcodeHwDevice: DEFAULT_TRANSCODE_HW_DEVICE,
    });
  });

  it("parses custom runtime overrides and deduplicates favorites CSV", () => {
    const config = loadAppConfig({
      HOST: "127.0.0.1",
      PORT: "9090",
      HDHOMERUN_URL: "https://tuner.example.test:5004/",
      HDHR_API_BASE_URL: "https://guide.example.test/",
      HDHR_REQUEST_TIMEOUT_MS: "2500",
      STREAM_OPEN_TIMEOUT_MS: "8000",
      GUIDE_REFRESH_INTERVAL_MS: "60000",
      FAVORITE_CHANNELS: " 4.1, 7.1, , 4.1 , 11.2 ",
      DEFAULT_CHANNEL_FILTER: "all",
      HLS_ROOT: "/var/tmp/subcarrier-hls",
      STREAM_HEARTBEAT_INTERVAL_MS: "10000",
      STREAM_IDLE_TIMEOUT_MS: "30000",
      STREAM_IDLE_GRACE_MS: "2500",
      HDHR_TRANSCODE_PROFILE: "mobile",
      FFMPEG_BIN: "/usr/local/bin/ffmpeg",
      TRANSCODE_HW_ACCEL: "vaapi",
      TRANSCODE_HW_FALLBACK: "cpu",
      TRANSCODE_HW_DEVICE: "/dev/dri/renderD129",
    });

    expect(config).toEqual({
      host: "127.0.0.1",
      port: 9090,
      hdhomerunUrl: "https://tuner.example.test:5004",
      hdhrApiBaseUrl: "https://guide.example.test",
      hdhrRequestTimeoutMs: 2_500,
      streamOpenTimeoutMs: 8_000,
      guideRefreshIntervalMs: 60_000,
      favoriteChannels: ["4.1", "7.1", "11.2"],
      defaultChannelFilter: "all",
      hlsRoot: "/var/tmp/subcarrier-hls",
      streamHeartbeatIntervalMs: 10_000,
      streamIdleTimeoutMs: 30_000,
      streamIdleGraceMs: 2_500,
      hdhrTranscodeProfile: "mobile",
      ffmpegBin: "/usr/local/bin/ffmpeg",
      transcodeHwAccel: "vaapi",
      transcodeHwFallback: "cpu",
      transcodeHwDevice: "/dev/dri/renderD129",
    });
  });

  it("rejects idle timeout shorter than or equal to heartbeat interval", () => {
    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_HEARTBEAT_INTERVAL_MS: "20000",
        STREAM_IDLE_TIMEOUT_MS: "15000",
      }),
    ).toThrow(/STREAM_IDLE_TIMEOUT_MS/i);
    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_HEARTBEAT_INTERVAL_MS: "15000",
        STREAM_IDLE_TIMEOUT_MS: "15000",
      }),
    ).toThrow(/STREAM_IDLE_TIMEOUT_MS/i);
  });

  it("requires at least 13000ms headroom between STREAM_HEARTBEAT_INTERVAL_MS and STREAM_IDLE_TIMEOUT_MS", () => {
    const defaults = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test",
    });
    expect(defaults.streamIdleTimeoutMs - defaults.streamHeartbeatIntervalMs).toBe(15_000);
    expect(defaults.streamIdleTimeoutMs - defaults.streamHeartbeatIntervalMs).toBeGreaterThanOrEqual(
      13_000,
    );

    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_HEARTBEAT_INTERVAL_MS: "29000",
        STREAM_IDLE_TIMEOUT_MS: "30000",
      }),
    ).toThrow(/STREAM_IDLE_TIMEOUT_MS/i);

    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_HEARTBEAT_INTERVAL_MS: "18000",
        STREAM_IDLE_TIMEOUT_MS: "30000",
      }),
    ).toThrow(/STREAM_IDLE_TIMEOUT_MS/i);

    const exactBoundary = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test",
      STREAM_HEARTBEAT_INTERVAL_MS: "17000",
      STREAM_IDLE_TIMEOUT_MS: "30000",
    });
    expect(exactBoundary.streamHeartbeatIntervalMs).toBe(17_000);
    expect(exactBoundary.streamIdleTimeoutMs).toBe(30_000);
  });

  it("rejects HDHOMERUN_URL and HDHR_API_BASE_URL with paths, credentials, query, or fragment", () => {
    const badUrls = [
      "http://hdhr.example.test/subpath",
      "http://hdhr.example.test/api/v1/",
      "http://user:pass@hdhr.example.test",
      "http://user@hdhr.example.test",
      "http://hdhr.example.test?foo=bar",
      "http://hdhr.example.test?",
      "http://hdhr.example.test#section",
      "http://hdhr.example.test#",
      "http://hdhr.example.test/ extra",
    ];
    for (const badUrl of badUrls) {
      expect(() => loadAppConfig({ HDHOMERUN_URL: badUrl })).toThrow(/HDHOMERUN_URL/i);
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          HDHR_API_BASE_URL: badUrl,
        }),
      ).toThrow(/HDHR_API_BASE_URL/i);
    }
  });

  it("rejects malformed favorite channel formats in FAVORITE_CHANNELS", () => {
    const badFavorites = [
      "4.1, invalid",
      "4..1",
      "auto",
      "-4.1",
      "4.1.2",
      "v4.1",
    ];
    for (const raw of badFavorites) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          FAVORITE_CHANNELS: raw,
        }),
      ).toThrow(/FAVORITE_CHANNELS/i);
    }

    const valid = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test",
      FAVORITE_CHANNELS: " 2, 4.1, 2, 11.2 ",
    });
    expect(valid.favoriteChannels).toEqual(["2", "4.1", "11.2"]);
  });

  it("rejects empty HLS_ROOT or FFMPEG_BIN", () => {
    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        HLS_ROOT: "   ",
      }),
    ).toThrow();
    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        FFMPEG_BIN: "",
      }),
    ).toThrow();
  });

  it("validates STREAM_IDLE_GRACE_MS as a non-negative integer", () => {
    const immediate = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test",
      STREAM_IDLE_GRACE_MS: "0",
    });
    expect(immediate.streamIdleGraceMs).toBe(0);

    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_IDLE_GRACE_MS: "-1",
      }),
    ).toThrow(/STREAM_IDLE_GRACE_MS/i);
    expect(() =>
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        STREAM_IDLE_GRACE_MS: "12.5",
      }),
    ).toThrow(/STREAM_IDLE_GRACE_MS/i);
  });

  it("accepts documented HDHR_TRANSCODE_PROFILE values and rejects invalid profiles", () => {
    for (const profile of HDHR_TRANSCODE_PROFILES) {
      const config = loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        HDHR_TRANSCODE_PROFILE: profile,
      });
      expect(config.hdhrTranscodeProfile).toBe(profile);
    }

    const badProfiles = ["", "   ", "high", "auto", "internet1080", " mobile "];
    for (const bad of badProfiles) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          HDHR_TRANSCODE_PROFILE: bad,
        }),
      ).toThrow(/HDHR_TRANSCODE_PROFILE/i);
    }
  });

  it("accepts favorites and all for DEFAULT_CHANNEL_FILTER and rejects invalid values", () => {
    for (const filter of ["favorites", "all"] as const) {
      const config = loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        DEFAULT_CHANNEL_FILTER: filter,
      });
      expect(config.defaultChannelFilter).toBe(filter);
    }

    const badFilters = ["", "   ", "fav", "ALL", "Favorites", " all ", "none"];
    for (const bad of badFilters) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          DEFAULT_CHANNEL_FILTER: bad,
        }),
      ).toThrow(/DEFAULT_CHANNEL_FILTER/i);
    }
  });

  it("derives default TRANSCODE_HW_FALLBACK per TRANSCODE_HW_ACCEL mode and allows overrides", () => {
    for (const mode of TRANSCODE_HW_ACCEL_MODES) {
      const cfg = loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        TRANSCODE_HW_ACCEL: mode,
      });
      expect(cfg.transcodeHwAccel).toBe(mode);
      expect(cfg.transcodeHwFallback).toBe(mode === "cpu" || mode === "auto" ? "cpu" : "fail");
    }

    // Empty env values (e.g., Compose `${VAR:-}`) fall back to mode defaults.
    const emptyCompose = loadAppConfig({
      HDHOMERUN_URL: "http://hdhr.example.test",
      TRANSCODE_HW_ACCEL: "qsv",
      TRANSCODE_HW_FALLBACK: "",
      TRANSCODE_HW_DEVICE: "",
    });
    expect(emptyCompose.transcodeHwAccel).toBe("qsv");
    expect(emptyCompose.transcodeHwFallback).toBe("fail");
    expect(emptyCompose.transcodeHwDevice).toBe(DEFAULT_TRANSCODE_HW_DEVICE);

    for (const policy of TRANSCODE_HW_FALLBACK_POLICIES) {
      const cfg = loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        TRANSCODE_HW_ACCEL: "auto",
        TRANSCODE_HW_FALLBACK: policy,
      });
      expect(cfg.transcodeHwFallback).toBe(policy);
    }

    for (const badMode of ["gpu", "VAAPI", "videotoolbox", "   "]) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          TRANSCODE_HW_ACCEL: badMode,
        }),
      ).toThrow(/TRANSCODE_HW_ACCEL/i);
    }

    for (const badFallback of ["none", "warn", "CPU", "   "]) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          TRANSCODE_HW_FALLBACK: badFallback,
        }),
      ).toThrow(/TRANSCODE_HW_FALLBACK/i);
    }
  });

  it("validates TRANSCODE_HW_DEVICE as a safe /dev/ path without traversal or option delimiters", () => {
    expect(
      loadAppConfig({
        HDHOMERUN_URL: "http://hdhr.example.test",
        TRANSCODE_HW_DEVICE: "/dev/dri/renderD129",
      }).transcodeHwDevice,
    ).toBe("/dev/dri/renderD129");

    const badDevices = [
      "/tmp/renderD128",
      "renderD128",
      "/dev/dri/../etc/passwd",
      "/dev/dri/./renderD128",
      "/dev/dri/renderD128,driver=iHD",
      "/dev/dri/renderD128:foo",
      "/dev/dri/render D128",
      "/dev/",
      "/dev/dri//renderD128",
      "   ",
    ];
    for (const badDevice of badDevices) {
      expect(() =>
        loadAppConfig({
          HDHOMERUN_URL: "http://hdhr.example.test",
          TRANSCODE_HW_DEVICE: badDevice,
        }),
      ).toThrow(/TRANSCODE_HW_DEVICE/i);
    }
  });
});
