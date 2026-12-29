# Subcarrier

Subcarrier is a self-hosted web player for live TV from an HDHomeRun tuner. It provides a simple responsive browser UI, current/next program details, admin-defined favorites, search, channel switching, manual playback qualities, and safe sharing of the tuner's available inputs.

## Features

- Live browser playback through HLS with H.264 video, stereo AAC audio, automatic deinterlacing of interlaced broadcasts, and opt-in Linux GPU transcoding (VA-API, Intel Quick Sync, NVIDIA NVENC)
- One upstream tuner connection per active channel; viewers of the same channel share it
- Multi-tuner-aware controller/follower sessions with no silent eviction
- Favorites, search, and an all-channel list
- Current and next program data from the HDHomeRun guide service
- Manual 720p, 540p, and 360p browser playback selection (single-variant on-demand encoding), Jump to live, and locked 1× live playback
- Graceful stream generation handoff during channel and quality switches
- Anonymous access by default; place it behind the network or access-control layer of your choice

## Stack and layout

- Node.js 26 (26.x LTS), npm workspaces, and TypeScript
- `apps/api`: Fastify API, HDHomeRun/guide adapters, tuner broker, session control, and FFmpeg/HLS lifecycle
- `apps/web`: React/Vite frontend with `hls.js` and native Safari HLS fallback
- Vitest unit/integration tests and Playwright browser tests
- A single multi-stage Debian Docker container with FFmpeg running as the non-root `node` user

## Requirements

- A reachable HDHomeRun tuner on the same network as the container
- Docker with support for your target architecture
- A modern desktop or mobile browser
- `ffmpeg` with H.264/AAC support (included in the supplied container)

The current implementation targets one HDHomeRun device and does not provide DVR, recording, a full guide grid, DLNA, or device-configuration controls.

## Screenshots

### Idle screen

![Subcarrier idle screen with favorite channels selected](docs/screenshots/idle.png)

### Live playback

![Subcarrier live playback screen](docs/screenshots/playback.png)

## Configuration

Copy `.env.example` to `.env` and replace the HDHomeRun placeholder. `HDHOMERUN_URL` is the only required application setting for live-TV operation; every other setting shown below is optional and may be omitted to use its default.

```env
HDHOMERUN_URL=http://hdhr.example.test
HDHR_TRANSCODE_PROFILE=none
FAVORITE_CHANNELS=2.1,4.1,7.1
DEFAULT_CHANNEL_FILTER=favorites
SUBCARRIER_HOST_BIND=127.0.0.1
SUBCARRIER_HOST_PORT=8080
ALLOWED_HOSTS=
TRUST_PROXY=false
TRUST_PROXY_HOPS=1
TRUST_PROXY_SECRET=
```

- `HDHOMERUN_URL`: **required for live TV**. The tuner's local base URL; it must be an HTTP(S) origin without a path. If omitted, the container starts but reports itself as unconfigured.
- `HDHR_TRANSCODE_PROFILE`: optional; default `none`. Valid values: `none`, `heavy`, `mobile`, `internet720`, `internet540`, `internet480`, `internet360`, `internet240`. Select a profile such as `mobile` only when the tuner supports device-side transcoding (for example, an HDHomeRun EXTEND). The current default performs browser HLS transcoding in FFmpeg on the app host.
- `FAVORITE_CHANNELS`: optional; default empty. The app automatically imports favorites marked in the HDHomeRun lineup (`Favorite: 1`). This setting adds other channel numbers to that favorite set. The UI sorts favorites numerically; this variable does not establish custom ordering.
- `DEFAULT_CHANNEL_FILTER`: optional; default `favorites`. Controls which channel list filter tab is selected when opening the web UI (`favorites` or `all`).
- `SUBCARRIER_HOST_BIND` / `SUBCARRIER_HOST_PORT`: optional Compose-only values; defaults `127.0.0.1` / `8080`.
- `ALLOWED_HOSTS`: defaults to empty, allowing `localhost` and literal IP addresses. **Before upgrading a deployment accessed by DNS name**, set this to every hostname clients use (e.g. `ALLOWED_HOSTS=tv.home.example,tv`). Use exact names, without schemes, ports, wildcards, or a trailing dot. Configure a reverse proxy to validate its public hostnames and preserve the original host and scheme, either directly or via forwarding headers it rebuilds. This is not authentication.
- `TRUST_PROXY`: optional; defaults to `false` in both the app and Compose. Direct clients and HTTP proxies that preserve `Host` need no proxy trust. If your proxy terminates HTTPS or rewrites `Host`, opt in with only the proxy addresses as seen by Subcarrier and configure the proxy to replace client-supplied forwarding headers. When upgrading, remove the old `loopback,uniquelocal` setting from `.env` or replace it with your specific isolated proxy addresses. Do not trust a Docker gateway or another peer if it also carries direct client traffic; isolate backend access to the proxy first.
- `TRUST_PROXY_HOPS`: optional; default `1`, maximum `5`. Use `1` for a direct single proxy. A value greater than `1` requires `TRUST_PROXY` to contain at least that many explicit proxy IP addresses (not aliases or CIDRs), ordered from the backend's immediate peer outward, and requires `TRUST_PROXY_SECRET`.
- `TRUST_PROXY_SECRET`: optional; default empty. When set, the edge proxy must discard any client-supplied `X-Subcarrier-Proxy-Secret`, `X-Forwarded-For`, `X-Forwarded-Host`, and `X-Forwarded-Proto`, then rebuild the forwarding headers and set `X-Subcarrier-Proxy-Secret` to this at-least-16-character secret. A matching secret lets the HLS limiter use the trust-scoped client address. Otherwise, the limiter groups requests by immediate peer and playback lease: viewers sharing a lease behind the same proxy share a quota, but other leases have separate quotas.

The other runtime settings are optional and normally keep their defaults:

| Setting | Default | Purpose |
|---|---:|---|
| `HOST` | `0.0.0.0` | Address the app process listens on inside the container. |
| `PORT` | `8080` | Internal app port. |
| `HDHR_API_BASE_URL` | `https://api.hdhomerun.com` | Base origin for guide requests. |
| `HDHR_REQUEST_TIMEOUT_MS` | `5000` | HDHomeRun/guide HTTP timeout. |
| `STREAM_OPEN_TIMEOUT_MS` | `15000` | Maximum wait for a new FFmpeg HLS generation to become ready. |
| `GUIDE_REFRESH_INTERVAL_MS` | `900000` | Normal guide refresh interval (15 minutes). |
| `HLS_ROOT` | `/tmp/subcarrier-hls` (`/private/tmp/subcarrier-hls` on macOS) | Disposable generated-playlist root. If you set a custom path, use a service-owned `0700` directory (or let Subcarrier create it), with trusted ancestors and no symlinks. Do not mount this directory for access by other users. |
| `STREAM_HEARTBEAT_INTERVAL_MS` | `15000` | Browser viewer heartbeat interval. |
| `STREAM_IDLE_TIMEOUT_MS` | `30000` | Viewer expiry; must exceed `STREAM_HEARTBEAT_INTERVAL_MS` by at least `13000` ms. |
| `STREAM_IDLE_GRACE_MS` | `5000` | Delay before the last viewer's idle tuner is released. |
| `FFMPEG_BIN` | `ffmpeg` | FFmpeg executable path/name. |
| `TRANSCODE_HW_ACCEL` | `cpu` | FFmpeg video transcode backend: `cpu`, `auto`, `vaapi`, `qsv`, or `nvenc`. |
| `TRANSCODE_HW_FALLBACK` | `cpu` (`cpu`/`auto`), `fail` (explicit HW) | Behavior when hardware transcoding is unavailable: `cpu` or `fail`. |
| `TRANSCODE_HW_DEVICE` | `/dev/dri/renderD128` | Linux DRM render node path for `vaapi` and `qsv` modes (must be an absolute `/dev/...` path). |

Only `HDHOMERUN_URL` is required for live-TV operation. Omitted optional values use the defaults above.

> [!WARNING]
> The app has no authentication of its own. Anyone who can reach the published port can consume one of the available tuner streams, so restrict access at the network, firewall, proxy, or access-control layer.

## Transcoding and hardware acceleration

Subcarrier supports two possible stages of transcoding:

1. **HDHomeRun device-side:** If `HDHR_TRANSCODE_PROFILE` is set to a supported EXTEND profile such as `mobile`, the tuner returns H.264 at that profile. This reduces the app host's decode/transcode workload but does not eliminate FFmpeg processing; Subcarrier still packages and produces the browser HLS stream.
2. **App-host FFmpeg:** FFmpeg converts the incoming stream to browser-compatible H.264 plus stereo AAC and encodes only the selected playback quality (`720p`, `540p`, or `360p`, defaulting to `720p`) per active stream. When the session controller changes quality, the active stream is retuned to that variant.

By default (`TRANSCODE_HW_ACCEL=cpu`), Subcarrier uses software `libx264` encoding with `bwdif` (`deint=interlaced`) deinterlacing so deployments without GPU passthrough (such as macOS Docker VMs or CPU-only servers) work out of the box.

On Linux hosts with a supported GPU, you can opt into hardware acceleration with `TRANSCODE_HW_ACCEL`:

- `vaapi`: Linux VA-API (`h264_vaapi` + `deinterlace_vaapi=mode=bob:rate=frame:auto=1` + `scale_vaapi`) for Intel (`iHD`/`i965`) and AMD (`Mesa`) GPUs via `/dev/dri/renderD128`. Uses explicit `bob` deinterlacing (with `auto=1` progressive passthrough) to avoid the silent no-op in `mode=default`/`motion_adaptive` on Intel `iHD` + Debian 12 FFmpeg 5.1. Startup probing checks that the VPP deinterlacing pipeline runs (without inspecting rendered output) and negotiates low-power (`-low_power 1`) and rate-control (`VBR` vs `CQP`) modes so hosts without Intel HuC firmware still work.
- `qsv`: Intel Quick Sync Video (`h264_qsv` + `scale_qsv`) on `linux/amd64`, using VA-API hardware decode + `deinterlace_vaapi=mode=bob:rate=frame:auto=1` and zero-copy `hwmap=derive_device=qsv` frame mapping (avoiding Debian 12 `vpp_qsv` crashes on ATSC 3:2 soft-telecine streams and surface-padding vertical squish). Unsupported codecs automatically fall back to software decode via `hwupload` (with a pre-readiness software-decode retry that preserves `h264_qsv` encoding if VA-API decode fails before startup).
- `nvenc`: NVIDIA NVENC (`h264_nvenc` + `yadif_cuda` + `scale_cuda`) with the NVIDIA Container Toolkit.
- `auto`: Probes `vaapi`, `qsv`, then `nvenc` at startup and falls back to `cpu` if none succeed.

### Enabling VA-API / Quick Sync with Docker Compose

Subcarrier runs as the non-root `node` user inside the container, so pass both the render device and its host group ID using `compose.hwaccel.example.yaml`:

```sh
RENDER_GID=$(stat -c '%g' /dev/dri/renderD128) \
TRANSCODE_HW_ACCEL=vaapi \
docker compose -f compose.yaml -f compose.hwaccel.example.yaml up -d
```

For NVIDIA GPUs, see the commented NVIDIA Container Toolkit section in `compose.hwaccel.example.yaml` and set `TRANSCODE_HW_ACCEL=nvenc`.

### Fallback vs fail-fast behavior

- Explicit hardware modes (`vaapi`, `qsv`, `nvenc`) default to `TRANSCODE_HW_FALLBACK=fail`: if the startup probe fails, `/api/health/live` stays `200`, `/api/health/ready` returns `503` (`reason: "transcode_unavailable"`), and `/api/watch` returns `503` rather than silently pegging the CPU.
- `auto` defaults to `TRANSCODE_HW_FALLBACK=cpu`: if no GPU backend passes the startup probe, or if a hardware FFmpeg launch fails before HLS readiness, Subcarrier falls back to `libx264` and logs a warning.
- Set `TRANSCODE_HW_FALLBACK=cpu` or `TRANSCODE_HW_FALLBACK=fail` explicitly to override the default for any mode.

### Verifying hardware acceleration

- **Startup logs:** Subcarrier logs the resolved backend (`requested`, `active`, `fallbackActive`, `ready`, and negotiated VA-API/QSV flags) before binding HTTP.
- **Readiness endpoint:** `GET /api/health/ready` includes `transcode: { requested, active, fallbackActive }`.
- **Container driver check (VA-API/QSV):**

```sh
docker compose exec subcarrier vainfo --display drm --device /dev/dri/renderD128
```

## Run with Docker Compose

```sh
docker compose up -d --build
```

With the default host binding, open `http://localhost:8080/` on the Docker host or expose that loopback service through the reverse-proxy/network layer of your choice. To use a DNS name, include it in `ALLOWED_HOSTS`:

```text
http://<hostname>:8080/
```

For Docker hosts where `127.0.0.1` is unsuitable, set `SUBCARRIER_HOST_BIND` to an interface address owned by that host, for example:

```sh
SUBCARRIER_HOST_BIND=<host-ip> docker compose up -d --build
```

The application process listens on `0.0.0.0:8080` inside the container; the host-side bind controls where Docker publishes it.

## Direct Docker run

Pre-built multi-architecture images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry:

- **Latest stable release:** `ghcr.io/chrisromp/subcarrier:latest`
- **Release tags:** Use an exact tag such as `:v1.0.0` to pin a specific release. The moving aliases `:v1` and `:v1.0` track the newest stable release in their major or minor series. Prereleases publish only their exact tag and do not move `:latest` or major/minor aliases.
- **Development builds (`main`):** `ghcr.io/chrisromp/subcarrier:main` (plus immutable `:sha-<commit>` tags)

```sh
docker run --rm \
  -p 127.0.0.1:8080:8080 \
  -e HDHOMERUN_URL=http://<hdhomerun-host> \
  -e HDHR_TRANSCODE_PROFILE=none \
  ghcr.io/chrisromp/subcarrier:latest
```

Or build and run locally from a checkout:

```sh
docker build -t subcarrier:local .
docker run --rm \
  -p 127.0.0.1:8080:8080 \
  -e HDHOMERUN_URL=http://<hdhomerun-host> \
  -e HDHR_TRANSCODE_PROFILE=none \
  subcarrier:local
```

Then open `http://localhost:8080/`.

## Local development

Install dependencies with `npm install` (or `npm ci` from the lockfile). Available checks:

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run test:e2e
```

After building, `npm start` serves the combined API and frontend on `0.0.0.0:8080`. `npm run dev` starts the Vite frontend only on `127.0.0.1:5173`.

For the browser smoke test:

```sh
npm run build
npx playwright install chromium
npm run test:e2e
```

## Verification

The repository includes unit and integration coverage for discovery, lineup/guide normalization, multi-tuner sharing, controller/follower sessions, heartbeat expiry, FFmpeg argument generation and hardware transcode probing, HLS readiness and generation handoff, route security and HLS rate limiting, and browser session behavior. Playwright covers the responsive watch UI, busy/DRM errors, reload restoration, quality switching, and stale-state recovery.
