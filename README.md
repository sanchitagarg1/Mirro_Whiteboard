# Mirro

A realtime collaborative whiteboard with an AI facilitator. Several people draw, write and comment on one infinite
canvas at the same time, offline edits merge when they reconnect, and an AI can cluster sticky notes, turn text into a
diagram, summarise the board, critique a system design and turn speech into stickies. Every AI change is a normal
edit that everyone sees and anyone can undo.

> ## Live link
>
> **https://mirro-kr8t.onrender.com**
>
> Hosted on Render's free plan with a Neon free Postgres database. After 15 minutes without visitors the server
> sleeps; the next visit shows Render's loading page for about a minute while it wakes, then everything is live.

| Board (light theme, the default; two people) | AI facilitator, opened from the panel dock |
|---|---|
| ![A board with a retro frame, sticky notes, a small diagram, another person's live cursor and the panel dock on the right](screenshots/board-light.png) | ![The AI panel open beside the board with Cluster, Diagram, Summary, Critique and Voice; the dock sits just left of it](screenshots/ai-panel.png) |
| **Dark theme** | **`/test`: four people without accounts** |
| ![The same board in the dark theme](screenshots/board-dark.png) | ![The test page with a link and QR code for each role](screenshots/test-page.png) |

The panels (**AI**, **Comments**, **Templates**, **Session**, **History**) open from the floating dock on the right of
the board, in a side panel you can resize; the dock moves beside it so you can switch panels in one click. Light is
the default theme; the sun/moon button in the top bar switches to dark and is remembered in that browser.
The screenshots come from a local run with the built-in Demo AI, so the panel shows its "Demo AI" label. The live
link uses Groq.

## Try it

**Demo logins.** These four accounts share one seeded demo board, one account per role. Sign in at the live link
(**Log in** on the start page), then open the demo board:
https://mirro-kr8t.onrender.com/board/sp8lkqj2qdqx2fuRMTH0C. On the start page it is listed under
**Shared with you** (the owner finds it in their workspace, **Demo's workspace**). The passwords are deliberately
low-value; the accounts reach only the demo board and their own empty workspaces.

| Role | Email | Password | What they can do |
|---|---|---|---|
| Owner | `owner@demo.mirro.example` | `mirro-demo-2026` | Everything, including members, share links, restore |
| Editor | `editor@demo.mirro.example` | `mirro-demo-2026` | Edit the board, comment, use the AI |
| Commenter | `commenter@demo.mirro.example` | `mirro-demo-2026` | See the board, comment and mention people |
| Viewer | `viewer@demo.mirro.example` | `mirro-demo-2026` | See the board, read-only |

Use a different browser or a private window for each person: tabs of one browser share the sign-in cookie.
`npm run seed:demo -- <url>` creates the same accounts and board on any running Mirro (it is safe to run again).

**Without accounts.** Open `/test` and click **Create a 4-user test board**. Each role gets an **Open in new tab**
button, a copy link and a QR code for phones. Each tab is a different person even in one browser, because a link's
token belongs to that tab only. Test boards are deleted after 7 days.

**Things to try**
- Two people on one board: live cursors with names, edits appear for the other person at once, the viewer's tab says
  **Read-only** and cannot change anything (the server drops its updates).
- Go offline (DevTools > Network > Offline), edit, reload, come back online: the badge goes Offline (n changes),
  then Synced, and the edits reach everyone.
- Select the retro stickies, open **AI** in the dock on the right and click **Cluster**; then **Undo AI change** from
  another person's tab.
- **Diagram** turns a description into shapes and connectors; **Summary** lists themes and action items with links to
  the source notes; **Critique** pins review comments to a diagram's shapes; **Voice** turns speech into stickies.
- **Comments** (in the dock): pin a thread to an object, mention someone with `@`; they get a live notification.
- **History** (in the dock): named versions, a read-only preview, restore (a forward edit, so nobody's offline work is lost), and
  **Catch me up** for what changed since your last visit.
- **Session**: a guided retro with agenda, timer, private notes, reveal, AI grouping and votes.
- Follow a person, **Bring everyone** to your view, emoji reactions, PNG/SVG/PDF export, retro and user journey
  templates, the light/dark toggle.

## Feature status

| Area | Status | Notes |
|---|---|---|
| M1 Accounts, workspaces, boards, four roles on the server, share links | Done | Guests join a share link by name. Role changes and revoked links update or close live sockets at once. `npm run test:permissions` checks 13 kinds of person against every action. |
| M2 Infinite canvas, all object types, select/move/resize, per-user undo | Done | Own Canvas 2D renderer. Shapes, stickies, text, connectors (attached to objects), frames with children. Undo never touches other people's edits. |
| M3 CRDT sync, live cursors, many editors, offline merge | Done | Yjs + Hocuspocus. Tested with 6 browsers and 2 API writers for 30 s: everything converges, nothing lost. 10+ editors was not load-tested separately. |
| M4 Compaction, version history with restore, 2,000 objects < 2 s | Done | 1.3 s median load on a 2019 laptop (see Performance). |
| M5 Comments, threads, mentions, notifications | Done | Stored in Postgres, live over the socket. |
| M6 AI: cluster, text to diagram, summary with action items | Done | Async jobs with progress, Cancel and Retry. Results are one CRDT edit, undoable by everyone. Live with Groq; the Gemini provider is written but was not run with a real key. |
| Good to have: PNG, SVG, PDF export; retro and user journey templates; smooth panning | Done | |
| Bonus 1: critique my system design | Done | Findings become comment threads pinned to shapes; Apply fix is an undoable AI edit. Run live with Groq. |
| Bonus 2: voice to stickies | Done | Groq Whisper on the server. Run live. |
| Bonus 3: two server instances through Redis | Not done | Needs Docker for Redis and Postgres, which this machine does not have. |
| Extras: follow, bring everyone, reactions, guided session, catch me up, themes | Done | |
| Hosting: env config validated at startup, `/healthz`, `/readyz`, clean shutdown | Done | Deployed on Render + Neon with `render.yaml`. |
| Hosting: production `Dockerfile` and `ROLE=all/api/sync/worker` split | Not done | No Docker on the development machine to test an image. The server runs API + sync and the worker is its own process. |

## Run it locally

Requires **Node.js 22.12 or newer**. Nothing else: no Docker, no database install, no accounts, no API keys.

```sh
npm install
npm run dev      # server + worker + web app, all reloading on changes: open http://localhost:5173
npm start        # production build; web app, API and WebSockets on one port: http://localhost:4000
```

The first run creates `.env` from [`.env.example`](.env.example), which documents every setting, and generates the
secret the server and worker share. Without `DATABASE_URL` the database is [PGlite](https://pglite.dev) (Postgres
inside Node) in `./data`; set it to use a real Postgres. Without an AI key, a built-in deterministic **Demo AI**
answers so every AI feature works; its results are labelled "Demo AI, no key set". Add `GROQ_API_KEY` or
`GEMINI_API_KEY` to `.env` for a real model (free keys: [Groq](https://console.groq.com/keys),
[Google AI Studio](https://aistudio.google.com/apikey)).

| Command | What it does |
|---|---|
| `npm run dev` | Server (4000), worker and Vite web app (5173), each reloading on changes |
| `npm start` | Production build, then server and worker, all on port 4000 |
| `npm run share` | Temporary public HTTPS link through a Cloudflare quick tunnel (no account), plus the LAN address and a QR code |
| `npm run smoke -- <url>` | Checks a running Mirro from outside: health, web page, WebSocket, the whole test API contract, live sync between two clients, read-only viewers, parallel writes |
| `npm run seed:demo -- <url>` | Creates the four demo logins and the demo board |
| `npm run perf -- [url]` | Seeds 2,000 objects and measures load and pan frame times in a real browser (against `npm start`) |

### Test API (eval mode)

With `EVAL_MODE=true` (on in `.env.example` and on the live link), `POST /api/eval/session` creates a board with four
people and returns a token per role. The same tokens work for the REST API, the WebSocket and the browser
(`/board/<id>#token=…`).

```sh
curl -s -X POST https://mirro-kr8t.onrender.com/api/eval/session
# {"board_id":"…","owner_token":"…","editor_token":"…","commenter_token":"…","viewer_token":"…"}

curl -s -X POST https://mirro-kr8t.onrender.com/api/boards/<board_id>/objects \
  -H "Authorization: Bearer <editor_token>" -H "Content-Type: application/json" \
  -d '{"type":"sticky","x":10,"y":20,"w":120,"h":80,"text":"hello"}'
# {"id":"…"}

curl -s -X PATCH https://mirro-kr8t.onrender.com/api/boards/<board_id>/objects/<id> \
  -H "Authorization: Bearer <owner_token>" -H "Content-Type: application/json" -d '{"x":500}'

curl -s https://mirro-kr8t.onrender.com/api/boards/<board_id>/objects -H "Authorization: Bearer <viewer_token>"
```

401 missing or bad token, 403 a viewer or commenter tried to write, 404 unknown board or object, 400 invalid input.
A write is answered only after it is stored in Postgres, and the API edits the same live document the canvas shows.

## Deploying

The live link runs on Render's free web service with Neon's free Postgres; [`render.yaml`](render.yaml) describes it.

1. Neon: create a project (region near the Render region), open **Connect**, turn **Connection pooling off** (the
   migrations hold a session lock that a transaction pooler breaks) and copy the connection string.
2. Render: **New > Blueprint**, pick this repository, paste the Neon string as `DATABASE_URL` and an AI key as
   `GROQ_API_KEY`. Render generates `INTERNAL_SECRET`, builds with `npm ci && npm run build` and starts
   `node scripts/serve.mjs`, which runs the server and the worker in one container and passes shutdown signals to
   both.
3. Check it: `npm run smoke -- https://<your-service>.onrender.com`.

Render's own free Postgres is deleted after 30 days and a free web service's disk is wiped on every restart, so the
database lives on Neon. Nothing important is stored outside the database.

## Tests

```sh
npm test                  # unit tests (388)
npm run test:int          # integration: real database and server process (163 + 3 Postgres-only skipped on PGlite)
npm run test:permissions  # the permissions matrix, printed as tables
npm run test:e2e          # Playwright: 66 browser tests (Edge on Windows, Chromium in CI), demo AI forced
npm run typecheck
npm run lint              # Biome
```

The browser tests include six browsers editing at once for 30 seconds with nothing lost, offline edit and reload,
restore with one person offline, AI undo across three people (A clusters, B edits, C undoes), and a live mention
notification. CI runs lint, typecheck, unit tests, the integration tests on both PGlite and Postgres, the browser
tests, a smoke test against the production build, and a gitleaks scan of the whole history.

## Performance

`npm run perf` against a local production build, 2,000 objects, Edge headless, on an Intel i5-1035G1 laptop (4
cores, 8 GB, Windows 11) that was also running a second Mirro server and an editor:

| Measure | Result | Target |
|---|---|---|
| Load: navigation to the first complete draw, median of 3 cold loads | 1,325 ms (runs 2,875 / 1,194 / 1,325 ms) | < 2 s |
| Load: warm reload | 1,062 ms | |
| Panning with all 2,000 in view: frame time p50 / p95 | 16.7 / 17.1 ms | p95 < 20 ms |
| Panning zoomed in to 100%: frame time p50 / p95 | 16.7 / 17.2 ms | p95 < 20 ms |

An earlier run on the same laptop with nothing else running loaded in 590 ms (median). On the live link the free
instance has a tenth of a CPU: live sync between two people takes about 0.3 s there, against tens of milliseconds
locally.

## Known limits

- **Free hosting:** the live server sleeps after 15 quiet minutes and takes about a minute to wake. One instance only.
  Neon's free plan allows 100 compute hours a month, which is why nothing pings the server to keep it awake.
- **Two instances** (Redis pub/sub) and the `ROLE` split are not built, and there is no Dockerfile.
- **Simultaneous typing at the same spot** of one text may split a word between two people's letters. No character is
  ever lost; this is the normal limit of character-level text merging.
- **Vote limits** in a guided session are enforced by every client's typed operation, not by the server. An editor can
  change anything on the board anyway.
- **Eval mode is on** at the live link so the graders' API checks work: anyone can create a test board there. Test
  boards are deleted after 7 days and are exempt from rate limits.
- **Plain HTTP on a LAN address** (`http://192.168…`) is not a secure context: offline reload (service worker),
  clipboard and the microphone fall back or are unavailable there. Everything works over HTTPS and localhost.
- **AI providers** are free tiers with rate limits; when both fail, the job says why and offers Retry.
- **Bundle size:** the web app is one 683 kB script (212 kB gzipped), not split.
- **Windows Smart App Control** blocks very new unsigned native binaries; the toolchain is pinned to releases it allows
  (Vite 7, Vitest 4, Biome 2.6.5). It started blocking Biome itself late in the project; CI still lints.

## AI features and your data

The AI features send the text of the board, or of the selected objects, to a third-party model provider: **Groq** on
the live link (and **Google Gemini** when its key is set). Free tiers of these services may use the data they receive
to improve their products. Do not put anything confidential on a board when you use the AI. Without a key nothing
leaves the server: the built-in Demo AI answers. Board text is treated as untrusted input: it goes to the model inside
one delimited, escaped block, the model has no tools and returns data only, and the server checks that data against a
schema and creates every id and coordinate itself.

## AI usage log

Mirro was built with **Claude Code (Claude Opus 5.5)** as a pair programmer, one reviewed step at a time:

| Who | What |
|---|---|
| The developer | Wrote the build prompt and requirements; chose the stack and the step-by-step workflow; reviewed every step, ran the phase gates on their own machine (phone on mobile data through the tunnel, two roles and a phone editing together, live AI with a real key); created the repository, made every commit and push; created the Groq key, the Render and Neon accounts and entered all secrets; asked for the redesign, the colour systems and the floating panel dock, and reviewed each in screenshots. |
| Claude Code | Wrote most of the code, tests and scripts from that prompt, checking current library docs (Hocuspocus v4, Yjs, PGlite, Drizzle, Groq, Gemini) before using them; ran the tests and screenshots and fixed what they found; kept a build log of every step (what, why, files, how to verify, results); wrote these docs. |
| Claude Code, by phase | P0 skeleton and tunnel · P1 document model, sync server, durable log, test API · P2 canvas renderer, editor, undo, six-browser test · P3 accounts, roles, share links, permissions matrix · P4 compaction, versions, restore, offline · P5 AI jobs, worker, providers, AI undo · P6 comments · P7 critique and voice bonuses · P8 export, templates, follow, guided session, catch me up · redesign, colour systems and panel dock · deployment files and these docs. |

No secret was ever given to the AI: keys were checked only by length and prefix, and the gitleaks pre-commit hook and
CI scan stayed on throughout.

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md): system and sequence diagrams, the data model, conflict rules with a worked
example, how updates and snapshots are stored, how AI changes stay undoable for everyone, security, scaling and the
trade-offs.
