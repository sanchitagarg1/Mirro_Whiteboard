# Mirro

A realtime collaborative whiteboard with an AI facilitator. Several people draw, write and comment on one infinite
canvas at the same time, offline edits merge when they reconnect, and the AI clusters sticky notes, draws diagrams
from a prompt, summarises the board, reviews a system design and turns speech into stickies. Every AI change is a
normal edit that everyone sees and anyone can undo.

> ## Live link
>
> **https://mirro-kr8t.onrender.com**
>
> The AI on the live link is **Groq** (`openai/gpt-oss-120b`, speech with Whisper). Free hosting: after 15 quiet
> minutes the first visit takes about a minute while the server wakes.

## Screenshots

Taken on the live link.

| Two people on one board: live cursor, selection, comment pin | AI: cluster stickies into themed frames |
|---|---|
| ![A clustered retro board with an AI summary frame, the editor's live cursor and selection, and a comment pin](screenshots/board.png) | ![Nine stickies grouped by Groq into labelled frames, with Undo AI change in the panel and the toast](screenshots/ai-cluster.png) |
| **AI: draw a diagram from a prompt** | **AI: summary with themes, decisions and action items** |
| ![A ride-sharing architecture drawn from a one-line prompt: boxes, groups and labelled connectors](screenshots/ai-diagram.png) | ![The summary frame on the board and in the panel, each theme linked to its source stickies](screenshots/ai-summary.png) |
| **AI: design review (Bonus 1), findings as comments with Apply fix** | **Comments: threads on objects, @mentions, live notifications** |
| ![Review findings pinned to the diagram's shapes; a high-severity single point of failure with an Apply fix button](screenshots/ai-critique.png) | ![A thread on a sticky: the owner mentions the editor, the editor replies](screenshots/comments.png) |
| **Version history: named versions, preview, restore** | **`/test`: a four-person test board without accounts** |
| ![The version history panel with automatic and named versions and a read-only preview](screenshots/history.png) | ![The test page with a link and QR code for each role](screenshots/test-page.png) |

## Test logins

Four accounts, one per role, share a seeded demo board. Log in at the live link, then open
**https://mirro-kr8t.onrender.com/board/sp8lkqj2qdqx2fuRMTH0C** (it is also listed on the start page under **Shared
with you**; the owner finds it in **Demo's workspace**).

| Role | Email | Password | Can |
|---|---|---|---|
| Owner | `owner@demo.mirro.example` | `mirro-demo-2026` | Everything, including members, share links, restore |
| Editor | `editor@demo.mirro.example` | `mirro-demo-2026` | Edit the board, comment, use the AI |
| Commenter | `commenter@demo.mirro.example` | `mirro-demo-2026` | See the board, comment and mention people |
| Viewer | `viewer@demo.mirro.example` | `mirro-demo-2026` | See the board, read-only |

Use a separate browser or private window for each person (tabs of one browser share the sign-in). If the board says
**Board not found**, the browser is signed in to an account without access: click **Sign in with another account**.

**Without accounts:** open [`/test`](https://mirro-kr8t.onrender.com/test) and click **Create a 4-user test board**.
Each role gets an **Open in new tab** button, a link and a QR code for phones; every tab is a separate person.

## Feature status

| Feature | What is built |
|---|---|
| Accounts, workspaces, roles (M1) | Owner, editor, commenter, viewer enforced on the server for the API, the WebSocket and the AI. Share links, guests who join by name. Role changes and revoked links take effect on open sockets at once. |
| Infinite canvas (M2) | Own Canvas 2D renderer: stickies, rectangles, ellipses, text, connectors attached to objects, frames with children. Select, move, resize, align, minimap, per-person undo that never touches other people's edits. |
| Realtime sync and presence (M3) | Yjs CRDT over Hocuspocus. Live cursors and selections with names. Tested with six browsers and two API writers editing for 30 s: all converge, nothing lost. |
| Offline and reconnect (M3) | Edits made offline are kept on the device, survive a reload, and merge when the connection returns. |
| Version history and performance (M4) | Compaction into snapshots, automatic and named versions, read-only preview, restore as a forward edit. 2,000 objects load in 1.3 s. |
| Comments (M5) | Threads pinned to objects, @mentions with autocomplete, live notifications, resolve. |
| AI facilitator (M6) | Cluster stickies, draw a diagram from a prompt, summarise with action items. Background jobs with progress, Cancel and Retry; each result is one edit that syncs to everyone and that anyone can undo. |
| Bonus 1: design review | Findings posted as comment threads on the shapes they concern, with severity; **Apply fix** adds the component as an undoable AI edit. |
| Bonus 2: voice to stickies | Record in the browser, transcribed on the server (Groq Whisper), ideas previewed and edited before they become stickies. |
| Export and templates | PNG, SVG and PDF export; retro and user journey templates. |
| Extras | Follow a person, bring everyone to your view, emoji reactions, a guided retro session with timer and votes, "catch me up", light and dark themes. |
| Hosting | Config validated at startup, `/healthz` and `/readyz`, clean shutdown; deployed on Render with Neon Postgres. |

Not built: Bonus 3 (two server instances through Redis) and a production Dockerfile.

## Setup

Requires **Node.js 22.12 or newer**. No Docker, database, accounts or API keys are needed.

```sh
npm install
npm run dev      # server + AI worker + web app, all reloading: http://localhost:5173
npm start        # production build: web app, API and WebSockets on one port: http://localhost:4000
```

| Command | What it does |
|---|---|
| `npm run share` | A temporary public HTTPS link (Cloudflare quick tunnel), the LAN address and a QR code |
| `npm run smoke -- <url>` | Checks a running Mirro: health, the test API contract, live sync, read-only viewers, parallel writes |
| `npm run seed:demo -- <url>` | Creates the four demo logins and the demo board |
| `npm run perf -- [url]` | Seeds 2,000 objects and measures load and pan frame times (against `npm start`) |

### Environment: [`.env.example`](.env.example)

The first run copies `.env.example` to `.env` and generates `INTERNAL_SECRET`. Every value has a working default.

| Variable | Purpose |
|---|---|
| `GROQ_API_KEY` | Groq key for the AI features and voice transcription ([free key](https://console.groq.com/keys)) |
| `GEMINI_API_KEY` | Optional Google Gemini key; `AI_PROVIDER=auto` uses whichever keys are set |
| `DATABASE_URL` | Postgres connection string. Unset: [PGlite](https://pglite.dev) (Postgres inside Node) in `./data` |
| `EVAL_MODE` | `true` enables the test API below and the `/test` page |
| `INTERNAL_SECRET` | Shared by the server and the AI worker; generated on first run |
| `PORT`, `HOST`, `TRUST_PROXY`, `LOG_LEVEL` | Server settings |

Without an AI key a built-in sample AI answers, labelled as such, so every feature can be tried with no key.

### Test API (eval mode)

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
The same tokens open the board in a browser (`/board/<id>#token=…`) and work on the WebSocket. A write is answered
only once it is stored in Postgres, and the API edits the same live document the canvas shows.

## Tests

```sh
npm test                  # unit tests (388)
npm run test:int          # integration: real database and server process (163)
npm run test:permissions  # every role against every action, printed as tables
npm run test:e2e          # Playwright: 69 browser tests
npm run typecheck
npm run lint
```

The browser tests include six browsers editing at once for 30 seconds with nothing lost, offline edits and reload,
restore while someone is offline, AI undo across three people, and live mention notifications. CI runs all of these,
the integration tests on both PGlite and Postgres, a smoke test of the production build and a gitleaks scan of the
whole history.

## Performance

`npm run perf`, 2,000 objects, production build, Edge, on an Intel i5-1035G1 laptop (4 cores, 8 GB, Windows 11):

| Measure | Result | Target |
|---|---|---|
| Load: navigation to the first complete draw (median of 3 cold loads) | 1,325 ms | < 2 s |
| Panning with all 2,000 objects in view: frame time p50 / p95 | 16.7 / 17.1 ms | p95 < 20 ms |
| Panning at 100% zoom: frame time p50 / p95 | 16.7 / 17.2 ms | p95 < 20 ms |

## Deploying

The live link runs on Render's free web service with Neon's free Postgres, described by [`render.yaml`](render.yaml):
in Neon, copy a connection string with pooling off; in Render, **New > Blueprint**, pick this repository and enter
`DATABASE_URL` and `GROQ_API_KEY`. Render generates `INTERNAL_SECRET`, builds with `npm ci && npm run build` and runs
`node scripts/serve.mjs` (server and AI worker in one container). Check it with `npm run smoke -- <url>`.

## AI features and your data

The AI features send the text of the board, or of the selected objects, to a third-party model provider (**Groq** on
the live link, Google Gemini if its key is set). Free tiers of these services may use the data they receive to
improve their products, so do not put confidential content on a board when you use the AI. Board text is treated as
untrusted input: it reaches the model inside one delimited block, the model has no tools and returns data only, and
the server validates that data and creates every id and coordinate itself.

## AI usage log

Mirro was built with **Claude Code (Claude Opus 5.5)** as a pair programmer, one reviewed step at a time:

| Who | What |
|---|---|
| The developer | Wrote the build prompt and requirements; chose the stack and the step-by-step workflow; reviewed every step, ran the phase gates on their own machine (phone on mobile data through the tunnel, two roles and a phone editing together, live AI with a real key); created the repository, made every commit and push; created the Groq key, the Render and Neon accounts and entered all secrets; asked for the redesign, the colour system and the floating panel dock, and reviewed each in screenshots. |
| Claude Code | Wrote most of the code, tests and scripts from that prompt, checking current library docs (Hocuspocus v4, Yjs, PGlite, Drizzle, Groq, Gemini) before using them; ran the tests and screenshots and fixed what they found; kept a build log of every step (what, why, files, how to verify, results); wrote these docs. |
| Claude Code, by phase | P0 skeleton and tunnel · P1 document model, sync server, durable log, test API · P2 canvas renderer, editor, undo, six-browser test · P3 accounts, roles, share links, permissions matrix · P4 compaction, versions, restore, offline · P5 AI jobs, worker, providers, AI undo · P6 comments · P7 design review and voice bonuses · P8 export, templates, follow, guided session, catch me up · redesign and panel dock · deployment, CI fixes and these docs. |

No secret was ever given to the AI: keys were checked only by length and prefix, and the gitleaks pre-commit hook and
CI scan stayed on throughout.

## Architecture

[ARCHITECTURE.md](ARCHITECTURE.md) has the system and sequence diagrams, the data model and the trade-offs, and
answers the walkthrough questions:
[how a conflict resolves](ARCHITECTURE.md#conflict-rules-with-a-worked-example),
[how updates and snapshots are stored](ARCHITECTURE.md#storage-updates-and-snapshots) and
[how an AI change stays undoable for everyone](ARCHITECTURE.md#how-an-ai-change-stays-undoable-for-everyone).
