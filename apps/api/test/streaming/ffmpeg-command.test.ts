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
    it("produces the exact verified 720p/540p/360p H.264 + stereo AAC 48k HLS ladder arguments", () => {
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
  });
});
