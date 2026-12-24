# Mirro

A realtime collaborative whiteboard with an AI facilitator.

> **Status:** early build (phase P1, core sync). What runs today: the server, worker and web app with one command,
> the database, live board documents over WebSockets with roles, the section 1 test API, and a public share link.
> The canvas itself arrives in phase P2.

## Run it

Requires **Node.js 22.12 or newer**. Nothing else: no Docker, no database install, no accounts, no API keys.

```sh
npm install
npm run dev      # development: server + worker + web app, all reloading on code changes
```

Open http://localhost:5173. The first run creates `.env` from `.env.example` and generates the secret the server and
worker share.

| Command                  | What it does                                                                                                                                                                                                                 |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`            | Server (port 4000), worker and Vite web app (port 5173), each restarting or reloading on changes.                                                                                                                            |
| `npm start`              | Production build, then server and worker. Web app, API and WebSockets all on **one port: 4000**.                                                                                                                             |
| `npm run share`          | A temporary public **HTTPS link** through a Cloudflare quick tunnel (no account). Uses the server on port 4000, or runs `npm start` first. Prints the link, a QR code, and the address for devices on your Wi-Fi.            |
| `npm run smoke -- <url>` | Checks a running Mirro from outside: health, web page, WebSocket, the whole section 1 API contract, live sync between two clients, read-only viewers, parallel writes. Works on localhost, a LAN address or the tunnel link. |

### Try it

1. `npm start`, then open http://localhost:4000 and click **Create a test board** (or go to `/test`).
2. Click **Create a 4-user test board**. Each role gets an **Open in new tab** button, a **Copy link** button and a
   QR code. Open the owner and the viewer in two tabs: each tab is a different person, both show **Live**, each sees
   the other's avatar, and the viewer's tab says **Read-only**. The token disappears from the address bar.
3. On a phone on the same Wi-Fi, open the `http://192.168.x.x:4000` address that `npm start` prints, or scan a
   role's QR code. If Windows asks whether Node.js may accept connections, allow **Private networks**.
4. In a second terminal, `npm run share`, then open `https://….trycloudflare.com/test` and create a board there: its
   links and QR codes then work from any device on any network.
5. `npm run smoke -- <the share link>` runs the full set of checks from this computer.

Anyone with the share link can open Mirro while `npm run share` runs; Ctrl+C stops it. Quick tunnels have no
uptime guarantee and allow at most 200 requests in flight; if the link stops working, run `npm run share` again.

**Alternative to Cloudflare: ngrok.** It needs a free account. Install ngrok, run
`ngrok config add-authtoken <token from https://dashboard.ngrok.com>`, then `npm start` and in another terminal
`ngrok http 4000`. One tunnel is enough because everything is on port 4000.

## Test API (eval mode)

With `EVAL_MODE=true` (the default in `.env.example`), `POST /api/eval/session` creates a board with four users and
returns a token for each role. The tokens work for the REST API and the WebSocket. Eval boards are deleted after
7 days. Example (Git Bash, macOS or Linux; the server from `npm start` on port 4000):

```sh
curl -s -X POST http://localhost:4000/api/eval/session
# {"board_id":"…","owner_token":"mev_…","editor_token":"mev_…","commenter_token":"mev_…","viewer_token":"mev_…"}

curl -s -X POST http://localhost:4000/api/boards/<board_id>/objects \
  -H "Authorization: Bearer <editor_token>" -H "Content-Type: application/json" \
  -d '{"type":"sticky","x":10,"y":20,"w":120,"h":80,"text":"hello"}'
# {"id":"…"}

curl -s -X PATCH http://localhost:4000/api/boards/<board_id>/objects/<id> \
  -H "Authorization: Bearer <owner_token>" -H "Content-Type: application/json" -d '{"x":500}'

curl -s http://localhost:4000/api/boards/<board_id>/objects -H "Authorization: Bearer <viewer_token>"
# {"objects":[{"id":"…","type":"sticky","x":500,"y":20,"w":120,"h":80,"text":"hello",…}]}
```

Status codes: 401 missing or bad token, 403 a viewer or commenter tried to write, 404 unknown board or object,
400 invalid input (the response names the bad field). A write is answered only after it is stored in the database.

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
