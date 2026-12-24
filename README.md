# Mirro

A realtime collaborative whiteboard with an AI facilitator.

> **Status:** early build (phase P0, the skeleton). What runs today: the server on one port, its database, health
> checks, a WebSocket echo, and a status page. The board itself arrives in phase P2.

## Run it

Requires **Node.js 22.12 or newer**. Nothing else: no Docker, no database install, no accounts, no API keys.

```sh
npm install
npm run build        # builds the web app into apps/web/dist
npm run dev:server   # starts the server on port 4000 (restarts when server code changes)
```

Then open:

- **This computer:** http://localhost:4000
- **A phone on the same Wi-Fi:** `http://<your computer's LAN address>:4000`. The server prints it at startup
  (`Server listening at http://192.168.x.x:4000`). If Windows asks whether Node.js may accept connections, allow
  **Private networks**.

The page should show **Live socket: Connected** with a round-trip time. Things to try:

- Stop the server (Ctrl+C). The page switches to "Disconnected · retrying in 1 s". Start it again and the page
  reconnects on its own.
- Start a second server while one is running. It refuses with "Port 4000 is already in use" and explains what to do.
- http://localhost:4000/healthz (is the process alive) and http://localhost:4000/readyz (is the database reachable).

### Development with hot reload

Two terminals:

```sh
npm run dev:server        # terminal 1: the server on port 4000
npm run dev -w @mirro/web # terminal 2: the web app on http://localhost:5173, reloads on every edit
```

Open http://localhost:5173. Vite forwards `/api`, `/ws` and the health checks to the server, so the page behaves the
same as on port 4000.

## Configuration

Everything has a working default. To change a setting, copy `.env.example` to `.env` and edit it. Real environment
variables win over `.env`. Never commit `.env`.

By default the database is [PGlite](https://pglite.dev) (Postgres running inside Node), stored in `./data`. Set
`DATABASE_URL` to use a real Postgres server instead.

## Tests

```sh
npm test            # unit tests
npm run test:int    # integration tests: real database, real server process (PGlite; TEST_DATABASE_URL for Postgres)
npm run lint        # Biome
npm run typecheck   # TypeScript, every workspace
```

## Notes for Windows

If Windows **Smart App Control** is on, it blocks very new unsigned native binaries. The toolchain is pinned to
releases it allows (Vite 7, Vitest 4, Biome 2.6.5).
