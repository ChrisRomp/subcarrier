# Spike 001: HDHomeRun EXTEND to FFmpeg HLS Ladder

## Objective & Scope

Validate whether the pinned `subcarrier:local` container runtime (Debian 12 bookworm, FFmpeg 5.1.9, non-root `USER node`) can ingest one explicit HDHomeRun EXTEND (`HDTC-2US`) `mobile` stream (`H.264 1280x720 ~29.97 fps + AC-3 5.1`) and emit a switch-safe, GOP-aligned 3-variant HLS ladder (`720p`, `540p`, `360p`, stereo AAC-LC 48 kHz) into a generation-specific directory with bounded rolling segment deletion.

## Environment & Runtime

| Property | Observed Value |
|---|---|
| Docker image | `subcarrier:local` (`node:22-bookworm-slim` runtime stage, `USER node`) |
| Container OS / Arch | `Debian GNU/Linux 12 (bookworm)`, `aarch64` (`arm64`) |
| Docker VM resources | 6 vCPUs, 7.74 GiB RAM (`Ubuntu 24.04.3 LTS` VM on local macOS host) |
| FFmpeg / FFprobe | `5.1.9-0+deb12u1` (`libx264`, native `aac`) |
| Upstream source | HDHomeRun EXTEND `HDTC-2US` (`FirmwareVersion: 20261107`, 2 tuners, 89 channels; `DeviceAuth` and private IP redacted) |
| Target input | Explicit `tuner0`, channel `2.1` (`KTVU-HD`), `?transcode=mobile` (never `/auto/`) |
| Pre-run tuner check | `tuner0`: `idle`, `tuner1`: `idle` (via `GET http://<TUNER_IP>/status.json`) |

## Exact Commands (Sanitized)

### 1. Bounded Spike Run

```sh
TUNER_BASE_URL="http://<TUNER_IP>" CHANNEL="2.1" \
  ./spikes/001-hls-ladder/run-spike.sh \
  --tuner tuner0 \
  --transcode mobile \
  --duration 50
```

### 2. Containerized FFmpeg Invocation (executed by `run-spike.sh`)

```sh
docker run --rm --init \
  --name subcarrier-spike-<GEN_ID> \
  --group-add "$(id -g)" \
  -v "<HOST_OUT_DIR>/<GEN_ID>:/hls/<GEN_ID>" \
  --entrypoint ffmpeg \
  subcarrier:local \
  -hide_banner -loglevel warning -stats_period 5 \
  -fflags +genpts+discardcorrupt \
  -i "http://<TUNER_IP>:5004/tuner0/v2.1?transcode=mobile" \
  -filter_complex "[0:v]fps=30000/1001,split=3[v720in][v540in][v360in];[v720in]scale=1280:720:flags=bicubic[v720];[v540in]scale=960:540:flags=bicubic[v540];[v360in]scale=640:360:flags=bicubic[v360]" \
  -map "[v720]" -map 0:a:0 \
  -map "[v540]" -map 0:a:0 \
  -map "[v360]" -map 0:a:0 \
  -c:v libx264 -preset veryfast -profile:v main -pix_fmt yuv420p \
  -g 60 -keyint_min 60 -sc_threshold 0 \
  -x264-params "keyint=60:min-keyint=60:scenecut=0:open-gop=0" \
  -b:v:0 2800k -maxrate:v:0 3000k -bufsize:v:0 5600k \
  -b:v:1 1500k -maxrate:v:1 1650k -bufsize:v:1 3000k \
  -b:v:2 800k  -maxrate:v:2 880k  -bufsize:v:2 1600k \
  -c:a aac -profile:a aac_low -ar 48000 -ac 2 \
  -b:a:0 128k -b:a:1 128k -b:a:2 96k \
  -f hls \
  -hls_time 2 \
  -hls_list_size 12 \
  -hls_delete_threshold 4 \
  -hls_flags delete_segments+independent_segments+temp_file \
  -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0,name:720p v:1,a:1,name:540p v:2,a:2,name:360p" \
  -hls_segment_filename "/hls/<GEN_ID>/%v/seg_%05d.ts" \
  "/hls/<GEN_ID>/%v/index.m3u8"
```

### 3. Containerized Inspection (`node` + `ffprobe` inside `subcarrier:local`)

```sh
docker run --rm \
  --group-add "$(id -g)" \
  -v "<HOST_OUT_DIR>/<GEN_ID>:/hls/<GEN_ID>:ro" \
  -v "$(pwd)/spikes/001-hls-ladder/inspect-hls.mjs:/tmp/inspect-hls.mjs:ro" \
  --entrypoint node \
  subcarrier:local \
  /tmp/inspect-hls.mjs "/hls/<GEN_ID>" --json > "<HOST_OUT_DIR>/<GEN_ID>/inspect.json"

node ./spikes/001-hls-ladder/inspect-hls.mjs --format-json "<HOST_OUT_DIR>/<GEN_ID>/inspect.json"
```

## Run Summary & Timings

- **Generation ID:** `gen-20261215T004545Z-36077`
- **Requested / Actual Duration:** `50s` / `51.438s` (`51438 ms`)
- **Startup to first valid `master.m3u8`:** `6912 ms` (`~6.9s`)
- **Startup to first segment in all 3 variant playlists:** `6912 ms` (`~6.9s`)
- **Container exit code on `docker stop -t 5` (`SIGTERM`):** `255` (expected FFmpeg signal exit; flushed final segment and `#EXT-X-ENDLIST`)
- **Post-run tuner state:** `tuner0` returned immediately to `idle`
- **Inspector result:** `PASS` (`0` failures)

## Master Playlist (`master.m3u8`)

```m3u8
#EXTM3U
#EXT-X-VERSION:6
#EXT-X-STREAM-INF:BANDWIDTH=3220800,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"
720p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=1790800,RESOLUTION=960x540,CODECS="avc1.4d401f,mp4a.40.2"
540p/index.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=985600,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
360p/index.m3u8
```

## Variant Playlist, Continuity & Alignment Results

| Variant | `MEDIA-SEQUENCE` | Listed / On-Disk Segments | Playlist Range | On-Disk Range | Contiguous | Discontinuities | `#EXTINF` (full segments) | Final Flush Segment |
|---|---:|---:|---|---|---|---|---|---|
| `720p` | `14` | `12` / `16` | `seg_00014.ts..seg_00025.ts` | `seg_00010.ts..seg_00025.ts` | Yes | `0` | `2.002000s` (all 11 full) | `0.367033s` |
| `540p` | `14` | `12` / `16` | `seg_00014.ts..seg_00025.ts` | `seg_00010.ts..seg_00025.ts` | Yes | `0` | `2.002000s` (all 11 full) | `0.367033s` |
| `360p` | `14` | `12` / `16` | `seg_00014.ts..seg_00025.ts` | `seg_00010.ts..seg_00025.ts` | Yes | `0` | `2.002000s` (all 11 full) | `0.367033s` |

- **Cross-variant alignment:**
  - `mediaSequencesMatch`: `true` (`14` across all 3 variants)
  - `comparedSegments`: `12`
  - `maxExtinfDeltaSec`: `0` (exact microsecond match across all 3 variants)
  - `probeStartTimeDeltaSec`: `0` (exact PTS alignment across all 3 variants on `seg_00024.ts`)
- **Rolling deletion verification:**
  - 26 total segments were generated (`00000..00025`).
  - `seg_00000.ts..seg_00009.ts` were deleted automatically; `16` segments (`list_size 12 + delete_threshold 4`) remained on disk per variant at shutdown.
  - `#EXT-X-INDEPENDENT-SEGMENTS` is present in every variant playlist (`#EXT-X-VERSION:6`).

## `ffprobe` Segment Verification (`seg_00024.ts` per variant)

| Variant | File Size | Format / Duration / Start PTS | Video Stream | Audio Stream |
|---|---:|---|---|---|
| `720p` | `619,836 B` (~2.42 Mbps) | `mpegts`, `2.05s`, start `49.466733s` | `h264` Main L3.1, `1280x720`, `yuv420p`, `30000/1001` fps (video start `49.514733s`) | `aac` LC, `48000 Hz`, `2ch` (`stereo`), start `49.466733s` |
| `540p` | `336,520 B` (~1.31 Mbps) | `mpegts`, `2.05s`, start `49.466733s` | `h264` Main L3.1, `960x540`, `yuv420p`, `30000/1001` fps (video start `49.514733s`) | `aac` LC, `48000 Hz`, `2ch` (`stereo`), start `49.466733s` |
| `360p` | `188,564 B` (~0.74 Mbps) | `mpegts`, `2.05s`, start `49.466733s` | `h264` Main L3.0, `640x360`, `yuv420p`, `30000/1001` fps (video start `49.514733s`) | `aac` LC, `48000 Hz`, `2ch` (`stereo`), start `49.466733s` |

## Resource Evidence (`docker stats` & Disk)

Sampled every ~5 seconds during the 50s run:

| Elapsed | CPU % (of 1 vCPU) | Memory Usage | Network I/O (in / out) |
|---:|---:|---|---|
| `0s` | `3.42%` | `10.33 MiB` (`0.13%`) | `1.88 kB / 696 B` |
| `5s` | `1.15%` | `25.28 MiB` (`0.32%`) | `2.56 MB / 102 kB` |
| `10s` | `94.61%` | `338.8 MiB` (`4.28%`) | `6.20 MB / 144 kB` |
| `15s` | `107.23%` | `339.0 MiB` (`4.28%`) | `10.2 MB / 193 kB` |
| `20s` | `118.99%` | `345.3 MiB` (`4.36%`) | `14.1 MB / 242 kB` |
| `25s` | `105.38%` | `351.4 MiB` (`4.43%`) | `16.8 MB / 267 kB` |
| `30s` | `112.71%` | `352.3 MiB` (`4.45%`) | `19.1 MB / 289 kB` |
| `35s` | `118.20%` | `353.3 MiB` (`4.46%`) | `21.5 MB / 306 kB` |
| `40s` | `123.66%` | `354.3 MiB` (`4.47%`) | `24.8 MB / 341 kB` |
| `45s` | `149.31%` | `354.7 MiB` (`4.48%`) | `28.2 MB / 382 kB` |
| `50s` | `117.24%` | `354.5 MiB` (`4.47%`) | `32.1 MB / 426 kB` |

- **Steady-state CPU (`t=10s..50s`):** `94.6%–149.3%` (~1.15 vCPU average on this `aarch64` Docker VM).
- **Steady-state RAM:** plateaued at `~354 MiB`.
- **Disk usage at steady state (16 segments/variant):** `~20 MB` total (`720p`: `11 MB`, `540p`: `5.9 MB`, `360p`: `3.3 MB`).

## FFmpeg Stderr / Errors

Only one benign decoder message appeared in `ffmpeg.stderr.log`:

```text
[h264 @ 0xca4a730d3c80] Increasing reorder buffer to 1
```

No dropped-frame warnings, no muxing/DTS errors, no upstream disconnects, and no leaked private IPs or tokens.

## Verdict: PARTIAL (Core Single-Stream Ladder: VALIDATED; Production Concurrency/Soak Not Yet Tested)

### What worked
- Pinned `subcarrier:local` (`node:22-bookworm-slim` + FFmpeg `5.1.9-0+deb12u1`, non-root `USER node`) decoded the HDHomeRun EXTEND `mobile` H.264 + AC-3 5.1 stream on explicit `tuner0` and produced a valid 3-variant (`720p`, `540p`, `360p`) H.264 Main + stereo AAC-LC 48 kHz HLS ladder.
- Single-decode `fps=30000/1001,split=3` + closed 60-frame GOP (`keyint=60:min-keyint=60:scenecut=0:open-gop=0`) achieved **0.000000s** duration and start-PTS delta across all three variants.
- Rolling deletion (`hls_list_size 12`, `hls_delete_threshold 4`, `delete_segments`, `temp_file`, no `append_list`) bounded disk usage to `16` segments/variant (~20 MB total) in a generation-specific directory.
- Explicit `tuner0` returned cleanly to `idle` on container stop.

### What didn't / What remains unverified
- **Startup latency** was `~6.9s` to first valid master/variant playlist (worth measuring separately against probe size / `-analyzeduration` tuning if faster channel-change UX is desired).
- **Production target capacity is not yet proven:** this run exercised 1 tuner for 50s on a local ARM64 macOS Docker VM. Two simultaneous tuners, 30-minute soak stability, forced upstream interruption recovery into a new generation, and real browser playback (Desktop + iOS Safari) remain to be validated on the actual deployment host architecture.

### Surprises
- FFmpeg `5.1.9` writes `#EXT-X-INDEPENDENT-SEGMENTS` into each variant playlist rather than `master.m3u8` (valid per HLS v6, worth knowing for playlist parsers/tests).
- A single 3-variant ladder averaged ~1.15 vCPU and ~354 MiB RAM on ARM64 `veryfast`; two concurrent 3-variant ladders will need ~2.3–3.0 vCPUs and ~710 MiB RAM on comparable hardware.

### Recommendation for the real build
- Adopt this single-decode, closed-GOP, generation-scoped FFmpeg command as the baseline for the stream manager, keeping explicit `tuner0`/`tuner1` targeting and `temp_file` atomic writes.
- Before locking the multi-variant ladder for production, run a follow-up spike on the target deployment host with **both tuners active concurrently** and a longer soak (plus real browser H.264/AAC playback) to confirm whether 2x 3-variant ladders fit the target CPU budget or whether fallback to a single controller-owned profile is needed.

## Post-Review Hardening & Revalidation (2026-12-15 UTC)

After addressing independent review findings in `run-spike.sh`, `inspect-hls.mjs`, `.dockerignore`, and `README.md` (signal cleanup traps for `INT`/`TERM`/`HUP`/`EXIT`, narrow `0700`/`0770` bind-mount permissions with `--group-add "$(id -g)"` under `USER node`, strict Python `urllib.parse` URL validation, option-value/allowlist guards, Python-generated `timing.json`, single-container inspection with host `--format-json`, and strict inspector alignment/on-disk failure checks backed by fixture-based Vitest tests):

- **Revalidation run (`gen-20261215T010035Z-40740`):** `15s` bounded run on idle `tuner0`, channel `2.1`, `?transcode=mobile`.
- **Timings:** `actualDurationMs=16490`, `firstValidMasterMs=6833`, `firstAllVariantsMs=6833`, `dockerExitCode=255`, `postRunTunerState=idle`.
- **Alignment & inspector:** `PASS` (`0` failures), `mediaSequencesMatch=true` (`0`), `comparedSegments=8`, `maxExtinfDeltaSec=0`, `probeStartTimeDeltaSec=0` (probed `seg_00006.ts` across `720p`/`540p`/`360p`).
- **Permissions & cleanup:** Verified `.out` mode `0700`, generation/variant dirs `0770`, `ffmpeg.stderr.raw.log` removed, and host-user cleanup of `.out` succeeded.
