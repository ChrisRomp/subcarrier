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

Compose publishes the container's port through `SUBCARRIER_HOST_BIND` and `SUBCARRIER_HOST_PORT`. Copy `.env.example` to `.env`; the example defaults to loopback. To make the service reachable over Tailscale, set `SUBCARRIER_HOST_BIND` in that local, ignored `.env` file to the Tailscale IPv4 address assigned to the host (the `100.x.y.z` notation is only a placeholder, not a value to use literally), then run:

```sh
docker compose up --build
```

The host-side Docker port binding is what selects the Tailscale-facing interface. The application inside the container listens on `0.0.0.0:8080`; a container cannot directly own the host's Tailscale interface. The equivalent direct Docker mapping is `docker run --rm -p <tailscale-ip>:8080:8080 subcarrier:local` after replacing the placeholder with the host's assigned address. Ensure the chosen host port is available and permitted by the host firewall.

The baseline CI workflow runs lint, typecheck, unit tests, build, and the Playwright smoke test.
