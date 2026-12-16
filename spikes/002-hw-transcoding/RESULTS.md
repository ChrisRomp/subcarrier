# Spike 002 — Hardware Transcoding Verification Results

## Status

- **Container packaging & multi-arch build (`linux/arm64` + `linux/amd64`):** Verified locally on macOS Apple Silicon (Colima) and automated in GitHub Actions CI (`container-pr`).
  - Confirmed `uid=1000(node)` non-root execution.
  - Confirmed `vainfo` installed.
  - Confirmed Debian Bookworm `linux/amd64` image installs `intel-media-va-driver-non-free`, `i965-va-driver-shaders`, `libmfx1`, `libmfx-gen1.2`, `mesa-va-drivers`, and `vainfo`.
  - Confirmed stock Bookworm FFmpeg (`7:5.1.9-0+deb12u1`) exposes `h264_vaapi`, `h264_qsv`, `h264_nvenc` encoders and `setfield`, `bwdif`, `deinterlace_vaapi`, `scale_vaapi`, `vpp_qsv`, `scale_qsv`, `yadif_cuda`, `scale_cuda` filters.
- **Target `linux/amd64` GPU runtime validation:** **PARTIALLY VERIFIED** — live OTA VA-API and hybrid QSV playback (progressive `720p` and interlaced `1080i`/`480i`) verified on an Intel Celeron N5095 (Jasper Lake) Linux `amd64` host with `/dev/dri/renderD128` (PR #7); formal resource benchmark matrix and 30-minute soak remain pending.

## How to Run on Target Hardware

On a Linux `amd64` host with `/dev/dri/renderD128` (for example, an Intel Quick Sync NAS):

```sh
IMAGE=ghcr.io/chrisromp/subcarrier:main \
HDHOMERUN_URL=http://<hdhomerun-host> \
CHANNEL_720P=<progressive-channel> \
CHANNEL_1080I=<interlaced-channel> \
./spikes/002-hw-transcoding/run-spike.sh
```

## Measurements to Record

### 1. Host & Driver Inventory
- Host CPU / GPU model: _pending_
- Kernel version (`uname -r`): _pending_
- `vainfo --display drm --device /dev/dri/renderD128` summary (driver string, H.264 encode entrypoints): _pending_

### 2. Startup Probe & Readiness Matrix
- `TRANSCODE_HW_ACCEL=vaapi` (with GPU): _pending_ (record negotiated `lowPower` and `rateControl`: `vbr` vs `cqp`)
- `TRANSCODE_HW_ACCEL=qsv` (with GPU): _pending_
- `TRANSCODE_HW_ACCEL=auto` (with GPU): _pending_
- `TRANSCODE_HW_ACCEL=vaapi` + `TRANSCODE_HW_FALLBACK=fail` (no GPU): _pending_ (expected `503 transcode_unavailable`)
- `TRANSCODE_HW_ACCEL=vaapi` + `TRANSCODE_HW_FALLBACK=cpu` (no GPU): _pending_ (expected `200` with `fallbackActive: true`)

### 3. Stream & Playback Checks (`720p` Progressive & `1080i` Interlaced)
- Confirmed active FFmpeg encoder (`h264_vaapi` / `h264_qsv`): Verified on Intel Celeron N5095 (Jasper Lake, Debian 12 FFmpeg 5.1.9 + `iHD` 23.1.1 + `libmfx` 1.35) against live progressive (`720p`) and interlaced (`1080i` / `480i`) OTA streams (PR #7).
- `ffprobe` segment inspection (H.264 Main, `1280x720`, ~2s closed-GOP IDR alignment): _pending_ (automated spike script run)
- `1080i` visual check: Verified in PR #7 that `deinterlace_vaapi=mode=bob:rate=frame:auto=1` removes combing artifacts where `mode=default`/`motion_adaptive` silently passed interlaced frames through, and that hybrid QSV (VA-API hardware decode + `deinterlace_vaapi=mode=bob:rate=frame:auto=1` + `hwmap=derive_device=qsv` + `scale_qsv` + `h264_qsv`) avoids `vpp_qsv` crashes on ATSC 3:2 soft-telecine streams and surface-padding vertical squish.

### 4. Resource Comparison (1 Stream vs 2 Concurrent Streams)

| Backend | 1 Stream CPU% | 1 Stream RAM | 2 Streams CPU% | 2 Streams RAM |
|---|---:|---:|---:|---:|
| `cpu` (`libx264`) | _pending_ | _pending_ | _pending_ | _pending_ |
| `vaapi` (`h264_vaapi`) | _pending_ | _pending_ | _pending_ | _pending_ |
| `qsv` (`h264_qsv`) | _pending_ | _pending_ | _pending_ | _pending_ |

### 5. 30-Minute Soak & Forced Teardown
- Zero stalls / bounded memory & HLS temp dir: _pending_
- Clean recovery after `kill -9` on active FFmpeg process and 0 leaked tuners/dirs on stop: _pending_
