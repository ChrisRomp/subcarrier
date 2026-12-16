import { describe, expect, it } from "vitest";
import { HDHR_TRANSCODE_PROFILES } from "../../src/sessions/types.js";
import {
  DEFAULT_HLS_OUTPUT_ROOT,
  HLS_VARIANTS,
  buildFfmpegHlsArgs,
  buildTunerStreamUrl,
  createGenerationId,
  redactSensitiveText,
  resolveGenerationDir,
  validateHlsVariants,
} from "../../src/streaming/ffmpeg-command.js";
import { TRANSCODE_PROFILES } from "../../src/streaming/types.js";

describe("ffmpeg-command", () => {
  describe("buildTunerStreamUrl", () => {
    it("shares the single HDHR transcode profile constant with sessions", () => {
      expect(TRANSCODE_PROFILES).toBe(HDHR_TRANSCODE_PROFILES);
    });

    it("builds an explicit tunerN stream URL on port 5004 without transcode query by default", () => {
      const result = buildTunerStreamUrl({
        tunerBaseUrl: "http://192.168.50.10",
        tunerId: "tuner0",
        channel: "2.1",
      });

      expect(result).toEqual({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
        transcodeProfile: null,
      });
    });

    it("treats transcodeProfile literal 'none' as omitting ?transcode=", () => {
      const result = buildTunerStreamUrl({
        tunerBaseUrl: "http://192.168.50.10",
        tunerId: "tuner0",
        channel: "2.1",
        transcodeProfile: "none",
      });

      expect(result).toEqual({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
        transcodeProfile: null,
      });
    });

    it("includes ?transcode= when an explicit non-none transcodeProfile is configured", () => {
      const result = buildTunerStreamUrl({
        tunerBaseUrl: "http://192.168.50.10",
        tunerId: "tuner0",
        channel: "2.1",
        transcodeProfile: "mobile",
      });

      expect(result).toEqual({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        tunerHost: "192.168.50.10",
        transcodeProfile: "mobile",
      });
    });

    it("supports explicit non-default stream port, integer channels, and omitting transcode profile", () => {
      const result = buildTunerStreamUrl({
        tunerBaseUrl: "http://10.0.0.25:5005",
        tunerId: "tuner1",
        channel: "7",
        transcodeProfile: null,
      });

      expect(result).toEqual({
        streamUrl: "http://10.0.0.25:5005/tuner1/v7",
        tunerHost: "10.0.0.25",
        transcodeProfile: null,
      });
    });

    it("rejects /auto and non-tunerN identifiers", () => {
      for (const badTuner of ["auto", "/auto", "/auto/v2.1", "tuner", "tuner0/foo", "../tuner0", ""]) {
        expect(() =>
          buildTunerStreamUrl({
            tunerBaseUrl: "http://192.168.50.10",
            tunerId: badTuner,
            channel: "2.1",
          }),
        ).toThrow(/tuner/i);
      }
    });

    it("rejects invalid channels, credentials, paths, or query strings in tunerBaseUrl", () => {
      expect(() =>
        buildTunerStreamUrl({
          tunerBaseUrl: "http://192.168.50.10",
          tunerId: "tuner0",
          channel: "2.1;rm -rf /",
        }),
      ).toThrow(/channel/i);

      expect(() =>
        buildTunerStreamUrl({
          tunerBaseUrl: "http://user:pass@192.168.50.10",
          tunerId: "tuner0",
          channel: "2.1",
        }),
      ).toThrow(/credentials/i);

      expect(() =>
        buildTunerStreamUrl({
          tunerBaseUrl: "http://192.168.50.10/auto",
          tunerId: "tuner0",
          channel: "2.1",
        }),
      ).toThrow(/path/i);
    });
  });

  describe("generation ID and directory confinement", () => {
    it("defaults HLS output root to /tmp/subcarrier/hls", () => {
      expect(DEFAULT_HLS_OUTPUT_ROOT).toBe("/tmp/subcarrier/hls");
      expect(HLS_VARIANTS).toEqual(["720p", "540p", "360p"]);
    });

    it("creates sanitized generation IDs and confines resolved paths under the HLS root", () => {
      const genId = createGenerationId({ nowMs: 1_700_000_000_000, sequence: 7, randomHex: "ab12cd34" });
      expect(genId).toMatch(/^gen-[a-zA-Z0-9_-]+$/);
      expect(resolveGenerationDir(DEFAULT_HLS_OUTPUT_ROOT, genId)).toBe(
        `/tmp/subcarrier/hls/${genId}`,
      );
    });

    it("rejects unsanitized or traversal generation IDs", () => {
      expect(() => resolveGenerationDir(DEFAULT_HLS_OUTPUT_ROOT, "../escape")).toThrow(/generation/i);
      expect(() => resolveGenerationDir(DEFAULT_HLS_OUTPUT_ROOT, "gen/nested")).toThrow(/generation/i);
      expect(() => resolveGenerationDir(DEFAULT_HLS_OUTPUT_ROOT, "")).toThrow(/generation/i);
    });
  });

  describe("buildFfmpegHlsArgs", () => {
    it("defaults to single-variant 720p H.264 + stereo AAC 48k HLS arguments without split", () => {
      const args = buildFfmpegHlsArgs({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        generationDir: "/tmp/subcarrier/hls/gen-0001",
      });

      expect(args).toEqual([
        "-hide_banner",
        "-loglevel",
        "warning",
        "-stats_period",
        "5",
        "-fflags",
        "+genpts+discardcorrupt",
        "-rw_timeout",
        "10000000",
        "-i",
        "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        "-filter_complex",
        "[0:v]fps=30000/1001,scale=1280:720:flags=bicubic[v720]",
        "-map",
        "[v720]",
        "-map",
        "0:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-profile:v",
        "main",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "60",
        "-keyint_min",
        "60",
        "-sc_threshold",
        "0",
        "-x264-params",
        "keyint=60:min-keyint=60:scenecut=0:open-gop=0",
        "-b:v:0",
        "2800k",
        "-maxrate:v:0",
        "3000k",
        "-bufsize:v:0",
        "5600k",
        "-c:a",
        "aac",
        "-profile:a",
        "aac_low",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-b:a:0",
        "128k",
        "-f",
        "hls",
        "-hls_time",
        "2",
        "-hls_list_size",
        "12",
        "-hls_delete_threshold",
        "4",
        "-hls_flags",
        "delete_segments+independent_segments+temp_file",
        "-master_pl_name",
        "master.m3u8",
        "-var_stream_map",
        "v:0,a:0,name:720p",
        "-hls_segment_filename",
        "/tmp/subcarrier/hls/gen-0001/%v/seg_%05d.ts",
        "/tmp/subcarrier/hls/gen-0001/%v/index.m3u8",
      ]);
      expect(args.join(" ")).not.toContain("append_list");
    });

    it("produces single-variant 540p and 360p HLS arguments without split", () => {
      const args540 = buildFfmpegHlsArgs({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        generationDir: "/tmp/subcarrier/hls/gen-540",
        variants: ["540p"],
      });
      expect(args540[args540.indexOf("-filter_complex") + 1]).toBe(
        "[0:v]fps=30000/1001,scale=960:540:flags=bicubic[v540]",
      );
      expect(args540[args540.indexOf("-b:v:0") + 1]).toBe("1500k");
      expect(args540[args540.indexOf("-maxrate:v:0") + 1]).toBe("1650k");
      expect(args540[args540.indexOf("-bufsize:v:0") + 1]).toBe("3000k");
      expect(args540[args540.indexOf("-b:a:0") + 1]).toBe("128k");
      expect(args540[args540.indexOf("-var_stream_map") + 1]).toBe("v:0,a:0,name:540p");
      expect(args540).not.toContain("-b:v:1");

      const args360 = buildFfmpegHlsArgs({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        generationDir: "/tmp/subcarrier/hls/gen-360",
        variants: ["360p"],
      });
      expect(args360[args360.indexOf("-filter_complex") + 1]).toBe(
        "[0:v]fps=30000/1001,scale=640:360:flags=bicubic[v360]",
      );
      expect(args360[args360.indexOf("-b:v:0") + 1]).toBe("800k");
      expect(args360[args360.indexOf("-maxrate:v:0") + 1]).toBe("880k");
      expect(args360[args360.indexOf("-bufsize:v:0") + 1]).toBe("1600k");
      expect(args360[args360.indexOf("-b:a:0") + 1]).toBe("96k");
      expect(args360[args360.indexOf("-var_stream_map") + 1]).toBe("v:0,a:0,name:360p");
      expect(args360).not.toContain("-b:v:1");
    });

    it("produces the exact verified 720p/540p/360p H.264 + stereo AAC 48k HLS ladder arguments when all variants are requested", () => {
      const args = buildFfmpegHlsArgs({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        generationDir: "/tmp/subcarrier/hls/gen-0001",
        variants: HLS_VARIANTS,
      });

      expect(args).toEqual([
        "-hide_banner",
        "-loglevel",
        "warning",
        "-stats_period",
        "5",
        "-fflags",
        "+genpts+discardcorrupt",
        "-rw_timeout",
        "10000000",
        "-i",
        "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        "-filter_complex",
        "[0:v]fps=30000/1001,split=3[v720in][v540in][v360in];[v720in]scale=1280:720:flags=bicubic[v720];[v540in]scale=960:540:flags=bicubic[v540];[v360in]scale=640:360:flags=bicubic[v360]",
        "-map",
        "[v720]",
        "-map",
        "0:a:0",
        "-map",
        "[v540]",
        "-map",
        "0:a:0",
        "-map",
        "[v360]",
        "-map",
        "0:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-profile:v",
        "main",
        "-pix_fmt",
        "yuv420p",
        "-g",
        "60",
        "-keyint_min",
        "60",
        "-sc_threshold",
        "0",
        "-x264-params",
        "keyint=60:min-keyint=60:scenecut=0:open-gop=0",
        "-b:v:0",
        "2800k",
        "-maxrate:v:0",
        "3000k",
        "-bufsize:v:0",
        "5600k",
        "-b:v:1",
        "1500k",
        "-maxrate:v:1",
        "1650k",
        "-bufsize:v:1",
        "3000k",
        "-b:v:2",
        "800k",
        "-maxrate:v:2",
        "880k",
        "-bufsize:v:2",
        "1600k",
        "-c:a",
        "aac",
        "-profile:a",
        "aac_low",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-b:a:0",
        "128k",
        "-b:a:1",
        "128k",
        "-b:a:2",
        "96k",
        "-f",
        "hls",
        "-hls_time",
        "2",
        "-hls_list_size",
        "12",
        "-hls_delete_threshold",
        "4",
        "-hls_flags",
        "delete_segments+independent_segments+temp_file",
        "-master_pl_name",
        "master.m3u8",
        "-var_stream_map",
        "v:0,a:0,name:720p v:1,a:1,name:540p v:2,a:2,name:360p",
        "-hls_segment_filename",
        "/tmp/subcarrier/hls/gen-0001/%v/seg_%05d.ts",
        "/tmp/subcarrier/hls/gen-0001/%v/index.m3u8",
      ]);
      expect(args.join(" ")).not.toContain("append_list");
    });

    it("deduplicates variants and rejects empty or invalid variant lists", () => {
      expect(validateHlsVariants(["540p", "540p", "360p"])).toEqual(["540p", "360p"]);
      expect(() => validateHlsVariants([])).toThrow(/at least one/i);
      expect(() => validateHlsVariants(["1080p" as never])).toThrow(/Invalid HLS variant/i);
      expect(() =>
        buildFfmpegHlsArgs({
          streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
          generationDir: "/tmp/subcarrier/hls/gen-0001",
          variants: [],
        }),
      ).toThrow(/at least one/i);
    });

    it("places -rw_timeout network read timeout before -i", () => {
      const args = buildFfmpegHlsArgs({
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        generationDir: "/tmp/subcarrier/hls/gen-0001",
      });

      const rwTimeoutIdx = args.indexOf("-rw_timeout");
      const inputIdx = args.indexOf("-i");

      expect(rwTimeoutIdx).toBeGreaterThan(-1);
      expect(args[rwTimeoutIdx + 1]).toBe("10000000");
      expect(inputIdx).toBeGreaterThan(rwTimeoutIdx + 1);
    });
  });

  describe("redactSensitiveText", () => {
    it("redacts full stream URLs and raw tuner hosts from logs and stderr", () => {
      const raw =
        "Error opening input http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile from host 192.168.50.10";
      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).not.toContain("192.168.50.10");
      expect(sanitized).not.toContain("http://");
      expect(sanitized).toContain("<REDACTED_STREAM_URL>");
      expect(sanitized).toContain("<REDACTED_TUNER_HOST>");
    });

    it("redacts complete alternate same-host http(s) URLs including paths and query strings before replacing standalone hostnames", () => {
      const raw = [
        "redirected to https://192.168.50.10:5004/auto/v4.1?transcode=heavy&secret=xyz",
        "and http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile&extra=leak",
        "from host 192.168.50.10",
      ].join(" ");
      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1?transcode=mobile",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        "redirected to <REDACTED_URL> and <REDACTED_STREAM_URL> from host <REDACTED_TUNER_HOST>",
      );
      expect(sanitized).not.toContain("192.168.50.10");
      expect(sanitized).not.toContain("/auto/v4.1");
      expect(sanitized).not.toContain("secret=xyz");
      expect(sanitized).not.toContain("extra=leak");
    });

    it("redacts complete IPv6 same-host URLs before standalone bracketed or bare IPv6 hosts", () => {
      const raw =
        "failed http://[fd00::10]:5004/tuner1/v7?token=abc on [fd00::10] (fd00::10)";
      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://[fd00::10]:5004/tuner0/v2.1",
        tunerHost: "fd00::10",
      });

      expect(sanitized).toBe(
        "failed <REDACTED_URL> on <REDACTED_TUNER_HOST> (<REDACTED_TUNER_HOST>)",
      );
      expect(sanitized).not.toContain("fd00::10");
      expect(sanitized).not.toContain("token=abc");
    });

    it("redacts tcp:// URLs including alternate hosts, paths, and query strings", () => {
      const raw =
        "connection failed to tcp://alternate.example:5004/path?secret=x from 192.168.50.10";
      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        "connection failed to <REDACTED_URL> from <REDACTED_TUNER_HOST>",
      );
      expect(sanitized).not.toContain("tcp://");
      expect(sanitized).not.toContain("alternate.example");
      expect(sanitized).not.toContain("/path");
      expect(sanitized).not.toContain("secret=x");
      expect(sanitized).not.toContain("192.168.50.10");
    });

    it("does not truncate URL redaction at apostrophes in paths or query strings", () => {
      const raw = [
        "failed http://192.168.50.10:5004/tuner0/o'clock?token=a'b&secret=leak1",
        "and tcp://alternate.example:5004/path'part?secret=x'y",
      ].join(" ");
      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe("failed <REDACTED_URL> and <REDACTED_URL>");
      expect(sanitized).not.toContain("clock");
      expect(sanitized).not.toContain("secret=leak1");
      expect(sanitized).not.toContain("part");
      expect(sanitized).not.toContain("secret=x");
    });

    it("redacts alternate DNS and HTTP host diagnostic fields including ports and quotes", () => {
      const raw = [
        "Failed to resolve hostname alternate.example:5004",
        "Failed to resolve hostname internal-alt: Name or service not known",
        "Host: alternate.example",
        "Host: [fd00::20]:5004",
        "host name 'alternate.example'",
        'hostname "alternate.example:5004"',
        "hostname: redirect.local",
        "hostname=redirect2.local",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "Failed to resolve hostname <REDACTED_HOST>",
          "Failed to resolve hostname <REDACTED_HOST>: Name or service not known",
          "Host: <REDACTED_HOST>",
          "Host: <REDACTED_HOST>",
          "host name '<REDACTED_HOST>'",
          'hostname "<REDACTED_HOST>"',
          "hostname: <REDACTED_HOST>",
          "hostname=<REDACTED_HOST>",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate.example");
      expect(sanitized).not.toContain("internal-alt");
      expect(sanitized).not.toContain("fd00::20");
      expect(sanitized).not.toContain("redirect.local");
      expect(sanitized).not.toContain("redirect2.local");
    });

    it("redacts case-insensitive line-start Host headers and unquoted single-label hostname fields", () => {
      const raw = [
        "host: alternate-box",
        "HOST: alternate-box",
        "HoSt: alternate-box",
        "  host: alternate-box",
        "hostname alternate-box",
        "host name alternate-box",
        "HOST NAME alternate-box",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "host: <REDACTED_HOST>",
          "HOST: <REDACTED_HOST>",
          "HoSt: <REDACTED_HOST>",
          "  host: <REDACTED_HOST>",
          "hostname <REDACTED_HOST>",
          "host name <REDACTED_HOST>",
          "HOST NAME <REDACTED_HOST>",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
    });

    it("redacts line-start single-label hostname fields ending at EOF with trailing spaces or tabs", () => {
      const context = {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      };

      expect(redactSensitiveText("hostname alternate-box   ", context)).toBe(
        "hostname <REDACTED_HOST>   ",
      );
      expect(redactSensitiveText("host name alternate-box\t ", context)).toBe(
        "host name <REDACTED_HOST>\t ",
      );
      expect(redactSensitiveText("  host\tname\talternate-box \t", context)).toBe(
        "  host\tname\t<REDACTED_HOST> \t",
      );
    });

    it("redacts line-start hostname and host name values followed by a colon separator while preserving inline prose", () => {
      const raw = [
        "hostname alternate-box: diagnostic text",
        "host name alternate-box: diagnostic",
        "  host\tname  alternate-box: diagnostic text",
        "The hostname lookup: timed out",
        "Error in host name lookup: bad format",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "hostname <REDACTED_HOST>: diagnostic text",
          "host name <REDACTED_HOST>: diagnostic",
          "  host\tname  <REDACTED_HOST>: diagnostic text",
          "The hostname lookup: timed out",
          "Error in host name lookup: bad format",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
    });

    it("redacts line-start hostname and host name values with horizontal whitespace before colon while preserving inline prose", () => {
      const raw = [
        "hostname alternate-box   : diagnostic text",
        "host name alternate-box\t: diagnostic",
        "  host\tname  alternate-box \t : diagnostic text",
        "The hostname lookup   : timed out",
        "Error in host name lookup\t: bad format",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "hostname <REDACTED_HOST>   : diagnostic text",
          "host name <REDACTED_HOST>\t: diagnostic",
          "  host\tname  <REDACTED_HOST> \t : diagnostic text",
          "The hostname lookup   : timed out",
          "Error in host name lookup\t: bad format",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
    });

    it("redacts line-start bare Host labels with horizontal whitespace before colon across cases while preserving inline prose", () => {
      const raw = [
        "Host   : private",
        "host   : private",
        "HoSt\t: private",
        "  HOST \t : private-box",
        "Error on host   : connection refused",
        "Error on Host\t: alternate.example",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "Host   : <REDACTED_HOST>",
          "host   : <REDACTED_HOST>",
          "HoSt\t: <REDACTED_HOST>",
          "  HOST \t : <REDACTED_HOST>",
          "Error on host   : connection refused",
          "Error on Host\t: <REDACTED_HOST>",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("private");
      expect(sanitized).not.toContain("alternate.example");
    });

    it("redacts inline single-label hostname and host name fields after field-style prefixes while preserving prose", () => {
      const raw = [
        "ffmpeg: hostname alternate-box",
        "proxy: hostname alternate-box",
        "proxy: host name alternate-box",
        "peer=hostname alternate-box",
        "peer = host name alternate-box",
        "ffmpeg: hostname alternate-box: connection refused",
        "proxy: host name alternate-box   : diagnostic text",
        "[hostname alternate-box]",
        "[hostname alternate-box]: diagnostic text",
        "[http @ 0x1234] hostname alternate-box",
        "proxy: hostname 'alternate-box' failed",
        "server hostname status",
        "The hostname is invalid",
        "hostname resolution failed",
        "proxy: hostname resolution failed",
        "proxy: server hostname status",
        "proxy: The hostname is invalid",
        "err: host: connection refused",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "ffmpeg: hostname <REDACTED_HOST>",
          "proxy: hostname <REDACTED_HOST>",
          "proxy: host name <REDACTED_HOST>",
          "peer=hostname <REDACTED_HOST>",
          "peer = host name <REDACTED_HOST>",
          "ffmpeg: hostname <REDACTED_HOST>: connection refused",
          "proxy: host name <REDACTED_HOST>   : diagnostic text",
          "[hostname <REDACTED_HOST>]",
          "[hostname <REDACTED_HOST>]: diagnostic text",
          "[http @ 0x1234] hostname <REDACTED_HOST>",
          "proxy: hostname '<REDACTED_HOST>' failed",
          "server hostname status",
          "The hostname is invalid",
          "hostname <REDACTED_HOST> failed",
          "proxy: hostname <REDACTED_HOST> failed",
          "proxy: server hostname status",
          "proxy: The hostname is invalid",
          "err: host: connection refused",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
    });

    it("redacts inline bare Host: fields after explicit field prefixes while preserving prose", () => {
      const raw = [
        "proxy: Host: private-box",
        "proxy: host: private-box",
        "[http] Host: alternate-box",
        "peer=Host: private-box",
        "proxy: Host   : private-box",
        "err: host: connection refused",
        "Error on host: connection refused",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "proxy: Host: <REDACTED_HOST>",
          "proxy: host: <REDACTED_HOST>",
          "[http] Host: <REDACTED_HOST>",
          "peer=Host: <REDACTED_HOST>",
          "proxy: Host   : <REDACTED_HOST>",
          "err: host: connection refused",
          "Error on host: connection refused",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("private-box");
      expect(sanitized).not.toContain("alternate-box");
    });

    it("redacts allowlisted-looking values on bare Host: after explicit field prefixes at line end or before colon while preserving inline prose", () => {
      const raw = [
        "proxy: Host: status",
        "proxy: host: connection   ",
        "[http] Host: timeout",
        "peer=Host: lookup: failed",
        "proxy: Host: status: connection refused",
        "proxy: Host: status   : diagnostic text",
        "[Host: status]",
        "[Host: status]: diagnostic",
        "[Host: status] failed",
        "[Host: alternate-box] failed",
        "err: host: connection refused",
        "proxy: host: lookup failed",
        "Error on host: status",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "proxy: Host: <REDACTED_HOST>",
          "proxy: host: <REDACTED_HOST>   ",
          "[http] Host: <REDACTED_HOST>",
          "peer=Host: <REDACTED_HOST>: failed",
          "proxy: Host: <REDACTED_HOST>: connection refused",
          "proxy: Host: <REDACTED_HOST>   : diagnostic text",
          "[Host: <REDACTED_HOST>]",
          "[Host: <REDACTED_HOST>]: diagnostic",
          "[Host: <REDACTED_HOST>] failed",
          "[Host: <REDACTED_HOST>] failed",
          "err: host: connection refused",
          "proxy: host: lookup failed",
          "Error on host: status",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
    });

    it("treats trailing closing bracket as a field terminator in committed bare-Host continuation", () => {
      const context = {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      };

      const bracketed = redactSensitiveText("status] failed", context, {
        atLineStart: false,
        afterFieldPrefix: true,
        committedLabelState: {
          kind: "expect_bare_host_value",
          atLineStart: false,
          afterFieldPrefix: true,
        },
      });
      expect(bracketed).toBe("<REDACTED_HOST>] failed");

      const prose = redactSensitiveText("connection refused", context, {
        atLineStart: false,
        afterFieldPrefix: true,
        committedLabelState: {
          kind: "expect_bare_host_value",
          atLineStart: false,
          afterFieldPrefix: true,
        },
      });
      expect(prose).toBe("connection refused");
    });

    it("redacts bracketed bare Host: fields with horizontal whitespace before closing bracket while preserving prose", () => {
      const context = {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      };

      const raw = [
        "[Host: status ] failed",
        "[Host: status\t] failed",
        "[Host: alternate-box\t] failed",
        "[http] Host: status ] failed",
        "err: host: connection refused",
        "Error on host: status ] failed",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, context);

      expect(sanitized).toBe(
        [
          "[Host: <REDACTED_HOST> ] failed",
          "[Host: <REDACTED_HOST>\t] failed",
          "[Host: <REDACTED_HOST>\t] failed",
          "[http] Host: <REDACTED_HOST> ] failed",
          "err: host: connection refused",
          "Error on host: status ] failed",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");

      const continuationSpaces = redactSensitiveText("status ] failed", context, {
        atLineStart: false,
        afterFieldPrefix: true,
        committedLabelState: {
          kind: "expect_bare_host_value",
          atLineStart: false,
          afterFieldPrefix: true,
        },
      });
      expect(continuationSpaces).toBe("<REDACTED_HOST> ] failed");

      const continuationTab = redactSensitiveText("status \t] failed", context, {
        atLineStart: false,
        afterFieldPrefix: true,
        committedLabelState: {
          kind: "expect_bare_host_value",
          atLineStart: false,
          afterFieldPrefix: true,
        },
      });
      expect(continuationTab).toBe("<REDACTED_HOST> \t] failed");
    });

    it("redacts resolver and Host fields containing oversized horizontal whitespace", () => {
      const hugeSpaces = " ".repeat(512);
      const hugeTabs = "\t".repeat(512);
      const raw = [
        `Failed to resolve${hugeSpaces}${hugeTabs}hostname private-box`,
        `Failed to resolve${hugeSpaces}host${hugeTabs}name${hugeSpaces}private-box`,
        `proxy: Host${hugeSpaces}:${hugeTabs}status`,
        `err: host${hugeSpaces}:${hugeTabs}connection refused`,
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          `Failed to resolve${hugeSpaces}${hugeTabs}hostname <REDACTED_HOST>`,
          `Failed to resolve${hugeSpaces}host${hugeTabs}name${hugeSpaces}<REDACTED_HOST>`,
          `proxy: Host${hugeSpaces}:${hugeTabs}<REDACTED_HOST>`,
          `err: host${hugeSpaces}:${hugeTabs}connection refused`,
        ].join("\n"),
      );
      expect(sanitized).not.toContain("private-box");
    });

    it("redacts inline single-label hostname values followed by trailing text after explicit field prefixes while preserving prose", () => {
      const raw = [
        "proxy: hostname private-box failed",
        "proxy: host name private-box timed out",
        "[http] hostname alternate-box failed",
        "peer=hostname private-box unreachable",
        "hostname resolution failed",
        "server hostname status",
        "proxy: hostname resolution failed",
        "proxy: hostname lookup failed",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "proxy: hostname <REDACTED_HOST> failed",
          "proxy: host name <REDACTED_HOST> timed out",
          "[http] hostname <REDACTED_HOST> failed",
          "peer=hostname <REDACTED_HOST> unreachable",
          "hostname <REDACTED_HOST> failed",
          "server hostname status",
          "proxy: hostname <REDACTED_HOST> failed",
          "proxy: hostname <REDACTED_HOST> failed",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("private-box");
      expect(sanitized).not.toContain("alternate-box");
    });

    it("unconditionally redacts line-start and field-prefixed single-label hostname fields even when values are prose-like words while preserving normal prose", () => {
      const raw = [
        "hostname alternate-box failed",
        "host name alternate-box timed out",
        "  host\tname  private-box unreachable",
        "HOST NAME alternate-box connection refused",
        "hostname resolution failed",
        "hostname status failed",
        "hostname status unavailable",
        "host name lookup failed",
        "proxy: hostname status failed",
        "proxy: host name timeout failed",
        "server hostname status",
        "The hostname is invalid",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "hostname <REDACTED_HOST> failed",
          "host name <REDACTED_HOST> timed out",
          "  host\tname  <REDACTED_HOST> unreachable",
          "HOST NAME <REDACTED_HOST> connection refused",
          "hostname <REDACTED_HOST> failed",
          "hostname <REDACTED_HOST> failed",
          "hostname <REDACTED_HOST> unavailable",
          "host name <REDACTED_HOST> failed",
          "proxy: hostname <REDACTED_HOST> failed",
          "proxy: host name <REDACTED_HOST> failed",
          "server hostname status",
          "The hostname is invalid",
        ].join("\n"),
      );
      expect(sanitized).not.toContain("alternate-box");
      expect(sanitized).not.toContain("private-box");
      expect(sanitized).not.toContain("resolution");
      expect(sanitized).not.toContain("lookup");
      expect(sanitized).not.toContain("timeout");
    });

    it("redacts ambiguous single-label hostname status/resolution fields directly without leaking private or allowlisted field values", () => {
      const context = {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      };

      const statusSanitized = redactSensitiveText("hostname status failed", context);
      expect(statusSanitized).toBe("hostname <REDACTED_HOST> failed");
      expect(statusSanitized).not.toContain("status");

      const resolutionSanitized = redactSensitiveText("hostname resolution failed", context);
      expect(resolutionSanitized).toBe("hostname <REDACTED_HOST> failed");
      expect(resolutionSanitized).not.toContain("resolution");

      const hostNameSanitized = redactSensitiveText("host name status failed", context);
      expect(hostNameSanitized).toBe("host name <REDACTED_HOST> failed");
      expect(hostNameSanitized).not.toContain("status");

      const prefixedSanitized = redactSensitiveText("proxy: hostname resolution failed", context);
      expect(prefixedSanitized).toBe("proxy: hostname <REDACTED_HOST> failed");
      expect(prefixedSanitized).not.toContain("resolution");
    });

    it("does not over-redact normal prose containing host or hostname words", () => {
      const raw = [
        "The host is ready",
        "The hostname is invalid",
        "hostname resolution failed",
        "server hostname status",
        "Error on host: connection refused",
        "Invalid tunerBaseUrl: missing hostname.",
        "from host 192.168.50.10",
      ].join("\n");

      const sanitized = redactSensitiveText(raw, {
        streamUrl: "http://192.168.50.10:5004/tuner0/v2.1",
        tunerHost: "192.168.50.10",
      });

      expect(sanitized).toBe(
        [
          "The host is ready",
          "The hostname is invalid",
          "hostname <REDACTED_HOST> failed",
          "server hostname status",
          "Error on host: connection refused",
          "Invalid tunerBaseUrl: missing hostname.",
          "from host <REDACTED_TUNER_HOST>",
        ].join("\n"),
      );
    });
  });
});
