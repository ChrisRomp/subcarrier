# Spike 002 — Hardware Transcoding Verification Results

## Status

- **Container packaging & multi-arch build (`linux/arm64` + `linux/amd64`):** Verified locally on macOS Apple Silicon (Colima) and automated in GitHub Actions CI (`container-pr`).
  - Confirmed `uid=1000(node)` non-root execution.
  - Confirmed `vainfo` installed.
  - Confirmed Debian Bookworm `linux/amd64` image installs `intel-media-va-driver-non-free`, `i965-va-driver-shaders`, `libmfx1`, `libmfx-gen1.2`, `mesa-va-drivers`, and `vainfo`.
  - Confirmed stock Bookworm FFmpeg (`7:5.1.9-0+deb12u1`) exposes `h264_vaapi`, `h264_qsv`, `h264_nvenc` encoders and `scale_vaapi`, `scale_qsv`, `scale_cuda` filters.
- **Target `linux/amd64` GPU runtime validation:** **PENDING** — not yet executed on a Linux host with `/dev/dri/renderD128` (macOS Colima's `linux/aarch64` VM does not expose Linux VA-API/QSV/NVENC GPU devices).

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
- Confirmed active FFmpeg encoder (`h264_vaapi` / `h264_qsv`): _pending_
- `ffprobe` segment inspection (H.264 Main, `1280x720`, ~2s closed-GOP IDR alignment): _pending_
- `1080i` visual check (whether `deinterlace_vaapi=auto=1` is needed): _pending_

### 4. Resource Comparison (1 Stream vs 2 Concurrent Streams)

| Backend | 1 Stream CPU% | 1 Stream RAM | 2 Streams CPU% | 2 Streams RAM |
|---|---:|---:|---:|---:|
| `cpu` (`libx264`) | _pending_ | _pending_ | _pending_ | _pending_ |
| `vaapi` (`h264_vaapi`) | _pending_ | _pending_ | _pending_ | _pending_ |
| `qsv` (`h264_qsv`) | _pending_ | _pending_ | _pending_ | _pending_ |

### 5. 30-Minute Soak & Forced Teardown
- Zero stalls / bounded memory & HLS temp dir: _pending_
- Clean recovery after `kill -9` on active FFmpeg process and 0 leaked tuners/dirs on stop: _pending_
