#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const MAX_LISTED_SEGMENTS = 12;
export const MAX_ON_DISK_SEGMENTS = 16;
export const MAX_EXTINF_DELTA_SEC = 0.001;
export const MAX_PTS_DELTA_SEC = 0.01;

export function parseArgs(argv) {
  const args = { dir: null, json: false, formatJson: null };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      args.json = true;
    } else if (arg === "--format-json") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Option --format-json requires a file path");
      }
      args.formatJson = next;
      i += 1;
    } else if (!args.dir) {
      args.dir = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (!args.formatJson && !args.dir) {
    throw new Error(
      "Usage: inspect-hls.mjs <generation-dir> [--json] | inspect-hls.mjs --format-json <report.json>",
    );
  }
  return args;
}

function parseAttributes(line) {
  const attrs = {};
  const body = line.includes(":") ? line.slice(line.indexOf(":") + 1) : "";
  const regex = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = regex.exec(body)) !== null) {
    const key = match[1];
    let val = match[2];
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1);
    }
    attrs[key] = val;
  }
  return attrs;
}

export function parseMasterPlaylist(content) {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const result = {
    validHeader: lines[0] === "#EXTM3U",
    version: null,
    independentSegments: false,
    variants: [],
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("#EXT-X-VERSION:")) {
      result.version = Number(line.split(":")[1]);
    } else if (line === "#EXT-X-INDEPENDENT-SEGMENTS") {
      result.independentSegments = true;
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttributes(line);
      const uri = lines[i + 1] && !lines[i + 1].startsWith("#") ? lines[i + 1] : null;
      if (uri) {
        result.variants.push({
          uri,
          bandwidth: attrs.BANDWIDTH ? Number(attrs.BANDWIDTH) : null,
          resolution: attrs.RESOLUTION ?? null,
          codecs: attrs.CODECS ?? null,
          frameRate: attrs["FRAME-RATE"] ? Number(attrs["FRAME-RATE"]) : null,
        });
        i += 1;
      }
    }
  }
  return result;
}

export function parseVariantPlaylist(content) {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const result = {
    validHeader: lines[0] === "#EXTM3U",
    version: null,
    targetDuration: null,
    mediaSequence: null,
    independentSegments: false,
    discontinuities: 0,
    segments: [],
  };

  let pendingDuration = null;
  for (const line of lines) {
    if (line.startsWith("#EXT-X-VERSION:")) {
      result.version = Number(line.split(":")[1]);
    } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      result.targetDuration = Number(line.split(":")[1]);
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      result.mediaSequence = Number(line.split(":")[1]);
    } else if (line === "#EXT-X-INDEPENDENT-SEGMENTS") {
      result.independentSegments = true;
    } else if (line === "#EXT-X-DISCONTINUITY") {
      result.discontinuities += 1;
    } else if (line.startsWith("#EXTINF:")) {
      const raw = line.slice("#EXTINF:".length).split(",")[0];
      pendingDuration = Number(raw);
    } else if (!line.startsWith("#")) {
      const seqMatch = line.match(/(\d+)\.ts$/);
      result.segments.push({
        uri: line,
        seqNum: seqMatch ? Number(seqMatch[1]) : null,
        duration: pendingDuration,
      });
      pendingDuration = null;
    }
  }
  return result;
}

export function probeSegment(segmentPath) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      segmentPath,
    ],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  const video = (parsed.streams || []).find((s) => s.codec_type === "video") || null;
  const audio = (parsed.streams || []).find((s) => s.codec_type === "audio") || null;
  return {
    file: path.basename(segmentPath),
    sizeBytes: fs.statSync(segmentPath).size,
    formatName: parsed.format?.format_name ?? null,
    durationSec: parsed.format?.duration ? Number(parsed.format.duration) : null,
    startTimeSec: parsed.format?.start_time ? Number(parsed.format.start_time) : null,
    bitRate: parsed.format?.bit_rate ? Number(parsed.format.bit_rate) : null,
    video: video
      ? {
          codec: video.codec_name,
          profile: video.profile,
          level: video.level,
          width: video.width,
          height: video.height,
          pixFmt: video.pix_fmt,
          rFrameRate: video.r_frame_rate,
          avgFrameRate: video.avg_frame_rate,
          startTimeSec: video.start_time ? Number(video.start_time) : null,
        }
      : null,
    audio: audio
      ? {
          codec: audio.codec_name,
          profile: audio.profile,
          sampleRate: audio.sample_rate ? Number(audio.sample_rate) : null,
          channels: audio.channels,
          channelLayout: audio.channel_layout,
          startTimeSec: audio.start_time ? Number(audio.start_time) : null,
        }
      : null,
  };
}

export function inspectHlsDirectory(dir, options = {}) {
  const probeSegmentFn = options.probeSegmentFn ?? probeSegment;
  const genDir = path.resolve(dir);
  const masterPath = path.join(genDir, "master.m3u8");
  const failures = [];

  if (!fs.existsSync(masterPath)) {
    throw new Error(`Master playlist not found: ${masterPath}`);
  }

  const masterContent = fs.readFileSync(masterPath, "utf8");
  const master = parseMasterPlaylist(masterContent);
  if (!master.validHeader) failures.push("master.m3u8 missing #EXTM3U header");
  if (master.variants.length !== 3) {
    failures.push(`Expected 3 variants in master.m3u8, found ${master.variants.length}`);
  }

  const expectedResolutions = new Map([
    ["720p", { width: 1280, height: 720 }],
    ["540p", { width: 960, height: 540 }],
    ["360p", { width: 640, height: 360 }],
  ]);

  const variantReports = [];
  for (const variant of master.variants) {
    const variantPath = path.join(genDir, variant.uri);
    const variantDir = path.dirname(variantPath);
    const variantName = path.basename(variantDir);

    if (!fs.existsSync(variantPath)) {
      failures.push(`Variant playlist missing: ${variant.uri}`);
      continue;
    }

    const content = fs.readFileSync(variantPath, "utf8");
    const parsed = parseVariantPlaylist(content);
    const onDiskSegments = fs
      .readdirSync(variantDir)
      .filter((f) => f.endsWith(".ts"))
      .sort();

    const durations = parsed.segments
      .map((s) => s.duration)
      .filter((d) => typeof d === "number" && Number.isFinite(d));
    const minDur = durations.length ? Math.min(...durations) : null;
    const maxDur = durations.length ? Math.max(...durations) : null;
    const avgDur = durations.length
      ? Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(4))
      : null;

    // Sequence continuity check
    const seqNums = parsed.segments.map((s) => s.seqNum).filter((n) => n !== null);
    let contiguous = true;
    for (let i = 1; i < seqNums.length; i += 1) {
      if (seqNums[i] !== seqNums[i - 1] + 1) {
        contiguous = false;
        break;
      }
    }

    // Pick a finalized segment (prefer second-to-last in playlist, fallback to last)
    const probeTarget =
      parsed.segments.length >= 2
        ? parsed.segments[parsed.segments.length - 2]
        : parsed.segments[0] ?? null;

    let probe = null;
    if (probeTarget) {
      const segPath = path.join(variantDir, probeTarget.uri);
      if (fs.existsSync(segPath)) {
        probe = probeSegmentFn(segPath);
      } else {
        failures.push(`Listed segment missing on disk: ${variantName}/${probeTarget.uri}`);
      }
    } else {
      failures.push(`No segments listed in ${variant.uri}`);
    }

    if (!parsed.validHeader) failures.push(`${variant.uri}: missing #EXTM3U`);
    if (!master.independentSegments && !parsed.independentSegments) {
      failures.push(`${variant.uri}: missing #EXT-X-INDEPENDENT-SEGMENTS on master and variant`);
    }
    if (!contiguous) failures.push(`${variant.uri}: non-contiguous segment sequence`);
    if (parsed.segments.length === 0) failures.push(`${variant.uri}: 0 segments listed`);
    if (parsed.segments.length > MAX_LISTED_SEGMENTS) {
      failures.push(
        `${variant.uri}: listed segments (${parsed.segments.length}) > list_size ${MAX_LISTED_SEGMENTS}`,
      );
    }
    if (onDiskSegments.length > MAX_ON_DISK_SEGMENTS) {
      failures.push(
        `${variant.uri}: on-disk segments (${onDiskSegments.length}) > max ${MAX_ON_DISK_SEGMENTS}`,
      );
    }

    if (probe) {
      const exp = expectedResolutions.get(variantName);
      if (!probe.video || probe.video.codec !== "h264") {
        failures.push(`${variantName}: expected h264 video, got ${probe.video?.codec}`);
      }
      if (exp && probe.video && (probe.video.width !== exp.width || probe.video.height !== exp.height)) {
        failures.push(
          `${variantName}: expected ${exp.width}x${exp.height}, got ${probe.video.width}x${probe.video.height}`,
        );
      }
      if (!probe.audio || probe.audio.codec !== "aac") {
        failures.push(`${variantName}: expected aac audio, got ${probe.audio?.codec}`);
      }
      if (probe.audio && probe.audio.sampleRate !== 48000) {
        failures.push(`${variantName}: expected 48000 Hz audio, got ${probe.audio.sampleRate}`);
      }
      if (probe.audio && probe.audio.channels !== 2) {
        failures.push(`${variantName}: expected stereo (2ch), got ${probe.audio.channels}`);
      }
    }

    variantReports.push({
      name: variantName,
      uri: variant.uri,
      variantDir,
      masterInfo: variant,
      targetDuration: parsed.targetDuration,
      mediaSequence: parsed.mediaSequence,
      independentSegments: parsed.independentSegments,
      discontinuities: parsed.discontinuities,
      listedSegmentCount: parsed.segments.length,
      onDiskSegmentCount: onDiskSegments.length,
      firstSegment: parsed.segments[0]?.uri ?? null,
      lastSegment: parsed.segments[parsed.segments.length - 1]?.uri ?? null,
      onDiskFirst: onDiskSegments[0] ?? null,
      onDiskLast: onDiskSegments[onDiskSegments.length - 1] ?? null,
      contiguous,
      durationSec: { min: minDur, max: maxDur, avg: avgDur },
      segments: parsed.segments,
      probe,
    });
  }

  // Cross-variant alignment check on shared segment sequence numbers
  const alignment = {
    mediaSequencesMatch: false,
    comparedSegments: 0,
    maxExtinfDeltaSec: null,
    probeStartTimeDeltaSec: null,
  };

  if (variantReports.length === 3) {
    const seqs = variantReports.map((v) => v.mediaSequence);
    alignment.mediaSequencesMatch =
      seqs[0] !== null && Number.isFinite(seqs[0]) && seqs.every((s) => s === seqs[0]);
    if (!alignment.mediaSequencesMatch) {
      failures.push(`Cross-variant MEDIA-SEQUENCE mismatch: [${seqs.join(", ")}]`);
    }

    const maps = variantReports.map((v) => {
      const m = new Map();
      for (const s of v.segments) {
        if (s.seqNum !== null) m.set(s.seqNum, s.duration);
      }
      return m;
    });

    let maxDelta = 0;
    let compared = 0;
    let invalidExtinf = false;
    for (const [seqNum, dur0] of maps[0].entries()) {
      if (maps[1].has(seqNum) && maps[2].has(seqNum)) {
        const durs = [dur0, maps[1].get(seqNum), maps[2].get(seqNum)];
        if (durs.some((d) => typeof d !== "number" || !Number.isFinite(d))) {
          invalidExtinf = true;
          continue;
        }
        const delta = Math.max(...durs) - Math.min(...durs);
        if (delta > maxDelta) maxDelta = delta;
        compared += 1;
      }
    }
    alignment.comparedSegments = compared;
    alignment.maxExtinfDeltaSec = compared > 0 ? Number(maxDelta.toFixed(6)) : null;

    if (invalidExtinf) {
      failures.push("Cross-variant alignment failed: missing or non-numeric #EXTINF on shared segment");
    }
    if (compared === 0) {
      failures.push("Cross-variant alignment failed: 0 shared aligned segments across variants");
    } else if (alignment.maxExtinfDeltaSec > MAX_EXTINF_DELTA_SEC) {
      failures.push(
        `Cross-variant EXTINF drift (${alignment.maxExtinfDeltaSec}s) exceeds tolerance (${MAX_EXTINF_DELTA_SEC}s)`,
      );
    }

    // Probe the exact same segment sequence across all 3 variants if common
    const commonSeqs = [...maps[0].keys()]
      .filter((k) => maps[1].has(k) && maps[2].has(k))
      .sort((a, b) => a - b);
    if (commonSeqs.length > 0) {
      const sharedSeq =
        commonSeqs.length >= 2 ? commonSeqs[commonSeqs.length - 2] : commonSeqs[0];
      const sharedStarts = [];
      for (const vr of variantReports) {
        const seg = vr.segments.find((s) => s.seqNum === sharedSeq);
        if (!seg) {
          failures.push(`Shared segment seq ${sharedSeq} missing from ${vr.name} playlist`);
          continue;
        }
        const segPath = path.join(vr.variantDir, seg.uri);
        if (!fs.existsSync(segPath)) {
          failures.push(`Shared segment missing on disk: ${vr.name}/${seg.uri}`);
          continue;
        }
        const p = probeSegmentFn(segPath);
        if (typeof p.startTimeSec === "number" && Number.isFinite(p.startTimeSec)) {
          sharedStarts.push(p.startTimeSec);
        } else {
          failures.push(`Shared segment missing start_time: ${vr.name}/${seg.uri}`);
        }
      }
      if (sharedStarts.length === 3) {
        alignment.probeStartTimeDeltaSec = Number(
          (Math.max(...sharedStarts) - Math.min(...sharedStarts)).toFixed(6),
        );
        if (alignment.probeStartTimeDeltaSec > MAX_PTS_DELTA_SEC) {
          failures.push(
            `Cross-variant start PTS drift (${alignment.probeStartTimeDeltaSec}s) exceeds tolerance (${MAX_PTS_DELTA_SEC}s)`,
          );
        }
      }
    }
  }

  return {
    generationDir: path.basename(genDir),
    passed: failures.length === 0,
    failures,
    master,
    alignment,
    variants: variantReports.map((variant) => {
      const summary = { ...variant };
      delete summary.segments;
      delete summary.variantDir;
      return summary;
    }),
  };
}

export function formatHumanReport(report) {
  const lines = [];
  lines.push(`=== HLS Inspection Report (${report.generationDir}) ===`);
  lines.push(`Status: ${report.passed ? "PASS" : "FAIL"}`);
  lines.push(
    `Master: version=${report.master.version}, independentSegments=${report.master.independentSegments}, variants=${report.master.variants.length}`,
  );
  lines.push(
    `Alignment: mediaSequencesMatch=${report.alignment.mediaSequencesMatch}, comparedSegments=${report.alignment.comparedSegments}, maxExtinfDeltaSec=${report.alignment.maxExtinfDeltaSec}, probeStartTimeDeltaSec=${report.alignment.probeStartTimeDeltaSec}`,
  );
  for (const v of report.variants) {
    lines.push(`\n[${v.name}] (${v.uri})`);
    lines.push(
      `  Playlist: seq=${v.mediaSequence}, targetDur=${v.targetDuration}s, listed=${v.listedSegmentCount}, onDisk=${v.onDiskSegmentCount}, range=${v.firstSegment}..${v.lastSegment}, contiguous=${v.contiguous}, discontinuities=${v.discontinuities}`,
    );
    lines.push(
      `  EXTINF: min=${v.durationSec.min}s, avg=${v.durationSec.avg}s, max=${v.durationSec.max}s`,
    );
    if (v.probe) {
      const pv = v.probe.video;
      const pa = v.probe.audio;
      lines.push(
        `  ffprobe (${v.probe.file}, ${v.probe.sizeBytes} B, dur=${v.probe.durationSec}s, start=${v.probe.startTimeSec}s):`,
      );
      if (pv) {
        lines.push(
          `    Video: ${pv.codec} (${pv.profile}, L${pv.level}) ${pv.width}x${pv.height} ${pv.pixFmt} r_fps=${pv.rFrameRate} avg_fps=${pv.avgFrameRate}`,
        );
      }
      if (pa) {
        lines.push(
          `    Audio: ${pa.codec} (${pa.profile}) ${pa.sampleRate}Hz ${pa.channels}ch (${pa.channelLayout})`,
        );
      }
    }
  }
  if (report.failures.length > 0) {
    lines.push("\nFailures:");
    for (const f of report.failures) lines.push(`  - ${f}`);
  }
  return lines.join("\n");
}

function main() {
  const { dir, json, formatJson } = parseArgs(process.argv);
  if (formatJson) {
    const raw = fs.readFileSync(formatJson, "utf8");
    const report = JSON.parse(raw);
    console.log(formatHumanReport(report));
    return;
  }

  const report = inspectHlsDirectory(dir);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }

  process.exit(report.passed ? 0 : 1);
}

const isCliEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isCliEntry) {
  main();
}
