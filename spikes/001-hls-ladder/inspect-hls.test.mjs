import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatHumanReport, inspectHlsDirectory } from "./inspect-hls.mjs";

const SPIKE_DIR = path.resolve("spikes/001-hls-ladder");
const RUN_SPIKE_SH = path.join(SPIKE_DIR, "run-spike.sh");
const INSPECT_MJS = path.join(SPIKE_DIR, "inspect-hls.mjs");

const tempDirs = [];

function createTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subcarrier-hls-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const RESOLUTIONS = {
  "720p": { width: 1280, height: 720 },
  "540p": { width: 960, height: 540 },
  "360p": { width: 640, height: 360 },
};

function createFixtureLadder(options = {}) {
  const {
    masterIndependent = false,
    variantIndependent = true,
    mediaSequences = { "720p": 10, "540p": 10, "360p": 10 },
    segmentSeqs = {
      "720p": [10, 11, 12, 13],
      "540p": [10, 11, 12, 13],
      "360p": [10, 11, 12, 13],
    },
    durations = {
      "720p": [2.002, 2.002, 2.002, 2.002],
      "540p": [2.002, 2.002, 2.002, 2.002],
      "360p": [2.002, 2.002, 2.002, 2.002],
    },
    extraOnDisk = { "720p": 0, "540p": 0, "360p": 0 },
    missingFiles = [],
  } = options;

  const genDir = createTempDir();
  const masterLines = ["#EXTM3U", "#EXT-X-VERSION:6"];
  if (masterIndependent) masterLines.push("#EXT-X-INDEPENDENT-SEGMENTS");
  masterLines.push(
    '#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
    "720p/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=1790800,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"',
    "540p/index.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=985600,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"',
    "360p/index.m3u8",
  );
  fs.writeFileSync(path.join(genDir, "master.m3u8"), `${masterLines.join("\n")}\n`);

  for (const name of ["720p", "540p", "360p"]) {
    const vDir = path.join(genDir, name);
    fs.mkdirSync(vDir, { recursive: true });
    const lines = [
      "#EXTM3U",
      "#EXT-X-VERSION:6",
      "#EXT-X-TARGETDURATION:2",
      `#EXT-X-MEDIA-SEQUENCE:${mediaSequences[name]}`,
    ];
    if (variantIndependent) lines.push("#EXT-X-INDEPENDENT-SEGMENTS");

    const seqs = segmentSeqs[name];
    const durs = durations[name];
    for (let i = 0; i < seqs.length; i += 1) {
      const segFile = `seg_${String(seqs[i]).padStart(5, "0")}.ts`;
      lines.push(`#EXTINF:${durs[i].toFixed(6)},`, segFile);
      if (!missingFiles.includes(`${name}/${segFile}`)) {
        fs.writeFileSync(path.join(vDir, segFile), Buffer.from("ts-fixture"));
      }
    }
    fs.writeFileSync(path.join(vDir, "index.m3u8"), `${lines.join("\n")}\n`);

    for (let e = 0; e < (extraOnDisk[name] ?? 0); e += 1) {
      const extraFile = `seg_${String(9000 + e).padStart(5, "0")}.ts`;
      fs.writeFileSync(path.join(vDir, extraFile), Buffer.from("ts-extra"));
    }
  }

  return genDir;
}

function makeStubProbe(startTimesByVariant = { "720p": 20.0, "540p": 20.0, "360p": 20.0 }) {
  return (segmentPath) => {
    const variantName = path.basename(path.dirname(segmentPath));
    const res = RESOLUTIONS[variantName];
    const startTimeSec = startTimesByVariant[variantName] ?? 20.0;
    return {
      file: path.basename(segmentPath),
      sizeBytes: 1024,
      formatName: "mpegts",
      durationSec: 2.002,
      startTimeSec,
      bitRate: 1500000,
      video: {
        codec: "h264",
        profile: "Main",
        level: 31,
        width: res.width,
        height: res.height,
        pixFmt: "yuv420p",
        rFrameRate: "30000/1001",
        avgFrameRate: "30000/1001",
        startTimeSec,
      },
      audio: {
        codec: "aac",
        profile: "LC",
        sampleRate: 48000,
        channels: 2,
        channelLayout: "stereo",
        startTimeSec,
      },
    };
  };
}

describe("inspect-hls.mjs", () => {
  it("passes on a valid aligned 3-variant ladder with variant independent_segments", () => {
    const dir = createFixtureLadder({ masterIndependent: false, variantIndependent: true });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
    expect(report.alignment.mediaSequencesMatch).toBe(true);
    expect(report.alignment.comparedSegments).toBe(4);
    expect(report.alignment.maxExtinfDeltaSec).toBe(0);
    expect(report.alignment.probeStartTimeDeltaSec).toBe(0);
  });

  it("accepts #EXT-X-INDEPENDENT-SEGMENTS on master playlist alone", () => {
    const dir = createFixtureLadder({ masterIndependent: true, variantIndependent: false });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(true);
    expect(report.failures).toEqual([]);
  });

  it("fails when #EXT-X-INDEPENDENT-SEGMENTS is missing from both master and variants", () => {
    const dir = createFixtureLadder({ masterIndependent: false, variantIndependent: false });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.failures.some((f) => f.includes("#EXT-X-INDEPENDENT-SEGMENTS"))).toBe(true);
  });

  it("fails on mismatched MEDIA-SEQUENCE across variants", () => {
    const dir = createFixtureLadder({
      mediaSequences: { "720p": 10, "540p": 10, "360p": 11 },
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.alignment.mediaSequencesMatch).toBe(false);
    expect(report.failures.some((f) => f.includes("MEDIA-SEQUENCE mismatch"))).toBe(true);
  });

  it("fails when there are zero shared aligned segments across variants", () => {
    const dir = createFixtureLadder({
      segmentSeqs: {
        "720p": [10, 11, 12],
        "540p": [20, 21, 22],
        "360p": [30, 31, 32],
      },
      durations: {
        "720p": [2.002, 2.002, 2.002],
        "540p": [2.002, 2.002, 2.002],
        "360p": [2.002, 2.002, 2.002],
      },
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.alignment.comparedSegments).toBe(0);
    expect(report.failures.some((f) => f.includes("0 shared aligned segments"))).toBe(true);
  });

  it("fails on EXTINF drift beyond tiny tolerance", () => {
    const dir = createFixtureLadder({
      durations: {
        "720p": [2.002, 2.002, 2.002, 2.002],
        "540p": [2.002, 2.002, 2.002, 2.002],
        "360p": [2.002, 2.05, 2.002, 2.002],
      },
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.alignment.maxExtinfDeltaSec).toBeCloseTo(0.048, 5);
    expect(report.failures.some((f) => f.includes("EXTINF drift"))).toBe(true);
  });

  it("fails on start PTS drift beyond 0.01s", () => {
    const dir = createFixtureLadder();
    const report = inspectHlsDirectory(dir, {
      probeSegmentFn: makeStubProbe({ "720p": 20.0, "540p": 20.0, "360p": 20.025 }),
    });
    expect(report.passed).toBe(false);
    expect(report.alignment.probeStartTimeDeltaSec).toBeCloseTo(0.025, 5);
    expect(report.failures.some((f) => f.includes("start PTS drift"))).toBe(true);
  });

  it("fails when on-disk segments exceed 16", () => {
    const dir = createFixtureLadder({
      extraOnDisk: { "720p": 13, "540p": 0, "360p": 0 }, // 4 listed + 13 extra = 17
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.failures.some((f) => f.includes("on-disk segments (17) > max 16"))).toBe(true);
  });

  it("checks file existence before shared-segment probe without crashing", () => {
    const dir = createFixtureLadder({
      missingFiles: ["360p/seg_00012.ts"],
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    expect(report.passed).toBe(false);
    expect(report.failures.some((f) => f.includes("Shared segment missing on disk: 360p/seg_00012.ts"))).toBe(true);
  });

  it("formats failed JSON reports cleanly via --format-json", () => {
    const dir = createFixtureLadder({
      mediaSequences: { "720p": 10, "540p": 11, "360p": 10 },
    });
    const report = inspectHlsDirectory(dir, { probeSegmentFn: makeStubProbe() });
    const jsonPath = path.join(dir, "inspect.json");
    fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2));

    const cliOut = execFileSync("node", [INSPECT_MJS, "--format-json", jsonPath], {
      encoding: "utf8",
    });
    expect(cliOut).toContain("Status: FAIL");
    expect(cliOut).toContain("Failures:");
    expect(cliOut).toContain("MEDIA-SEQUENCE mismatch");
    expect(cliOut.trim()).toBe(formatHumanReport(report).trim());
  });
});

describe("run-spike.sh CLI validation and URL parsing", () => {
  function runScript(args) {
    try {
      const stdout = execFileSync("bash", [RUN_SPIKE_SH, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (err) {
      return {
        exitCode: err.status ?? 1,
        stdout: err.stdout?.toString("utf8") ?? "",
        stderr: err.stderr?.toString("utf8") ?? "",
      };
    }
  }

  it("supports scheme-less host and maps default/port 80 to stream port 5004", () => {
    for (const url of [
      "192.0.2.10",
      "192.0.2.10:80",
      "http://192.0.2.10",
      "http://192.0.2.10/",
      "http://192.0.2.10:80",
      "http://192.0.2.10:5004",
    ]) {
      const res = runScript(["--tuner-url", url, "--dry-run"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("status_url=http://<TUNER_HOST>/status.json");
      expect(res.stdout).toContain("stream_url=http://<TUNER_HOST>:5004/tuner0/v2.1?transcode=mobile");
      expect(res.stdout).not.toContain("192.0.2.10");
    }
  });

  it("normalizes relative --out-dir to an absolute path", () => {
    const res = runScript(["--tuner-url", "192.0.2.10", "--out-dir", "./tmp-spike-out", "--dry-run"]);
    expect(res.exitCode).toBe(0);
    const expected = path.resolve("./tmp-spike-out");
    expect(res.stdout).toContain(`out_dir=${expected}`);
  });

  it("rejects missing option values cleanly", () => {
    for (const flag of ["--tuner-url", "--channel", "--out-dir", "--transcode", "--duration"]) {
      const res = runScript([flag]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain(`Option ${flag} requires a value`);
    }
  });

  it("rejects URLs with paths, query strings, fragments, or unsupported schemes", () => {
    for (const badUrl of [
      "http://192.0.2.10/tuner0",
      "http://192.0.2.10?foo=1",
      "http://192.0.2.10#frag",
      "ftp://192.0.2.10",
      "http://user:pass@192.0.2.10",
    ]) {
      const res = runScript(["--tuner-url", badUrl, "--dry-run"]);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("ERROR: --tuner-url");
    }
  });

  it("validates channel, transcode profile allowlist, and forbids /auto/ tuner", () => {
    expect(runScript(["--tuner-url", "192.0.2.10", "--channel", "2.1&x=1", "--dry-run"]).exitCode).toBe(2);
    expect(runScript(["--tuner-url", "192.0.2.10", "--transcode", "ultra", "--dry-run"]).exitCode).toBe(2);
    expect(runScript(["--tuner-url", "192.0.2.10", "--tuner", "auto", "--dry-run"]).exitCode).toBe(2);
  });
});
