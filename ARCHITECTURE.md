# Mirro architecture

How Mirro is built and why. File paths are relative to the repository root. The rules every part follows are short:
one live Yjs document per board is the single source of truth for the canvas, the REST API and the AI; every change
to it goes through typed operations in `packages/shared`; a write is acknowledged only after it is in Postgres.

## System

```mermaid
flowchart LR
  subgraph Browser["Browser tab (one person)"]
    UI["React UI<br/>(Zustand: UI state only)"]
    Canvas["Canvas 2D renderer<br/>display list + R-tree"]
    Doc["Y.Doc replica"]
    IDB[("IndexedDB copy<br/>per user + board")]
    UI --- Canvas --- Doc --- IDB
  end

  subgraph Server["Server process (apps/server), one port"]
    Static["Static web app"]
    API["REST API (apps/api)<br/>Fastify + Zod"]
    Sync["Sync server (apps/sync)<br/>Hocuspocus v4: live Y.Docs"]
    Log["Update log<br/>group commit ~30 ms"]
    Internal["Internal API<br/>INTERNAL_SECRET"]
    API -->|typed operations| Sync
    Sync --> Log
  end

  Worker["AI worker (apps/worker)<br/>separate process"]
  DB[("Postgres<br/>(PGlite locally)")]
  LLM["Groq / Gemini<br/>(or built-in Demo AI)"]

  Browser -- "HTTPS: pages, REST" --> Static
  Browser -- "HTTPS" --> API
  Browser <-- "WSS /ws/sync: Yjs updates, presence,<br/>comments, notifications, AI progress" --> Sync
  Log --> DB
  API --> DB
  Worker <-- "HTTP: claim, heartbeat, submit" --> Internal
  Internal --> API
  Worker --> LLM
```

| Part | Responsibility | Main files |
|---|---|---|
| `packages/shared` | Document schema, typed operations, `can(role, action)`, display list, AI task logic, undo | `src/board/operations.ts`, `src/board/document.ts`, `src/permissions.ts`, `src/board/display-list.ts`, `src/ai/` |
| `apps/sync` | Hocuspocus server: token auth, read-only sockets, server-set presence, durable update log, compaction trigger, versions, live access checks | `src/sync-server.ts`, `src/update-log.ts` |
| `apps/api` | Accounts, workspaces, boards, members, share links, the section 1 object API, comments, AI jobs, versions, sessions | `src/*-routes.ts` |
| `packages/db` | Drizzle schema and migrations, one client for PGlite or Postgres, storage, compaction, access resolver | `src/schema.ts`, `src/client.ts`, `src/board-storage.ts`, `src/access.ts` |
| `apps/server` | Process entry: config (Zod), health, WebSocket upgrade and Origin check, static web app, internal API | `src/main.ts`, `src/app.ts`, `src/websocket.ts`, `src/internal.ts` |
| `apps/worker` | Claims AI jobs, calls the model, submits results; never opens the database | `src/jobs.ts`, `src/ai/providers.ts` |
| `apps/web` | React shell (top bar, floating panel dock, resizable side panel; light and dark themes from CSS tokens), own canvas renderer and editor, offline copy | `src/canvas/`, `src/editor/`, `src/board/`, `src/styles.css` |

**Why one port and one process for API and sync.** The REST API edits the same in-memory `Y.Doc` the sockets sync, so
GET always reads its own writes and open browsers see REST changes at once. One port also means one tunnel or one
hosted URL, relative URLs everywhere, and `ws`/`wss` derived from the page.

**Why the worker is separate and never opens the database.** Only one process may open a PGlite folder, and the AI is
slow and failure-prone work that should not share a process with live sync. The worker claims jobs, reports progress
and submits results over an internal HTTP API protected by a shared secret; the server does every database write.

## Sequence: a REST write is acknowledged only when it is durable

```mermaid
sequenceDiagram
  participant C as Client (REST)
  participant A as API route
  participant S as Sync server (live Y.Doc)
  participant L as Update log
  participant P as Postgres
  participant B as Browsers on the board

  C->>A: POST /api/boards/{id}/objects (Bearer token)
  A->>A: resolve role, can(role, 'board.edit'), Zod validation
  A->>S: withBoard(id): createObject() in one transaction, origin {source: 'api'}
  S-->>B: Yjs update over the socket (immediately)
  S->>L: queue the update (synchronously, from the update event)
  Note over L: updates of all sources for this board are merged for ~30 ms
  L->>P: one INSERT into board_updates
  P-->>L: committed
  L-->>A: stored(id) resolves
  A-->>C: 200 {"id": "..."}
```

If the insert fails, the route answers 503 instead of acknowledging; the update stays queued and is retried. A test
kills the server with SIGKILL right after a response and finds the write after restart
(`apps/server/src/server.int.test.ts`).

## Sequence: an AI change

```mermaid
sequenceDiagram
  participant U as Requester's browser
  participant A as API + sync server
  participant P as Postgres
  participant W as Worker
  participant M as Model provider
  participant O as Other browsers

  U->>A: POST /api/boards/{id}/ai/jobs {kind: cluster, input: {objectIds}}
  A->>P: insert ai_jobs (queued)
  W->>A: claim (internal API)
  A->>P: SELECT ... FOR UPDATE SKIP LOCKED, set lease
  A-->>W: job + board text as aliases (s1, s2...) in one delimited block
  A-->>U: progress over the board's socket (and to O)
  W->>M: prompt (no tools, JSON only)
  M-->>W: labels and alias groups
  W->>A: submit result (heartbeats keep the lease meanwhile)
  A->>A: Zod check, re-check requester's role, save a version
  A->>A: make every id and coordinate, then apply objects and aiBatches[jobId] in ONE transaction
  A->>P: stored before the job is marked done
  A-->>U: Yjs update + "done"
  A-->>O: same update: everyone sees the frames
```

The batch id is the job id, so a retried or crashed apply can never apply twice.

## Data model

### The board document (one `Y.Doc` per board)

| Key | Type | Contents |
|---|---|---|
| `objects` | `Y.Map<id, Y.Map>` | One map per object with fields `type, x, y, w, h, text (Y.Text), color, z, parentId, from, to, createdBy, locked` |
| `aiBatches` | `Y.Map<batchId, record>` | Per AI change: who asked, the task, the objects it created, and before/after values of every field it changed |
| `meta` | `Y.Map` | Schema version and guided-session state (agenda, timer, phase) |
| `votes` | `Y.Map` | One key per user and object, so counts are derived and concurrent votes are never lost |

Types: `sticky, rect, ellipse, text, connector, frame`. `z` is a fractional index with a client suffix for ties
(never an array position). Connectors store object ids in `from`/`to`; their geometry is computed while drawing, and a
deleted endpoint is drawn from its last known point. A frame's children have `parentId`; moving the frame moves them in
the same transaction, and parent cycles are refused. Schema and operations: `packages/shared/src/board/`.

### Postgres tables (`packages/db/src/schema.ts`)

| Table | Purpose |
|---|---|
| `board_updates (id, board_id, update, created_at)` | Append-only log of Yjs updates, one row per ~30 ms batch |
| `board_snapshots (board_id, state, updated_at)` | Latest compacted document state |
| `board_versions (id, board_id, name, kind, state, created_by, created_at)` | History: automatic, named, pre-restore, pre-AI, on leave |
| `users`, `access_tokens` | Accounts (scrypt password hashes) and tokens (sessions, guests, eval), stored as SHA-256 hashes |
| `workspaces`, `workspace_members`, `boards`, `board_members` | Ownership and roles |
| `share_links` | Hashed random token, role (viewer, commenter, editor), optional expiry |
| `comment_threads`, `comments`, `notifications` | Comments and mentions (not in the Y.Doc) |
| `ai_jobs`, `ai_job_audio` | AI job queue with state, lease and progress; voice recordings until transcribed |
| `session_notes` | Private notes of a guided session, readable only by their author until the reveal |
| `board_visits` | When each person last left a board, for "Catch me up" |

Comments live in Postgres because commenters have a read-only socket and could never write to the document; every
comment change is broadcast over the board's socket, so they are just as live. Private session notes are rows for the
same reason: anything in the Y.Doc reaches every tab.

## Conflict rules, with a worked example

Every change is a Yjs transaction of field-level writes. Nothing ever replaces an object's map or the `objects` map, so
Yjs merges at the level of single fields and characters:

1. Different fields of one object are different map keys: both writes survive.
2. Two concurrent writes to the same field: Yjs orders them by the writers' client ids, identically on every replica,
   so every replica keeps the same single value. No custom conflict code.
3. Text is a `Y.Text`: insertions and deletions merge character by character.
4. Delete beats a concurrent edit: deleting removes the object's entry from `objects`, so an edit made at the same time
   lands in a map that is no longer part of the board.

**Example.** A sticky `n1` is `{x: 100, y: 100, color: yellow, text: "Ship it"}`. Three people are offline or editing at
the same moment:

| Person | Change |
|---|---|
| Asha | drags `n1` to `x: 300, y: 140` |
| Ben | changes the text to "Ship it Friday" (inserts " Friday" at the end) and sets `color: green` |
| Chen | sets `color: red` and inserts "Please " at the start of the text |

After all updates are exchanged, in any order, every replica holds `x: 300, y: 140` (only Asha wrote those fields),
text "Please Ship it Friday" (both insertions kept, each at its anchor), and one colour, green or red, the same on
every replica (rule 2). If Dana had deleted `n1` at the same time, `n1` is gone on every replica and the three edits
are dropped with it (rule 4).

A seeded test applies random operations from four replicas in random orders with duplicates and checks every replica
ends identical (`packages/shared/src/board/convergence.test.ts`). `e2e/six-browsers.spec.ts` runs six browsers and two
REST writers for 30 seconds and checks nothing is lost.

**Undo.** Each tab's `Y.UndoManager` tracks only that tab's own origin, so undo never reverts someone else's edit, and
Yjs never overwrites a field someone changed later. A drag sends at most about 20 updates a second and is one undo step
(`startUndoGroup`); every other discrete action is its own step (`asOneUndoStep`); only typing and held arrow keys
merge (`packages/shared/src/board/undo.ts`, `apps/web/src/editor/history.ts`).

## Storage: updates and snapshots

- **Write path.** Every update from any source (socket, REST, AI, restore) is queued synchronously from the document's
  update event and merged per board into one `board_updates` row about every 30 ms (`apps/sync/src/update-log.ts`).
  REST and AI acknowledgements wait for that insert (`sync.stored(id)`).
- **Load.** The latest snapshot, then the remaining update rows applied on top (applying an update twice is harmless in
  Yjs; losing one is not).
- **Compaction** after about 200 new rows or when the last person leaves (`compactBoard` in
  `packages/db/src/board-storage.ts`), in one transaction: take a transaction-scoped advisory lock for the board, read
  the snapshot and the rows, merge, write the new snapshot, and delete **exactly the row ids that were read**. Never
  `id <= max`: with Postgres a concurrent insert can take a lower id and commit later, and deleting by range would lose
  it (a Postgres-only test holds such an insert open during compaction).
- **Versions** every 10 minutes while a board is changing, when someone leaves a board that changed, before every AI
  edit and restore, and by name. The latest 50 automatic versions are kept. Preview is read-only.
- **Restore** is a forward edit: save the current state as a version, diff the old state against the live document and
  apply the differences in one transaction. The binary document is never swapped, because a client reconnecting with
  the old history would merge the old content back. `e2e/restore.spec.ts` restores with one person offline; their
  additions survive.
- **Shutdown** (SIGTERM) flushes queued updates before exit.
- **Offline.** Each tab keeps a `y-indexeddb` copy keyed by user and board, so a viewer's tab never picks up an editor's
  unsent edits. Reconnecting exchanges state vectors and merges. If someone lost edit access while offline, the server
  refuses their changes and the page offers a download of their copy.

## How an AI change stays undoable for everyone

`Y.UndoManager` only undoes its own user's origins, so it cannot undo a change the server made. Instead every AI change
writes an `aiBatches` record in the same transaction as its objects: the ids it created and, for each field it changed,
the value before and after. **Undo AI change** (any editor, `undoAiBatch` in `packages/shared/src/ai/undo.ts`) runs in
the clicking person's browser as one transaction that syncs like any edit and still works after a reload:

- a field goes back only if it still holds the AI's value, so later human edits survive;
- an object the AI created is removed only if nobody edited its text; anything people put inside an AI frame stays and
  is re-parented;
- the batch is marked undone in the same transaction, so a second click does nothing, and two clicks at the same
  moment write the same values and converge.

For the requester, AI batches are also ordered into their own Ctrl+Z history (`apps/web/src/editor/history.ts`).
`e2e/ai-undo.spec.ts`: A clusters, B edits a clustered note, C undoes; three browsers end identical with B's edit kept.

## Security

- **One permission function.** `can(role, action)` in `packages/shared` is used by the API, the sync server and the
  worker path. A person's board role is the higher of a direct or share-link membership and what the workspace gives,
  resolved in one query (`boardAccessOf`, `packages/db/src/access.ts`). `npm run test:permissions` checks 13 kinds of
  person against every action and a live socket.
- **Read-only sockets.** Viewer and commenter connections are read-only; the server drops their document updates even
  from a modified client (a test sends a hand-built Yjs update as a viewer). Presence identity (id, name, colour) is set
  by the server, so nobody can impersonate someone else.
- **Live access changes.** A role change or revoked link re-checks every live connection on the board at once and
  closes or downgrades it; the role is checked again on every reconnect; expiring links are swept every 30 s.
- **Accounts and tokens.** scrypt password hashes; 30-day sessions in an HttpOnly, SameSite=Lax cookie, Secure over
  HTTPS; tokens stored only as SHA-256 hashes. Only eval and share-link tokens are accepted from a URL; they go to the
  tab's `sessionStorage` and are stripped from the address bar. Eval tokens are scoped to one board and deleted after 7
  days.
- **Web.** The WebSocket Origin must match the page's own host (or `ALLOWED_ORIGINS`); API writes from another site's
  Origin are refused; rate limits per IP and per email (eval tokens exempt, as section 1 requires); tokens redacted
  from logs; comment text rendered as text, never HTML.
- **AI.** Board text is untrusted: it goes to the model inside one delimited, JSON-escaped block (with `<` escaped), the
  model has no tools and must return data matching a strict schema, ids are aliases (s1, o1), and the server creates
  every id and coordinate. Owners and dates in summaries are kept only if a source note says them.
- **Secrets.** All configuration comes from environment variables validated with Zod at startup. A gitleaks pre-commit
  hook and a CI scan of the full history guard against committed secrets.

## Scaling

Today one server process holds each board's live document in memory and one worker runs the AI, which is enough for a
team-sized deployment (the six-browser test, 2,000-object boards). The design leaves the next steps open:

- **Two or more instances** (not built): Hocuspocus's Redis extension exchanges updates between instances holding the
  same board, and each instance appends to Postgres. A new instance must subscribe first, then load, then sync with
  peers so no update falls in a gap. Cursor messages would be throttled. AI jobs are already claimed with
  `FOR UPDATE SKIP LOCKED`, so several workers never take the same job, and migrations already take an advisory lock so
  instances can start together.
- **Database.** The append-only log plus compaction keeps rows per board small; snapshots are one row per board.
- **Client.** The renderer culls with an R-tree, caches wrapped text and a scene image for panning, and simplifies at
  far zoom; objects and cursors never enter React state, so a remote edit updates one display item.

## Trade-offs and rejected options

| Choice | Rejected | Why |
|---|---|---|
| Yjs + Hocuspocus | Automerge; a custom OT server | Mature map/text CRDT, auth hooks, read-only connections and a Redis extension out of the box |
| Own Canvas 2D renderer | tldraw SDK; SVG/DOM objects | tldraw needs a production licence key; DOM nodes do not scale to 2,000 objects at 60 fps |
| One live document for canvas, REST and AI | Separate REST storage | They can never disagree, and GET reads its own writes |
| Field-level writes, fractional `z` | Replacing object maps; array order | Replacing maps loses concurrent edits; array positions conflict |
| Group commit (~30 ms) and ack after insert | Ack on receive; one insert per update | Durable acks without one round trip per keystroke |
| Delete exactly the rows read | `DELETE ... WHERE id <= max` | A concurrent lower id committed later would be lost |
| Restore as a forward diff | Swapping the binary document | Reconnecting clients would merge the old content back |
| AI undo through `aiBatches` | `Y.UndoManager` | It only tracks its own origin; the batch record protects later human edits |
| Comments and private notes in Postgres | In the Y.Doc | Commenters cannot write to the document; anything in it reaches every tab |
| Realtime over the WebSocket only | Server-Sent Events | Cloudflare quick tunnels do not support SSE |
| Worker over internal HTTP | Worker opening the database | PGlite is single-process; keeps the worker a separate service |
| PGlite locally, Postgres hosted, same migrations | SQLite locally | Nothing to install, and no rewrite when hosting |
| Render free web service + Neon Postgres | Vercel; Render's own Postgres | Vercel functions cannot hold WebSockets or run a worker; Render's free Postgres is deleted after 30 days |
| No keep-alive pinger on the free host | Pinging every few minutes | An always-on server keeps Neon's compute awake past its free monthly hours |
| Vote limits in the typed operation | A server-side vote check | An editor can already change anything on the board; not worth the extra path |
