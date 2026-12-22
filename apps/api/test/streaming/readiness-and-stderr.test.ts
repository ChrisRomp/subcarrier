import { describe, expect, it } from "vitest";
import { checkGenerationReady } from "../../src/streaming/readiness.js";
import { BoundedStderrBuffer } from "../../src/streaming/stderr-buffer.js";
import type { FsHelpers } from "../../src/streaming/types.js";

function createMemoryFs(files: Record<string, string>): FsHelpers {
  return {
    async lstat() {
      return { uid: process.geteuid!(), mode: 0o700, isDirectory: () => true };
    },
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

  it("decodes multibyte UTF-8 sequences split across Buffer chunks without corruption", () => {
    const buffer = new BoundedStderrBuffer(128);
    const full = Buffer.from("café €100 🚀 ok\n", "utf8");

    // Feed 1 byte at a time so every 2-, 3-, and 4-byte UTF-8 sequence is split across chunks.
    for (let i = 0; i < full.length; i += 1) {
      buffer.append(full.subarray(i, i + 1));
    }

    const result = buffer.toString();
    expect(result).toBe("café €100 🚀 ok\n");
    expect(result).not.toContain("\uFFFD");
  });

  it("redacts stream URLs, alternate paths, and query strings split across chunk boundaries", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1?transcode=mobile",
      tunerHost: "192.168.1.50",
    };

    const buffer = new BoundedStderrBuffer(256, context);
    buffer.append("opening ht");
    buffer.append("tp://192.168.");
    // Mid-URL read must not leak partial URL or break redaction of the remaining chunks.
    const midRead = buffer.toString();
    expect(midRead).not.toContain("192.168.");
    expect(midRead).toContain("<REDACTED_URL>");

    buffer.append("1.50:5004/tuner0/");
    buffer.append("v2.1?transcode=mobile");
    buffer.append(" next https://192.168.1.50:5004/auto/");
    buffer.append("v4.1?token=secret123&mode=raw done\n");

    const result = buffer.toString();
    expect(result).toBe("opening <REDACTED_STREAM_URL> next <REDACTED_URL> done\n");
    expect(result).not.toContain("192.168");
    expect(result).not.toContain("tuner0");
    expect(result).not.toContain("secret123");
    expect(result).not.toContain("mode=raw");
  });

  it("redacts standalone tuner hostnames split across chunk boundaries", () => {
    const buffer = new BoundedStderrBuffer(128, {
      tunerHost: "192.168.1.50",
    });

    buffer.append("connect to 192.168.");
    buffer.append("1.50 refused\n");

    expect(buffer.toString()).toBe("connect to <REDACTED_TUNER_HOST> refused\n");
  });

  it("handles oversized URLs split across chunks with bounded state and without leaking tail query params", () => {
    const buffer = new BoundedStderrBuffer(64, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("err http://192.168.1.50:5004/path/" + "a".repeat(1024));
    buffer.append("b".repeat(2048) + "?secret=leaked_value");
    buffer.append("&more=secret2 end\n");

    const result = buffer.toString();
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(64);
    expect(result).toBe("err <REDACTED_URL> end\n");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("leaked_value");
  });

  it("holds incomplete http(s) scheme prefixes on raw text even when tunerHost overlaps the scheme", () => {
    const overlappingPrefixBuffer = new BoundedStderrBuffer(128, {
      tunerHost: "http-host",
    });
    overlappingPrefixBuffer.append("http");
    overlappingPrefixBuffer.append("://private/path?secret=x");

    const overlappingPrefixResult = overlappingPrefixBuffer.toString();
    expect(overlappingPrefixResult).toBe("<REDACTED_URL>");
    expect(overlappingPrefixResult).not.toContain("private");
    expect(overlappingPrefixResult).not.toContain("secret=x");

    const exactSchemeHostBuffer = new BoundedStderrBuffer(128, {
      tunerHost: "http",
    });
    exactSchemeHostBuffer.append("http");
    exactSchemeHostBuffer.append("://private/path?secret=x");

    const exactSchemeHostResult = exactSchemeHostBuffer.toString();
    expect(exactSchemeHostResult).toBe("<REDACTED_URL>");
    expect(exactSchemeHostResult).not.toContain("private");
    expect(exactSchemeHostResult).not.toContain("secret=x");
  });

  it("omits unresolved partial hostname and streamUrl prefixes from toString() until completed", () => {
    const buffer = new BoundedStderrBuffer(128, {
      tunerHost: "192.0.2.10",
    });

    buffer.append("connect to 192.0.2.");
    const midRead = buffer.toString();
    expect(midRead).toBe("connect to ");
    expect(midRead).not.toContain("192.0.2");

    buffer.append("10 refused\n");
    const finalRead = buffer.toString();
    expect(finalRead).toBe("connect to <REDACTED_TUNER_HOST> refused\n");
    expect(finalRead).not.toContain("192.0.2");
  });

  it("omits bare incomplete scheme prefixes from toString() while still redacting completed URLs", () => {
    const buffer = new BoundedStderrBuffer(128, {
      streamUrl: "http://192.0.2.10:5004/tuner0/v2.1",
      tunerHost: "192.0.2.10",
    });

    buffer.append("opening http://");
    expect(buffer.toString()).toBe("opening ");

    buffer.append("192.0.2.10:5004/tuner0/v2.1");
    expect(buffer.toString()).toBe("opening <REDACTED_STREAM_URL>");

    buffer.append(" ok\n");
    expect(buffer.toString()).toBe("opening <REDACTED_STREAM_URL> ok\n");
  });

  it("does not split and leak a complete self-overlapping tunerHost at a chunk boundary", () => {
    const buffer = new BoundedStderrBuffer(128, {
      tunerHost: "192.168.1.1",
    });

    buffer.append("connect to 192.168.1.1");
    expect(buffer.toString()).toBe("connect to ");
    expect(buffer.toString()).not.toContain("192.168.1.");

    buffer.append(" refused\n");
    expect(buffer.toString()).toBe("connect to <REDACTED_TUNER_HOST> refused\n");
  });

  it("redacts tcp:// URLs split across chunk boundaries including scheme and query splits", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("connecting tc");
    expect(buffer.toString()).toBe("connecting ");

    buffer.append("p://alternate.");
    const midRead = buffer.toString();
    expect(midRead).toBe("connecting <REDACTED_URL>");
    expect(midRead).not.toContain("alternate.");

    buffer.append("example:5004/path");
    buffer.append("?secret=x done\n");

    const result = buffer.toString();
    expect(result).toBe("connecting <REDACTED_URL> done\n");
    expect(result).not.toContain("tcp://");
    expect(result).not.toContain("alternate.example");
    expect(result).not.toContain("/path");
    expect(result).not.toContain("secret=x");
  });

  it("does not treat apostrophes as URL delimiters across pending chunks or mid-URL reads", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("opening tcp://alternate.example:5004/o'cl");
    const midRead = buffer.toString();
    expect(midRead).toBe("opening <REDACTED_URL>");
    expect(midRead).not.toContain("alternate.example");
    expect(midRead).not.toContain("cl");

    buffer.append("ock?secret=x'y&more=z ok\n");
    const result = buffer.toString();
    expect(result).toBe("opening <REDACTED_URL> ok\n");
    expect(result).not.toContain("clock");
    expect(result).not.toContain("secret=x");
    expect(result).not.toContain("more=z");
  });

  it("discards oversized tcp:// URLs through apostrophe suffixes without leaking tail query params", () => {
    const buffer = new BoundedStderrBuffer(64, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("err tcp://alternate.example:5004/path/" + "a".repeat(1024));
    buffer.append("b".repeat(2048) + "'?secret=leaked_value");
    buffer.append("&more=secret2' end\n");

    const result = buffer.toString();
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(64);
    expect(result).toBe("err <REDACTED_URL> end\n");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("leaked_value");
    expect(result).not.toContain("more=");
  });

  it("holds incomplete DNS host fields across chunks, safely redacts pending host fields in toString(), and redacts on completion", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("Failed to resolve hostname alternate.");
    const midRead = buffer.toString();
    expect(midRead).toBe("Failed to resolve hostname <REDACTED_HOST>");
    expect(midRead).not.toContain("alternate.");

    buffer.append("example:5004\n");
    const finalRead = buffer.toString();
    expect(finalRead).toBe("Failed to resolve hostname <REDACTED_HOST>\n");
    expect(finalRead).not.toContain("alternate.example");
    expect(finalRead).not.toContain("5004");
  });

  it("redacts Host header and quoted host name fields split across label and value boundaries without mid-read leaks", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("req Ho");
    expect(buffer.toString()).toBe("req ");

    buffer.append("st: alt");
    const midHeaderRead = buffer.toString();
    expect(midHeaderRead).toBe("req ");
    expect(midHeaderRead).not.toContain("alt");

    buffer.append("ernate.example:5004\r\n");
    expect(buffer.toString()).toBe("req Host: <REDACTED_HOST>\r\n");

    buffer.append("err host na");
    buffer.append("me 'alt");
    const midQuotedRead = buffer.toString();
    expect(midQuotedRead).toBe("req Host: <REDACTED_HOST>\r\nerr host name '<REDACTED_HOST>");
    expect(midQuotedRead).not.toContain("alt");

    buffer.append("ernate.example' failed\n");
    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      "req Host: <REDACTED_HOST>\r\nerr host name '<REDACTED_HOST>' failed\n",
    );
    expect(finalRead).not.toContain("alternate.example");
  });

  it("redacts split lowercase host headers and unquoted single-label hostname fields without leaking pending values or over-redacting split prose", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("ho");
    expect(buffer.toString()).toBe("");

    buffer.append("st: alt");
    const midHostRead = buffer.toString();
    expect(midHostRead).toBe("host: <REDACTED_HOST>");
    expect(midHostRead).not.toContain("alt");

    buffer.append("ernate-box\r\n");
    expect(buffer.toString()).toBe("host: <REDACTED_HOST>\r\n");

    buffer.append("hostna");
    buffer.append("me alt");
    const midHostnameRead = buffer.toString();
    expect(midHostnameRead).toBe("host: <REDACTED_HOST>\r\nhostname <REDACTED_HOST>");
    expect(midHostnameRead).not.toContain("alt");

    buffer.append("ernate-box\n");
    expect(buffer.toString()).toBe(
      "host: <REDACTED_HOST>\r\nhostname <REDACTED_HOST>\n",
    );

    buffer.append("host na");
    buffer.append("me alt");
    const midHostNameRead = buffer.toString();
    expect(midHostNameRead).toBe(
      "host: <REDACTED_HOST>\r\nhostname <REDACTED_HOST>\nhost name <REDACTED_HOST>",
    );
    expect(midHostNameRead).not.toContain("alt");

    buffer.append("ernate-box\n");
    buffer.append("Error on ho");
    buffer.append("st: connection refused\n");
    buffer.append("hostname resolution ");
    buffer.append("failed\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "host: <REDACTED_HOST>\r\n",
        "hostname <REDACTED_HOST>\n",
        "host name <REDACTED_HOST>\n",
        "Error on host: connection refused\n",
        "hostname <REDACTED_HOST> failed\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
  });

  it("holds line-start single-label hostname fields with trailing spaces/tabs until line termination without leaking snapshots", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("hostname alt");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>");

    buffer.append("ernate-box   \t");
    const midRead = buffer.toString();
    expect(midRead).toBe("hostname <REDACTED_HOST>   \t");
    expect(midRead).not.toContain("alternate-box");

    buffer.append("\n");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>   \t\n");

    buffer.append("hostname resolution   ");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>   \t\nhostname <REDACTED_HOST>   ");

    buffer.append("failed\n");
    expect(buffer.toString()).toBe(
      "hostname <REDACTED_HOST>   \t\nhostname <REDACTED_HOST>   failed\n",
    );
  });

  it("redacts split line-start colon-separated hostname fields without leaking mid-read snapshots while preserving inline prose", () => {
    const buffer = new BoundedStderrBuffer(256, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("hostname alt");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>");
    buffer.append("ernate-box:");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>:");
    buffer.append(" diagnostic text\n");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>: diagnostic text\n");

    buffer.append("host name alt");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>: diagnostic text\nhost name <REDACTED_HOST>");
    buffer.append("ernate-box: diagnostic\n");
    buffer.append("The hostname look");
    buffer.append("up: timed out\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "hostname <REDACTED_HOST>: diagnostic text\n",
        "host name <REDACTED_HOST>: diagnostic\n",
        "The hostname lookup: timed out\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
  });

  it("redacts split line-start hostname fields with horizontal whitespace before colon without leaking mid-read snapshots", () => {
    const buffer = new BoundedStderrBuffer(512, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("hostname alternate-box");
    const midAtValue = buffer.toString();
    expect(midAtValue).toBe("hostname <REDACTED_HOST>");
    expect(midAtValue).not.toContain("alternate-box");

    buffer.append("   ");
    const midAtSpaces = buffer.toString();
    expect(midAtSpaces).toBe("hostname <REDACTED_HOST>   ");
    expect(midAtSpaces).not.toContain("alternate-box");

    buffer.append(": diagnostic text\n");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>   : diagnostic text\n");

    buffer.append("host name alt");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST>   : diagnostic text\nhost name <REDACTED_HOST>");
    buffer.append("ernate-box\t");
    const midAtTab = buffer.toString();
    expect(midAtTab).toBe("hostname <REDACTED_HOST>   : diagnostic text\nhost name <REDACTED_HOST>\t");
    expect(midAtTab).not.toContain("alternate-box");

    buffer.append(": diagnostic\n");
    expect(buffer.toString()).toBe(
      "hostname <REDACTED_HOST>   : diagnostic text\nhost name <REDACTED_HOST>\t: diagnostic\n",
    );

    buffer.append("  host\tname  alternate-box \t");
    const midIndented = buffer.toString();
    expect(midIndented).toBe(
      "hostname <REDACTED_HOST>   : diagnostic text\nhost name <REDACTED_HOST>\t: diagnostic\n  host\tname  <REDACTED_HOST> \t",
    );
    expect(midIndented).not.toContain("alternate-box");

    buffer.append(" : diagnostic text\n");

    buffer.append("The hostname lookup");
    buffer.append("   ");
    buffer.append(": timed out\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "hostname <REDACTED_HOST>   : diagnostic text\n",
        "host name <REDACTED_HOST>\t: diagnostic\n",
        "  host\tname  <REDACTED_HOST> \t : diagnostic text\n",
        "The hostname lookup   : timed out\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
  });

  it("retains partial host labels with variable/repeated spaces or tabs across chunks without exposing snapshots before completion", () => {
    const buffer = new BoundedStderrBuffer(512, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("host\tna");
    expect(buffer.toString()).toBe("");
    buffer.append("me alternate-box\n");
    expect(buffer.toString()).toBe("host\tname <REDACTED_HOST>\n");

    buffer.append("host  na");
    expect(buffer.toString()).toBe("host\tname <REDACTED_HOST>\n");
    buffer.append("me  alternate-box: diagnostic\n");
    expect(buffer.toString()).toBe(
      "host\tname <REDACTED_HOST>\nhost  name  <REDACTED_HOST>: diagnostic\n",
    );

    buffer.append("err resolve\t host   na");
    const midResolveRead = buffer.toString();
    expect(midResolveRead).toBe(
      "host\tname <REDACTED_HOST>\nhost  name  <REDACTED_HOST>: diagnostic\nerr ",
    );
    expect(midResolveRead).not.toContain("resolve");

    buffer.append("me\talt");
    const midResolveValueRead = buffer.toString();
    expect(midResolveValueRead).toBe(`${midResolveRead}resolve\t host   name\t<REDACTED_HOST>`);
    expect(midResolveValueRead).not.toContain("alt");

    buffer.append("ernate.example\n");
    const beforeColonLabelRead = buffer.toString();
    expect(beforeColonLabelRead).toBe(
      [
        "host\tname <REDACTED_HOST>\n",
        "host  name  <REDACTED_HOST>: diagnostic\n",
        "err resolve\t host   name\t<REDACTED_HOST>\n",
      ].join(""),
    );

    buffer.append("host  name");
    expect(buffer.toString()).toBe(beforeColonLabelRead);

    buffer.append("  : alternate-box\n");
    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "host\tname <REDACTED_HOST>\n",
        "host  name  <REDACTED_HOST>: diagnostic\n",
        "err resolve\t host   name\t<REDACTED_HOST>\n",
        "host  name  : <REDACTED_HOST>\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
    expect(finalRead).not.toContain("alternate.example");
  });

  it("keeps pending state bounded for oversized whitespace inside partial host labels while still redacting trailing valid labels", () => {
    const buffer = new BoundedStderrBuffer(96, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("resolve" + "\t".repeat(1024) + "host\tna");
    const midRead = buffer.toString();
    expect(Buffer.byteLength(midRead, "utf8")).toBeLessThanOrEqual(96);
    expect(midRead).not.toContain("host\tna");

    buffer.append("me alternate.example\n");
    const finalRead = buffer.toString();
    expect(Buffer.byteLength(finalRead, "utf8")).toBeLessThanOrEqual(96);
    expect(finalRead).toContain("host\tname <REDACTED_HOST>\n");
    expect(finalRead).not.toContain("alternate.example");
  });

  it("preserves resolver-label state across chunks with oversized horizontal whitespace without retaining whitespace or leaking prefixes", () => {
    const buffer = new BoundedStderrBuffer(96, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("Failed to resolve            ");
    const midAfterResolve = buffer.toString();
    expect(midAfterResolve).toBe("Failed to ");
    expect(midAfterResolve).not.toContain("resolve");

    buffer.append(" ".repeat(1024));
    buffer.append("\t".repeat(1024));
    const midAfterHugeWs = buffer.toString();
    expect(Buffer.byteLength(midAfterHugeWs, "utf8")).toBeLessThanOrEqual(96);

    buffer.append("hostna");
    const midPartialLabel = buffer.toString();
    expect(Buffer.byteLength(midPartialLabel, "utf8")).toBeLessThanOrEqual(96);
    expect(midPartialLabel).not.toContain("hostna");

    buffer.append("me pri");
    const midPartialValue = buffer.toString();
    expect(Buffer.byteLength(midPartialValue, "utf8")).toBeLessThanOrEqual(96);
    expect(midPartialValue).toContain("hostname <REDACTED_HOST>");
    expect(midPartialValue).not.toContain("pri");

    buffer.append("vate-box\n");
    const finalRead = buffer.toString();
    expect(Buffer.byteLength(finalRead, "utf8")).toBeLessThanOrEqual(96);
    expect(finalRead).toContain("hostname <REDACTED_HOST>\n");
    expect(finalRead).not.toContain("private-box");
  });

  it("preserves multi-stage split resolver, hostname, and bare Host: grammar across oversized whitespace chunks with bounded memory and safe mid-reads", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    // 1. resolve + huge ws + host + huge ws + name + huge ws + split value
    const multiStageBuf = new BoundedStderrBuffer(96, context);
    multiStageBuf.append("Failed to resolve" + " ".repeat(512));
    multiStageBuf.append("host" + "\t".repeat(512));
    multiStageBuf.append("name" + " ".repeat(512));
    multiStageBuf.append("pri");
    const midMultiStage = multiStageBuf.toString();
    expect(Buffer.byteLength(midMultiStage, "utf8")).toBeLessThanOrEqual(96);
    expect(midMultiStage).toContain("<REDACTED_HOST>");
    expect(midMultiStage).not.toContain("pri");
    multiStageBuf.append("vate-box\n");
    const finalMultiStage = multiStageBuf.toString();
    expect(Buffer.byteLength(finalMultiStage, "utf8")).toBeLessThanOrEqual(96);
    expect(finalMultiStage).toContain("<REDACTED_HOST>\n");
    expect(finalMultiStage).not.toContain("private-box");

    // 2. Oversized label whitespace + oversized value
    const oversizedBothBuf = new BoundedStderrBuffer(96, context);
    oversizedBothBuf.append("Failed to resolve" + " ".repeat(512));
    oversizedBothBuf.append("hostname " + "\t".repeat(512));
    oversizedBothBuf.append("a".repeat(1024));
    oversizedBothBuf.append("b".repeat(1024) + " end\n");
    const finalOversizedBoth = oversizedBothBuf.toString();
    expect(Buffer.byteLength(finalOversizedBoth, "utf8")).toBeLessThanOrEqual(96);
    expect(finalOversizedBoth).toContain("<REDACTED_HOST> end\n");
    expect(finalOversizedBoth).not.toContain("aaaa");
    expect(finalOversizedBoth).not.toContain("bbbb");

    // 3. Bare Host: after field prefix with oversized whitespace + allowlisted value at EOL vs inline prose
    const bareHostBuf = new BoundedStderrBuffer(96, context);
    bareHostBuf.append("proxy: Host" + " ".repeat(512));
    bareHostBuf.append(":" + "\t".repeat(512));
    bareHostBuf.append("sta");
    const midBareHost = bareHostBuf.toString();
    expect(Buffer.byteLength(midBareHost, "utf8")).toBeLessThanOrEqual(96);
    expect(midBareHost).toContain("<REDACTED_HOST>");
    expect(midBareHost).not.toContain("sta");
    bareHostBuf.append("tus\n");
    expect(bareHostBuf.toString()).toContain("<REDACTED_HOST>\n");
    expect(bareHostBuf.toString()).not.toContain("status");

    const proseBareHostBuf = new BoundedStderrBuffer(96, context);
    proseBareHostBuf.append("err: host" + " ".repeat(512));
    proseBareHostBuf.append(":" + "\t".repeat(512));
    proseBareHostBuf.append("connection ");
    proseBareHostBuf.append("refused\n");
    expect(proseBareHostBuf.toString()).toContain("connection refused\n");

    // 4. Non-matching continuation after resolve + huge ws must not over-redact
    const nonMatchingBuf = new BoundedStderrBuffer(96, context);
    nonMatchingBuf.append("Failed to resolve" + " ".repeat(512));
    nonMatchingBuf.append("private-box\n");
    expect(nonMatchingBuf.toString()).toContain("private-box\n");
  });

  it("holds only the trailing partial label suffix after >256 horizontal whitespace in resolve host + partial name chunks without leaking mid-reads", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const naBuf = new BoundedStderrBuffer(96, context);
    naBuf.append("Failed to resolve host" + " ".repeat(512) + "na");
    const midNa = naBuf.toString();
    expect(Buffer.byteLength(midNa, "utf8")).toBeLessThanOrEqual(96);
    expect(midNa).not.toContain("na");

    naBuf.append("me private-box\n");
    const finalNa = naBuf.toString();
    expect(Buffer.byteLength(finalNa, "utf8")).toBeLessThanOrEqual(96);
    expect(finalNa).toContain("name <REDACTED_HOST>\n");
    expect(finalNa).not.toContain("private-box");

    const nBuf = new BoundedStderrBuffer(96, context);
    nBuf.append("Failed to resolve host" + "\t".repeat(512) + "n");
    const midN = nBuf.toString();
    expect(Buffer.byteLength(midN, "utf8")).toBeLessThanOrEqual(96);
    expect(midN).not.toContain("n");

    nBuf.append("ame pri");
    const midNValue = nBuf.toString();
    expect(Buffer.byteLength(midNValue, "utf8")).toBeLessThanOrEqual(96);
    expect(midNValue).toContain("name <REDACTED_HOST>");
    expect(midNValue).not.toContain("pri");

    nBuf.append("vate-box\n");
    const finalN = nBuf.toString();
    expect(Buffer.byteLength(finalN, "utf8")).toBeLessThanOrEqual(96);
    expect(finalN).toContain("name <REDACTED_HOST>\n");
    expect(finalN).not.toContain("private-box");

    const prefixedHostBuf = new BoundedStderrBuffer(96, context);
    prefixedHostBuf.append("proxy: host" + " ".repeat(512) + "na");
    const midPrefixed = prefixedHostBuf.toString();
    expect(Buffer.byteLength(midPrefixed, "utf8")).toBeLessThanOrEqual(96);
    expect(midPrefixed).not.toContain("na");

    prefixedHostBuf.append("me private-box\n");
    const finalPrefixed = prefixedHostBuf.toString();
    expect(Buffer.byteLength(finalPrefixed, "utf8")).toBeLessThanOrEqual(96);
    expect(finalPrefixed).toContain("name <REDACTED_HOST>\n");
    expect(finalPrefixed).not.toContain("private-box");
  });

  it("handles oversized host fields split across chunks with bounded state and without leaking suffixes", () => {
    const buffer = new BoundedStderrBuffer(96, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("err Failed to resolve hostname " + "a".repeat(1024));
    buffer.append("b".repeat(2048) + ".alternate.example:5004");
    buffer.append(" end\n");

    const result = buffer.toString();
    expect(Buffer.byteLength(result, "utf8")).toBeLessThanOrEqual(96);
    expect(result).toBe("err Failed to resolve hostname <REDACTED_HOST> end\n");
    expect(result).not.toContain("alternate.example");
    expect(result).not.toContain("5004");
  });

  it("redacts bare Host labels with horizontal whitespace before colon split across chunks without mid-read leaks", () => {
    const buffer = new BoundedStderrBuffer(512, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("Host   ");
    expect(buffer.toString()).toBe("");
    buffer.append(": priv");
    const midHostSpaces = buffer.toString();
    expect(midHostSpaces).toBe("Host   : <REDACTED_HOST>");
    expect(midHostSpaces).not.toContain("priv");
    buffer.append("ate\r\n");
    expect(buffer.toString()).toBe("Host   : <REDACTED_HOST>\r\n");

    buffer.append("ho");
    expect(buffer.toString()).toBe("Host   : <REDACTED_HOST>\r\n");
    buffer.append("st\t");
    expect(buffer.toString()).toBe("Host   : <REDACTED_HOST>\r\n");
    buffer.append(": pri");
    const midLowerTab = buffer.toString();
    expect(midLowerTab).toBe("Host   : <REDACTED_HOST>\r\nhost\t: <REDACTED_HOST>");
    expect(midLowerTab).not.toContain("pri");
    buffer.append("vate-tab\n");
    expect(buffer.toString()).toBe("Host   : <REDACTED_HOST>\r\nhost\t: <REDACTED_HOST>\n");

    buffer.append("  HoSt \t");
    expect(buffer.toString()).toBe("Host   : <REDACTED_HOST>\r\nhost\t: <REDACTED_HOST>\n  ");
    buffer.append(" : mixed");
    const midMixed = buffer.toString();
    expect(midMixed).toBe("Host   : <REDACTED_HOST>\r\nhost\t: <REDACTED_HOST>\n  HoSt \t : <REDACTED_HOST>");
    expect(midMixed).not.toContain("mixed");
    buffer.append("-host\n");

    buffer.append("Error on host   ");
    buffer.append(": connection refused\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "Host   : <REDACTED_HOST>\r\n",
        "host\t: <REDACTED_HOST>\n",
        "  HoSt \t : <REDACTED_HOST>\n",
        "Error on host   : connection refused\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("private");
    expect(finalRead).not.toContain("mixed-host");
  });

  it("does not split a configured sensitive literal ending in -host at an internal host:port suffix", () => {
    const context = {
      streamUrl: "http://private-camera-host:5004/tuner0/v2.1",
      tunerHost: "private-camera-host",
    };

    const singleChunk = new BoundedStderrBuffer(256, context);
    singleChunk.append("connecting to private-camera-host:5004");
    const singleMid = singleChunk.toString();
    expect(singleMid).toBe("connecting to <REDACTED_TUNER_HOST>:5004");
    expect(singleMid).not.toContain("private-camera");
    singleChunk.append(" failed\n");
    expect(singleChunk.toString()).toBe("connecting to <REDACTED_TUNER_HOST>:5004 failed\n");

    const splitBuffer = new BoundedStderrBuffer(512, context);
    splitBuffer.append("connecting to private-camera-ho");
    const midPrefix = splitBuffer.toString();
    expect(midPrefix).toBe("connecting to ");
    expect(midPrefix).not.toContain("private-camera");

    splitBuffer.append("st:5004");
    const midCompleted = splitBuffer.toString();
    expect(midCompleted).toBe("connecting to <REDACTED_TUNER_HOST>:5004");
    expect(midCompleted).not.toContain("private-camera");

    splitBuffer.append(" refused\nretry private-camera-host");
    const midAtHostEnd = splitBuffer.toString();
    expect(midAtHostEnd).toBe("connecting to <REDACTED_TUNER_HOST>:5004 refused\nretry ");
    expect(midAtHostEnd).not.toContain("private-camera");

    splitBuffer.append(":5004\nprobe private-camera-host:");
    const midAtColon = splitBuffer.toString();
    expect(midAtColon).toBe(
      "connecting to <REDACTED_TUNER_HOST>:5004 refused\nretry <REDACTED_TUNER_HOST>:5004\nprobe <REDACTED_TUNER_HOST>:",
    );
    expect(midAtColon).not.toContain("private-camera");

    splitBuffer.append("5004\nHost   : private-camera-host:5004");
    const midNormalHostDiag = splitBuffer.toString();
    expect(midNormalHostDiag).not.toContain("private-camera");

    splitBuffer.append("\nopening http://private-camera-host:5004/tuner0/v2.1");
    const midUrl = splitBuffer.toString();
    expect(midUrl).toContain("opening <REDACTED_STREAM_URL>");
    expect(midUrl).not.toContain("private-camera");

    splitBuffer.append(" ok\n");
    const finalRead = splitBuffer.toString();
    expect(finalRead).toBe(
      [
        "connecting to <REDACTED_TUNER_HOST>:5004 refused\n",
        "retry <REDACTED_TUNER_HOST>:5004\n",
        "probe <REDACTED_TUNER_HOST>:5004\n",
        "Host   : <REDACTED_HOST>\n",
        "opening <REDACTED_STREAM_URL> ok\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("private-camera");
  });

  it("redacts split inline single-label hostname fields after field-style prefixes without leaking snapshots or over-redacting prose", () => {
    const buffer = new BoundedStderrBuffer(1024, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    // Split right after field-style prefix ':'
    buffer.append("proxy: ");
    expect(buffer.toString()).toBe("proxy: ");
    buffer.append("hostname alternate-box\n");
    expect(buffer.toString()).toBe("proxy: hostname <REDACTED_HOST>\n");

    // Split right after '=' and inside label/value
    buffer.append("peer=");
    expect(buffer.toString()).toBe("proxy: hostname <REDACTED_HOST>\npeer=");
    buffer.append("host na");
    expect(buffer.toString()).toBe("proxy: hostname <REDACTED_HOST>\npeer=");
    buffer.append("me alt");
    const midPeerRead = buffer.toString();
    expect(midPeerRead).toBe("proxy: hostname <REDACTED_HOST>\npeer=host name <REDACTED_HOST>");
    expect(midPeerRead).not.toContain("alt");
    buffer.append("ernate-box\n");
    expect(buffer.toString()).toBe(
      "proxy: hostname <REDACTED_HOST>\npeer=host name <REDACTED_HOST>\n",
    );

    // Split with trailing horizontal whitespace before colon after prefix
    buffer.append("ffmpeg: hostname alternate-box");
    const midFfmpegValue = buffer.toString();
    expect(midFfmpegValue).toBe(
      "proxy: hostname <REDACTED_HOST>\npeer=host name <REDACTED_HOST>\nffmpeg: hostname <REDACTED_HOST>",
    );
    expect(midFfmpegValue).not.toContain("alternate-box");
    buffer.append("   ");
    const midFfmpegSpaces = buffer.toString();
    expect(midFfmpegSpaces).toBe(`${midFfmpegValue}   `);
    expect(midFfmpegSpaces).not.toContain("alternate-box");
    buffer.append(": connection refused\n");

    // Split with bracketed log prefix and trailing whitespace before newline
    buffer.append("[http @ 0x1234] host name alt");
    expect(buffer.toString()).not.toContain("alt");
    buffer.append("ernate-box  \t");
    expect(buffer.toString()).not.toContain("alternate-box");
    buffer.append("\n");

    // Split prose after field prefix must NOT be over-redacted
    buffer.append("proxy: hostname resolution");
    buffer.append("   ");
    buffer.append("failed\n");

    // Split ordinary prose must NOT be over-redacted
    buffer.append("server host");
    buffer.append("name status\n");
    buffer.append("The host");
    buffer.append("name is invalid\n");
    buffer.append("err: ho");
    buffer.append("st: connection refused\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "proxy: hostname <REDACTED_HOST>\n",
        "peer=host name <REDACTED_HOST>\n",
        "ffmpeg: hostname <REDACTED_HOST>   : connection refused\n",
        "[http @ 0x1234] host name <REDACTED_HOST>  \t\n",
        "proxy: hostname <REDACTED_HOST>   failed\n",
        "server hostname status\n",
        "The hostname is invalid\n",
        "err: host: connection refused\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
  });

  it("redacts split inline bare Host: fields after explicit field prefixes while preserving prose", () => {
    const buffer = new BoundedStderrBuffer(512, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("[http] Ho");
    expect(buffer.toString()).toBe("[http] ");
    buffer.append("st: alternate-box\n");

    buffer.append("proxy: ");
    buffer.append("Host: private-box\n");

    buffer.append("err: ho");
    buffer.append("st: connection refused\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "[http] Host: <REDACTED_HOST>\n",
        "proxy: Host: <REDACTED_HOST>\n",
        "err: host: connection refused\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
    expect(finalRead).not.toContain("private-box");
  });

  it("redacts split bare Host: allowlisted-looking values after field prefixes at line end or before colon while preserving split inline prose", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const buffer = new BoundedStderrBuffer(1024, context);

    buffer.append("proxy: Host: sta");
    const midStatus = buffer.toString();
    expect(midStatus).toBe("proxy: Host: <REDACTED_HOST>");
    expect(midStatus).not.toContain("sta");
    buffer.append("tus\n");
    expect(buffer.toString()).toBe("proxy: Host: <REDACTED_HOST>\n");

    buffer.append("[http] Host: stat");
    expect(buffer.toString()).toBe("proxy: Host: <REDACTED_HOST>\n[http] Host: <REDACTED_HOST>");
    buffer.append("us: connection refused\n");

    buffer.append("proxy: Host: timeout");
    buffer.append("   ");
    const midSpaces = buffer.toString();
    expect(midSpaces).toBe(
      "proxy: Host: <REDACTED_HOST>\n[http] Host: <REDACTED_HOST>: connection refused\nproxy: Host: <REDACTED_HOST>   ",
    );
    expect(midSpaces).not.toContain("timeout");
    buffer.append(": diagnostic\n");

    // Split before space in inline prose
    buffer.append("err: host: connection");
    expect(buffer.toString()).not.toContain("connection\n");
    buffer.append(" refused\n");

    // Split after space in inline prose
    buffer.append("err: host: lookup ");
    buffer.append("failed\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "proxy: Host: <REDACTED_HOST>\n",
        "[http] Host: <REDACTED_HOST>: connection refused\n",
        "proxy: Host: <REDACTED_HOST>   : diagnostic\n",
        "err: host: connection refused\n",
        "err: host: lookup failed\n",
      ].join(""),
    );

    const eofBuf = new BoundedStderrBuffer(256, context);
    eofBuf.append("peer=Host: status");
    expect(eofBuf.toString()).toBe("peer=Host: <REDACTED_HOST>");
    expect(eofBuf.toString()).not.toContain("status");
  });

  it("redacts bracketed bare Host: fields followed by trailing text across direct, split, and committed-continuation chunks while preserving prose", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const buffer = new BoundedStderrBuffer(512, context);
    buffer.append("[Host: sta");
    expect(buffer.toString()).toBe("[Host: <REDACTED_HOST>");
    expect(buffer.toString()).not.toContain("sta");
    buffer.append("tus] failed\n");

    buffer.append("[Host: status]");
    expect(buffer.toString()).toBe("[Host: <REDACTED_HOST>] failed\n[Host: <REDACTED_HOST>]");
    buffer.append(" failed\n");

    buffer.append("[Host: alternate-");
    expect(buffer.toString()).not.toContain("alternate-");
    buffer.append("box] failed\n");

    buffer.append("err: host: connection ");
    buffer.append("refused\n");

    expect(buffer.toString()).toBe(
      [
        "[Host: <REDACTED_HOST>] failed\n",
        "[Host: <REDACTED_HOST>] failed\n",
        "[Host: <REDACTED_HOST>] failed\n",
        "err: host: connection refused\n",
      ].join(""),
    );

    const continuationBuf = new BoundedStderrBuffer(96, context);
    continuationBuf.append("[Host" + " ".repeat(512));
    continuationBuf.append(":" + "\t".repeat(512));
    continuationBuf.append("sta");
    expect(continuationBuf.toString()).toContain("<REDACTED_HOST>");
    expect(continuationBuf.toString()).not.toContain("sta");
    continuationBuf.append("tus] failed\n");
    expect(continuationBuf.toString()).toContain("<REDACTED_HOST>] failed\n");
    expect(continuationBuf.toString()).not.toContain("status");
  });

  it("redacts bracketed bare Host: fields with trailing whitespace before closing bracket across direct, split, and committed-continuation chunks while preserving prose", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const buffer = new BoundedStderrBuffer(1024, context);

    // Direct single chunk
    buffer.append("[Host: status ] failed\n");

    // Split after '[' and across label, value, and trailing whitespace before ']'
    buffer.append("[");
    expect(buffer.toString()).toBe("[Host: <REDACTED_HOST> ] failed\n[");
    buffer.append("Ho");
    expect(buffer.toString()).toBe("[Host: <REDACTED_HOST> ] failed\n[");
    buffer.append("st: sta");
    const midValue = buffer.toString();
    expect(midValue).toBe("[Host: <REDACTED_HOST> ] failed\n[Host: <REDACTED_HOST>");
    expect(midValue).not.toContain("sta");
    buffer.append("tus ");
    const midSpace = buffer.toString();
    expect(midSpace).toBe("[Host: <REDACTED_HOST> ] failed\n[Host: <REDACTED_HOST> ");
    expect(midSpace).not.toContain("status");
    buffer.append("] failed\n");

    // Split with tab before ']' on non-allowlisted host
    buffer.append("[Host: alternate-");
    expect(buffer.toString()).not.toContain("alternate-");
    buffer.append("box\t");
    expect(buffer.toString()).not.toContain("alternate-box");
    buffer.append("] failed\n");

    // Prefixed bracketed Host with whitespace before ']'
    buffer.append("[http] Host: status ");
    const midPrefixed = buffer.toString();
    expect(midPrefixed).toContain("[http] Host: <REDACTED_HOST> ");
    expect(midPrefixed).not.toContain("status");
    buffer.append("] failed\n");

    // Preserve inline prose
    buffer.append("err: host: connection ");
    buffer.append("refused\n");

    expect(buffer.toString()).toBe(
      [
        "[Host: <REDACTED_HOST> ] failed\n",
        "[Host: <REDACTED_HOST> ] failed\n",
        "[Host: <REDACTED_HOST>\t] failed\n",
        "[http] Host: <REDACTED_HOST> ] failed\n",
        "err: host: connection refused\n",
      ].join(""),
    );
    expect(buffer.toString()).not.toContain("alternate-box");

    // Committed continuation path with oversized whitespace in label and whitespace before ']'
    const continuationBuf = new BoundedStderrBuffer(96, context);
    continuationBuf.append("[Host" + " ".repeat(512));
    continuationBuf.append(":" + "\t".repeat(512));
    continuationBuf.append("sta");
    expect(continuationBuf.toString()).toContain("<REDACTED_HOST>");
    expect(continuationBuf.toString()).not.toContain("sta");
    continuationBuf.append("tus ");
    expect(continuationBuf.toString()).toContain("<REDACTED_HOST> ");
    expect(continuationBuf.toString()).not.toContain("status");
    continuationBuf.append("] failed\n");
    expect(continuationBuf.toString()).toContain("<REDACTED_HOST> ] failed\n");
    expect(continuationBuf.toString()).not.toContain("status");
  });

  it("redacts split inline hostname fields followed by trailing text after explicit field prefixes while preserving prose", () => {
    const buffer = new BoundedStderrBuffer(512, {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    });

    buffer.append("proxy: hostna");
    buffer.append("me private-");
    buffer.append("box failed\n");

    buffer.append("[http] host na");
    buffer.append("me alternate-box timed out\n");

    buffer.append("hostname resolution ");
    buffer.append("failed\n");

    buffer.append("server host");
    buffer.append("name status\n");

    buffer.append("proxy: hostname resolution ");
    buffer.append("failed\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "proxy: hostname <REDACTED_HOST> failed\n",
        "[http] host name <REDACTED_HOST> timed out\n",
        "hostname <REDACTED_HOST> failed\n",
        "server hostname status\n",
        "proxy: hostname <REDACTED_HOST> failed\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("private-box");
    expect(finalRead).not.toContain("alternate-box");
  });

  it("redacts split and final-no-newline line-start single-label hostname fields with trailing prose without leaking pending snapshots while preserving prose", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const buffer = new BoundedStderrBuffer(512, context);
    buffer.append("hostna");
    expect(buffer.toString()).toBe("");

    buffer.append("me alt");
    const midValueRead = buffer.toString();
    expect(midValueRead).toBe("hostname <REDACTED_HOST>");
    expect(midValueRead).not.toContain("alt");

    buffer.append("ernate-box ");
    const midSpaceRead = buffer.toString();
    expect(midSpaceRead).toBe("hostname <REDACTED_HOST> ");
    expect(midSpaceRead).not.toContain("alternate-box");

    buffer.append("failed\n");
    expect(buffer.toString()).toBe("hostname <REDACTED_HOST> failed\n");

    buffer.append("host na");
    buffer.append("me private-");
    const midHostNameRead = buffer.toString();
    expect(midHostNameRead).toBe("hostname <REDACTED_HOST> failed\nhost name <REDACTED_HOST>");
    expect(midHostNameRead).not.toContain("private-");

    buffer.append("box timed out\n");
    buffer.append("hostname resolution ");
    buffer.append("failed\n");
    buffer.append("hostname status ");
    buffer.append("unavailable\n");

    const finalRead = buffer.toString();
    expect(finalRead).toBe(
      [
        "hostname <REDACTED_HOST> failed\n",
        "host name <REDACTED_HOST> timed out\n",
        "hostname <REDACTED_HOST> failed\n",
        "hostname <REDACTED_HOST> unavailable\n",
      ].join(""),
    );
    expect(finalRead).not.toContain("alternate-box");
    expect(finalRead).not.toContain("private-box");
    expect(finalRead).not.toContain("resolution");
    expect(finalRead).not.toContain("status");

    const noNewlineBuf = new BoundedStderrBuffer(256, context);
    noNewlineBuf.append("hostname alternate-box failed");
    expect(noNewlineBuf.toString()).toBe("hostname <REDACTED_HOST> failed");
    expect(noNewlineBuf.toString()).not.toContain("alternate-box");

    const splitNoNewlineBuf = new BoundedStderrBuffer(256, context);
    splitNoNewlineBuf.append("host na");
    splitNoNewlineBuf.append("me private-");
    expect(splitNoNewlineBuf.toString()).toBe("host name <REDACTED_HOST>");
    expect(splitNoNewlineBuf.toString()).not.toContain("private-");
    splitNoNewlineBuf.append("box unreachable");
    expect(splitNoNewlineBuf.toString()).toBe("host name <REDACTED_HOST> unreachable");
    expect(splitNoNewlineBuf.toString()).not.toContain("private-box");

    const statusNoNewlineBuf = new BoundedStderrBuffer(256, context);
    statusNoNewlineBuf.append("hostname status ");
    statusNoNewlineBuf.append("failed");
    expect(statusNoNewlineBuf.toString()).toBe("hostname <REDACTED_HOST> failed");
    expect(statusNoNewlineBuf.toString()).not.toContain("status");

    const resolutionSplitNoNewlineBuf = new BoundedStderrBuffer(256, context);
    resolutionSplitNoNewlineBuf.append("hostna");
    expect(resolutionSplitNoNewlineBuf.toString()).toBe("");
    resolutionSplitNoNewlineBuf.append("me reso");
    expect(resolutionSplitNoNewlineBuf.toString()).toBe("hostname <REDACTED_HOST>");
    expect(resolutionSplitNoNewlineBuf.toString()).not.toContain("reso");
    resolutionSplitNoNewlineBuf.append("lution failed");
    expect(resolutionSplitNoNewlineBuf.toString()).toBe("hostname <REDACTED_HOST> failed");
    expect(resolutionSplitNoNewlineBuf.toString()).not.toContain("resolution");
  });

  it("exposes safely redacted held-back final host fields without newline in toString() while omitting unresolved partial configured literals", () => {
    const context = {
      streamUrl: "http://192.168.1.50:5004/tuner0/v2.1",
      tunerHost: "192.168.1.50",
    };

    const resolveBuf = new BoundedStderrBuffer(256, context);
    resolveBuf.append("Failed to resolve hostname private-box");
    expect(resolveBuf.toString()).toBe("Failed to resolve hostname <REDACTED_HOST>");
    expect(resolveBuf.toString()).not.toContain("private-box");

    const inlineHostBuf = new BoundedStderrBuffer(256, context);
    inlineHostBuf.append("proxy: Host: private-box");
    expect(inlineHostBuf.toString()).toBe("proxy: Host: <REDACTED_HOST>");
    expect(inlineHostBuf.toString()).not.toContain("private-box");

    const splitHostBuf = new BoundedStderrBuffer(256, context);
    splitHostBuf.append("[http] Ho");
    expect(splitHostBuf.toString()).toBe("[http] ");
    splitHostBuf.append("st: alternate-box");
    expect(splitHostBuf.toString()).toBe("[http] Host: <REDACTED_HOST>");
    expect(splitHostBuf.toString()).not.toContain("alternate-box");

    const trailingWsBuf = new BoundedStderrBuffer(256, context);
    trailingWsBuf.append("hostname alternate-box   ");
    expect(trailingWsBuf.toString()).toBe("hostname <REDACTED_HOST>   ");
    expect(trailingWsBuf.toString()).not.toContain("alternate-box");

    const partialLiteralBuf = new BoundedStderrBuffer(256, context);
    partialLiteralBuf.append("connect to 192.168.1.");
    expect(partialLiteralBuf.toString()).toBe("connect to ");
    expect(partialLiteralBuf.toString()).not.toContain("192.168.1");

    const unredactedInlineBuf = new BoundedStderrBuffer(256, context);
    unredactedInlineBuf.append("req Host: alt");
    expect(unredactedInlineBuf.toString()).toBe("req ");
    expect(unredactedInlineBuf.toString()).not.toContain("alt");
  });
});

describe("checkGenerationReady", () => {
  const genDir = "/tmp/subcarrier/hls/gen-test";

  it("returns false when master.m3u8 is missing", async () => {
    const fs = createMemoryFs({});
    expect(await checkGenerationReady(genDir, fs)).toBe(false);
  });

  it("returns false when a requested variant playlist or its first segment file is missing", async () => {
    const fsMissingDefaultSegment = createMemoryFs({
      [`${genDir}/master.m3u8`]: VALID_MASTER,
      [`${genDir}/720p/index.m3u8`]: VALID_VARIANT,
      // missing 720p/seg_00000.ts
    });
    expect(await checkGenerationReady(genDir, fsMissingDefaultSegment)).toBe(false);

    const fsMissing360Segment = createMemoryFs({
      [`${genDir}/master.m3u8`]: VALID_MASTER,
      [`${genDir}/720p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/720p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/540p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/540p/seg_00000.ts`]: "ts-bytes",
      [`${genDir}/360p/index.m3u8`]: VALID_VARIANT,
      // missing 360p/seg_00000.ts
    });

    expect(
      await checkGenerationReady(genDir, fsMissing360Segment, ["720p", "540p", "360p"]),
    ).toBe(false);
    expect(await checkGenerationReady(genDir, fsMissing360Segment, ["720p"])).toBe(true);
  });

  it("checks only the requested single variant and returns false for empty variants", async () => {
    const fsOnly540 = createMemoryFs({
      [`${genDir}/master.m3u8`]: VALID_MASTER,
      [`${genDir}/540p/index.m3u8`]: VALID_VARIANT,
      [`${genDir}/540p/seg_00000.ts`]: "ts-bytes",
    });

    expect(await checkGenerationReady(genDir, fsOnly540, ["540p"])).toBe(true);
    expect(await checkGenerationReady(genDir, fsOnly540, ["720p"])).toBe(false);
    expect(await checkGenerationReady(genDir, fsOnly540, [])).toBe(false);
  });

  it("returns true when master, requested variant playlists, and each first segment exist and are non-empty", async () => {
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
    expect(await checkGenerationReady(genDir, fsComplete, ["720p", "540p", "360p"])).toBe(true);
  });
});
