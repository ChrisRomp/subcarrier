# Subcarrier

Subcarrier is a self-hosted web player for live TV from an HDHomeRun tuner. It provides a simple responsive browser UI, current/next program details, admin-defined favorites, search, channel switching, manual playback qualities, and safe sharing of the tuner's available inputs.

## Features

- Live browser playback through HLS with H.264 video and stereo AAC audio
- One upstream tuner connection per active channel; viewers of the same channel share it
- Two-tuner-aware controller/follower sessions with no silent eviction
- Favorites, search, and an all-channel list
- Current and next program data from the HDHomeRun guide service
- Manual 720p, 540p, and 360p browser playback selection
- Graceful stream generation handoff during channel switches
- Anonymous access by default; place it behind the network or access-control layer of your choice

## Stack and layout

- Node.js 22 (22.13 or newer within the 22.x line), npm workspaces, and TypeScript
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

## Configuration

Copy `.env.example` to `.env` and configure these values locally:

```env
HDHOMERUN_URL=http://hdhr.example.test
HDHR_TRANSCODE_PROFILE=none
FAVORITE_CHANNELS=2.1,4.1,7.1
SUBCARRIER_HOST_BIND=127.0.0.1
SUBCARRIER_HOST_PORT=8080
TRUST_PROXY=loopback,uniquelocal
```

- `HDHOMERUN_URL`: the tuner's local base URL. It must be an HTTP(S) origin without a path.
- `HDHR_TRANSCODE_PROFILE`: `none` by default. Select `mobile` only for HDHomeRun EXTEND hardware when using its device-side transcoder.
- `FAVORITE_CHANNELS`: comma-separated virtual channel numbers to mark as favorites. The UI orders favorites numerically; HDHomeRun lineup favorites are retained as well.
- `SUBCARRIER_HOST_BIND` / `SUBCARRIER_HOST_PORT`: host-side Docker port publication.
- `TRUST_PROXY`: forwarded-header trust policy for the reverse proxy in front of the container. The example supports a host-local bridge/VM proxy; use an explicit proxy IP/CIDR for another topology. Numeric hop counts are intentionally rejected because Fastify 5 does not apply them consistently to forwarded host/protocol headers.

The app has no authentication of its own. Anyone who can reach the published port can consume one of the available tuner streams, so restrict access at the network, firewall, proxy, or access-control layer.

## Run with Docker Compose

```sh
docker compose up -d --build
```

With the default host binding, open `http://localhost:8080/` on the Docker host or expose that loopback service through the reverse-proxy/network layer of your choice. Remote users can use a normal hostname:

```text
http://<hostname>:8080/
```

For Docker hosts where `127.0.0.1` is unsuitable, set `SUBCARRIER_HOST_BIND` to an interface address owned by that host, for example:

```sh
SUBCARRIER_HOST_BIND=<host-ip> docker compose up -d --build
```

The application process listens on `0.0.0.0:8080` inside the container; the host-side bind controls where Docker publishes it.

## Direct Docker run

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

The repository includes unit and integration coverage for discovery, lineup/guide normalization, two-tuner sharing, controller/follower sessions, heartbeat expiry, FFmpeg argument generation, HLS readiness and generation handoff, route security, and browser session behavior. Playwright covers the responsive watch UI, busy/DRM errors, reload restoration, quality switching, and stale-state recovery.
