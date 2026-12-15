# Subcarrier

A clean TypeScript monorepo scaffold for a single-container React/Vite and Fastify application. This is only the starter surface: it includes a health endpoint and a minimal page, with no tuner or stream integration yet.

## Stack and layout

- Node.js 22 (22.13 or newer within the 22.x line), npm workspaces, and TypeScript
- `apps/api`: Fastify server, Zod-validated configuration, and the health endpoint
- `apps/web`: React/Vite frontend; `hls.js` is installed for future playback work
- Vitest unit tests and Playwright browser tests
- Multi-stage Debian Docker image; its runtime includes FFmpeg and runs as the non-root `node` user

## Local development

Install dependencies with `npm install` (or `npm ci` from the lockfile). Available checks:

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

After building, start the combined server with `npm start`. It binds to `0.0.0.0:8080`, serves the built frontend, and exposes `GET /api/health`. `npm run dev` starts the Vite frontend by itself on `127.0.0.1:5173`.

For the browser smoke test, build first, install the browser once, then run:

```sh
npm run build
npx playwright install chromium
npm run test:e2e
```

## Docker and host networking

Build and run locally on loopback:

```sh
docker build -t subcarrier:local .
docker run --rm -p 127.0.0.1:8080:8080 subcarrier:local
```

Compose publishes the container's port through `SUBCARRIER_HOST_BIND` and `SUBCARRIER_HOST_PORT`. Copy `.env.example` to `.env`; the example defaults to loopback.

Set `HDHOMERUN_URL` to the tuner's local base URL. The generic `HDHR_TRANSCODE_PROFILE` default is `none`; use `mobile` only for EXTEND hardware that supports the device transcoder. `FAVORITE_CHANNELS` is a comma-separated list of virtual channel numbers that controls Favorites membership (not custom ordering); HDHomeRun lineup favorites are retained as well. Set `TRUST_PROXY=loopback,uniquelocal` for Docker Compose with host-loopback Tailscale Serve: forwarded requests reach the container from the Docker bridge/VM private address, while `SUBCARRIER_HOST_BIND` keeps the published host port on `127.0.0.1` so trusting `uniquelocal` remains scoped to bridge/VM-only ingress rather than public LAN binding. For another reverse-proxy topology, set `TRUST_PROXY` to an explicit proxy IP/CIDR (numeric hop counts are rejected because Fastify 5 does not use them for forwarded host/proto).

On Linux with native Docker, binding directly to a Tailscale IPv4 address can limit the published port to that interface:

```sh
SUBCARRIER_HOST_BIND=<tailscale-ip> docker compose up --build
```

On macOS Docker engines such as Colima, the Tailscale address belongs to the macOS host rather than the Docker VM, so a direct `-p 100.x.y.z:8080:8080` bind fails with `cannot assign requested address`. Keep Docker on `127.0.0.1:8080` and proxy that loopback service to the tailnet with Tailscale Serve:

```sh
docker compose up -d --build
tailscale serve --bg --yes --http 8080 http://127.0.0.1:8080
```

Open `http://<machine-magicdns-name>:8080/` from a tailnet device. Tailnet access is authenticated by Tailscale itself, while Tailscale Serve matches HTTP routes by the machine's MagicDNS hostname, so use that name rather than the raw `100.x.y.z` address in the browser. To stop only the Serve route, run `tailscale serve --http=8080 off`.

The host-side Docker port binding is what selects the direct published interface when that address exists in the Docker host network namespace. The application inside the container listens on `0.0.0.0:8080`. Neither a direct host-address bind nor a Serve route changes the repository's safe loopback default.

The baseline CI workflow runs lint, typecheck, unit tests, build, and the Playwright smoke test.
