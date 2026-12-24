# Mirro

A realtime collaborative whiteboard with an AI facilitator.

> **Status:** early build (phase P0, the skeleton). What runs today: the server, worker and web app with one
> command, the database, health checks, a WebSocket echo, a status page, and a public share link. The board itself
> arrives in phase P2.

## Run it

Requires **Node.js 22.12 or newer**. Nothing else: no Docker, no database install, no accounts, no API keys.

```sh
npm install
npm run dev      # development: server + worker + web app, all reloading on code changes
```

Open http://localhost:5173. The first run creates `.env` from `.env.example` and generates the secret the server and
worker share.

| Command                  | What it does                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`            | Server (port 4000), worker and Vite web app (port 5173), each restarting or reloading on changes.                                                                                                                 |
| `npm start`              | Production build, then server and worker. Web app, API and WebSockets all on **one port: 4000**.                                                                                                                  |
| `npm run share`          | A temporary public **HTTPS link** through a Cloudflare quick tunnel (no account). Uses the server on port 4000, or runs `npm start` first. Prints the link, a QR code, and the address for devices on your Wi-Fi. |
| `npm run smoke -- <url>` | Checks a running Mirro from outside: health, readiness, web page, WebSocket. Works on localhost, a LAN address or the tunnel link.                                                                                |

### Try it

1. `npm start`, then open http://localhost:4000. The page should show **Live socket: Connected** with a round trip.
2. On a phone on the same Wi-Fi, open the `http://192.168.x.x:4000` address that `npm start` prints. If Windows asks
   whether Node.js may accept connections, allow **Private networks**.
3. In a second terminal, `npm run share`. Open the printed `https://....trycloudflare.com` link (or scan the QR code)
   on a phone **on mobile data**. It should show **Connected** and transport `wss (encrypted)`.
4. Stop the server with Ctrl+C: the page shows "Disconnected · retrying in 1 s" and reconnects by itself when you
   start it again.
5. `npm run smoke -- <the share link>` runs the same checks from this computer.

Anyone with the share link can open Mirro while `npm run share` runs; Ctrl+C stops it. Quick tunnels have no
uptime guarantee and allow at most 200 requests in flight; if the link stops working, run `npm run share` again.

**Alternative to Cloudflare: ngrok.** It needs a free account. Install ngrok, run
`ngrok config add-authtoken <token from https://dashboard.ngrok.com>`, then `npm start` and in another terminal
`ngrok http 4000`. One tunnel is enough because everything is on port 4000.

## Configuration

Everything has a working default. To change a setting, edit `.env` (created on first run from `.env.example`, which
documents every variable). Real environment variables win over `.env`. Never commit `.env`.

By default the database is [PGlite](https://pglite.dev) (Postgres running inside Node), stored in `./data`. Set
`DATABASE_URL` to use a real Postgres server instead.

## Tests

```sh
npm test            # unit tests
npm run test:int    # integration tests: real database, real server process (PGlite; TEST_DATABASE_URL for Postgres)
npm run lint        # Biome
npm run typecheck   # TypeScript, every workspace
```

CI runs all of these, the integration tests on both PGlite and Postgres 19, starts the production build and runs the
smoke test against it, and scans the whole git history for secrets.

## Notes for Windows

If Windows **Smart App Control** is on, it blocks very new unsigned native binaries. The toolchain is pinned to
releases it allows (Vite 7, Vitest 4, Biome 2.6.5).
