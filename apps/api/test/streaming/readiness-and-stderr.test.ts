import { describe, expect, it } from "vitest";
import { checkGenerationReady } from "../../src/streaming/readiness.js";
import { BoundedStderrBuffer } from "../../src/streaming/stderr-buffer.js";
import type { FsHelpers } from "../../src/streaming/types.js";

function createMemoryFs(files: Record<string, string>): FsHelpers {
  return {
    async mkdir() {},
    async readFile(filePath: string) {
      if (!(filePath in files)) {
        const err = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return files[filePath];
    },
    async stat(filePath: string) {
      if (!(filePath in files)) {
        const err = new Error(`ENOENT: ${filePath}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      }
      return {
        size: Buffer.byteLength(files[filePath], "utf8"),
        isFile: () => true,
      };
    },
    async rm() {},
  };
}

const VALID_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  '#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
  "720p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=1790800,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"',
  "540p/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=985600,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
  "360p/index.m3u8",
].join("\n");

const VALID_VARIANT = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  "#EXT-X-TARGETDURATION:2",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-INDEPENDENT-SEGMENTS",
  "#EXTINF:2.002000,",
  "seg_00000.ts",
].join("\n");

describe("BoundedStderrBuffer", () => {
  it("bounds stored stderr to maxBytes while keeping the most recent tail and redacting private URLs", () => {
    const buffer = new BoundedStderrBuffer(64, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1?transcode=mobile",
      tunerHost: "192.168.1.50",
    });

    buffer.append("first-line-that-will-be-evicted-0123456789\n");
    buffer.append("opening http://192.168.1.50:5004/tuner0/v2.1?transcode=mobile ok\n");

    const tail = buffer.toString();
    expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(64);
    expect(tail).not.toContain("192.168.1.50");
    expect(tail).toContain("<REDACTED_STREAM_URL>");
    expect(tail).not.toContain("first-line");
  });
});

describe("checkGenerationReady", () => {
  const genDir = "/tmp/subcarrier/hls/gen-test";

  it("returns false when master.m3u8 is missing", async () => {
    const fs = createMemoryFs({});
    expect(await checkGenerationReady(genDir, fs)).toBe(false);
  });

  it("returns false when a variant playlist or its first segment file is missing", async () => {
    const fsMissingSegment = createMemoryFs({
      [`${genDir}/master.m3u8`]: VALID_MASTER,
      [`${genDir}/720p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/720p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/540p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/540p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/360p/index.m3u8`]: VALID_VARIANT,
      // missing 360p/seg_00000.ts
    });

    expect(await checkGenerationReady(genDir, fsMissingSegment)).toBe(false);
  });

  it("returns true only when master, all 3 variant playlists, and each first segment exist and are non-empty", async () => {
    const fsComplete = createMemoryFs({
      [`${genDir}/master.m3u8`]: VALID_MASTER,
      [`${genDir}/720p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/720p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/540p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/540p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/360p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/360p/seg_00000.ts`]: "ts-bytes",
    });

    expect(await checkGenerationReady(genDir, fsComplete)).toBe(true);
  });
});
