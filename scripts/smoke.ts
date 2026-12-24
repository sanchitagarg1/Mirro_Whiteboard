// npm run smoke -- <url> [--wait <seconds>]
//
// Checks a running Mirro from the outside, the way the automated tests and browsers will: health, the web page,
// the WebSocket echo, the whole section 1 contract, live sync between two clients in both directions, read-only
// sockets, and parallel writes. Works against localhost, a LAN address, the tunnel URL, and later the hosted link.
// Exit code 0 only when every check passes. The server needs EVAL_MODE=true (the .env.example default).
//
// TypeScript run with tsx, so the live-sync checks use the same typed document operations as the browser.

import { HocuspocusProvider } from '@hocuspocus/provider';
import { createObject, getObject } from '@mirro/shared';
import WebSocket from 'ws';
import * as Y from 'yjs';

const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith('--'));
const waitIndex = args.indexOf('--wait');
const waitSeconds = waitIndex >= 0 ? Number(args[waitIndex + 1]) : 0;
if (!target) {
  console.error('Usage: npm run smoke -- <url> [--wait <seconds>]\nExample: npm run smoke -- http://localhost:4000');
  process.exit(2);
}

const base = new URL(target).origin;
const wsBase = base.replace(/^http/, 'ws');
const TIMEOUT_MS = 15_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- reporting -------------------------------------------------------------------------------------------------

let failures = 0;
let skipped = 0;
class Skip extends Error {}

async function check(name: string, run: () => Promise<unknown>): Promise<void> {
  const started = performance.now();
  try {
    const detail = await run();
    const note = typeof detail === 'string' ? `  ${detail}` : '';
    console.log(`  ✓ ${name} (${Math.round(performance.now() - started)} ms)${note}`);
  } catch (error) {
    if (error instanceof Skip) {
      skipped += 1;
      console.log(`  - ${name}: skipped, ${error.message}`);
    } else {
      failures += 1;
      console.log(`  ✗ ${name}: ${(error as Error).message}`);
    }
  }
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitUntil(test: () => boolean | Promise<boolean>, what: string, timeoutMs = TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await test()) return;
    await sleep(25);
  }
  throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
}

// --- HTTP ----------------------------------------------------------------------------------------------------------

interface Reply {
  status: number;
  json: Record<string, unknown> | undefined;
}

async function http(method: string, path: string, options: { token?: string; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined || options.raw !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await response.text();
  let json: Record<string, unknown> | undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, json } satisfies Reply;
}

/** The `objects` array of a GET reply, or a clear failure if the reply is not the expected shape. */
function objectsIn(reply: Reply): Array<Record<string, unknown>> {
  const list = reply.json?.objects;
  expect(
    Array.isArray(list),
    `GET objects: expected {"objects": [...]}, got HTTP ${reply.status} ${JSON.stringify(reply.json)}`,
  );
  return list as Array<Record<string, unknown>>;
}

function expectStatus(reply: Reply, status: number, what: string): void {
  expect(
    reply.status === status,
    `${what}: expected HTTP ${status}, got ${reply.status} ${JSON.stringify(reply.json)}`,
  );
}

// --- live clients ------------------------------------------------------------------------------------------------

const openClients: HocuspocusProvider[] = [];

/** A browser-like client: the Hocuspocus provider over a real WebSocket, through the same address. */
async function connectClient(boardId: string, token: string) {
  const document = new Y.Doc();
  let failure: string | undefined;
  const provider = new HocuspocusProvider({
    url: `${wsBase}/ws/sync`,
    name: boardId,
    token,
    document,
    WebSocketPolyfill: WebSocket,
    onAuthenticationFailed: ({ reason }) => {
      failure = reason;
    },
  });
  openClients.push(provider);
  await waitUntil(() => provider.isSynced || failure !== undefined, 'the client to sync');
  expect(failure === undefined, `the server refused the client: ${failure}`);
  return document;
}

// --- the checks ------------------------------------------------------------------------------------------------

console.log(`Smoke test against ${base}`);

if (waitSeconds > 0) {
  try {
    await waitUntil(
      async () => {
        try {
          return (await http('GET', '/healthz')).status === 200;
        } catch {
          return false;
        }
      },
      `${base}/healthz`,
      waitSeconds * 1000,
    );
  } catch (error) {
    console.log(`  ✗ ${(error as Error).message}`);
    process.exit(1);
  }
}

console.log('Server');
await check('GET /healthz', async () => {
  const reply = await http('GET', '/healthz');
  expectStatus(reply, 200, '/healthz');
});
await check('GET /readyz (database reachable)', async () => {
  const reply = await http('GET', '/readyz');
  expectStatus(reply, 200, '/readyz');
  return `database: ${reply.json?.database}`;
});
await check('GET / serves the web app', async () => {
  const response = await fetch(`${base}/`, {
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const html = await response.text();
  expect(response.status === 200, `HTTP ${response.status}${response.status === 503 ? ' (web app not built?)' : ''}`);
  expect(html.includes('id="root"'), 'the response is not the Mirro page');
});
await check('WebSocket echo through the same address', async () => {
  const ws = new WebSocket(`${wsBase}/ws/echo`, { origin: base, handshakeTimeout: TIMEOUT_MS });
  const ping = JSON.stringify({ type: 'ping', id: 1, sentAt: Date.now() });
  const started = await new Promise<number>((resolve, reject) => {
    ws.once('open', () => {
      ws.send(ping);
      resolve(performance.now());
    });
    ws.once('unexpected-response', (_request, response) =>
      reject(new Error(`upgrade refused: HTTP ${response.statusCode}`)),
    );
    ws.once('error', reject);
  });
  const echoed = await new Promise<string>((resolve) => ws.once('message', (data) => resolve(data.toString())));
  ws.close();
  expect(echoed === ping, 'the echo did not match');
  return `round trip ${Math.round(performance.now() - started)} ms`;
});

console.log('Section 1 contract');
interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}
let session: Session | undefined;
const needSession = () => {
  if (!session) throw new Skip('no eval session (see the failure above)');
  return session;
};
const objects = (boardId: string) => `/api/boards/${boardId}/objects`;
const sticky = { type: 'sticky', x: 10, y: 20, w: 120, h: 80, text: 'smoke' };

await check('POST /api/eval/session returns exactly board_id and four tokens', async () => {
  const reply = await http('POST', '/api/eval/session');
  expect(reply.status !== 404, 'HTTP 404: EVAL_MODE is off on this server (set EVAL_MODE=true in .env)');
  expectStatus(reply, 200, 'session');
  const keys = Object.keys(reply.json ?? {})
    .sort()
    .join(',');
  expect(keys === 'board_id,commenter_token,editor_token,owner_token,viewer_token', `unexpected keys: ${keys}`);
  session = reply.json as unknown as Session;
});

let createdId: string | undefined;
await check('401 without a token, 404 for an unknown board', async () => {
  const s = needSession();
  expectStatus(await http('GET', objects(s.board_id)), 401, 'GET without a token');
  expectStatus(
    await http('GET', objects(s.board_id), { token: 'mev_not-a-valid-token-at-all' }),
    401,
    'GET with a bad token',
  );
  expectStatus(await http('GET', objects('no-such-board'), { token: s.owner_token }), 404, 'GET of an unknown board');
});
await check('owner POST returns exactly {"id"}; viewer and commenter POST get 403', async () => {
  const s = needSession();
  const reply = await http('POST', objects(s.board_id), { token: s.owner_token, body: sticky });
  expectStatus(reply, 200, 'owner POST');
  expect(Object.keys(reply.json ?? {}).join(',') === 'id', `unexpected body ${JSON.stringify(reply.json)}`);
  createdId = reply.json?.id as string;
  expectStatus(await http('POST', objects(s.board_id), { token: s.viewer_token, body: sticky }), 403, 'viewer POST');
  expectStatus(
    await http('POST', objects(s.board_id), { token: s.commenter_token, body: sticky }),
    403,
    'commenter POST',
  );
});
await check('400 for invalid input (unknown type, Infinity, malformed JSON)', async () => {
  const s = needSession();
  const token = s.editor_token;
  expectStatus(
    await http('POST', objects(s.board_id), { token, body: { ...sticky, type: 'hexagon' } }),
    400,
    'unknown type',
  );
  const infinite = '{"type":"sticky","x":1e400,"y":0,"w":1,"h":1,"text":""}';
  expectStatus(await http('POST', objects(s.board_id), { token, raw: infinite }), 400, 'Infinity');
  expectStatus(await http('POST', objects(s.board_id), { token, raw: '{"type":' }), 400, 'malformed JSON');
});
await check('PATCH changes only the fields sent; GET reads the write back', async () => {
  const s = needSession();
  if (!createdId) throw new Skip('no object was created');
  const reply = await http('PATCH', `${objects(s.board_id)}/${createdId}`, { token: s.editor_token, body: { x: 500 } });
  expectStatus(reply, 200, 'PATCH');
  const list = await http('GET', objects(s.board_id), { token: s.viewer_token });
  const object = objectsIn(list).find((item) => item.id === createdId);
  expect(
    object?.x === 500 && object?.y === 20 && object?.text === 'smoke',
    `unexpected object ${JSON.stringify(object)}`,
  );
});
await check('PATCH rejects an id change (400) and an unknown object (404); viewers get 403', async () => {
  const s = needSession();
  if (!createdId) throw new Skip('no object was created');
  const path = `${objects(s.board_id)}/${createdId}`;
  expectStatus(await http('PATCH', path, { token: s.owner_token, body: { id: 'other' } }), 400, 'id change');
  expectStatus(
    await http('PATCH', `${objects(s.board_id)}/nope`, { token: s.owner_token, body: { x: 1 } }),
    404,
    'unknown object',
  );
  expectStatus(await http('PATCH', path, { token: s.viewer_token, body: { x: 1 } }), 403, 'viewer PATCH');
});
await check('25 parallel POSTs from two writers all land', async () => {
  const s = needSession();
  const tokens = [s.owner_token, s.editor_token] as const;
  const replies = await Promise.all(
    Array.from({ length: 25 }, (_, index) =>
      http('POST', objects(s.board_id), { token: tokens[index % 2], body: { ...sticky, x: index, text: `p${index}` } }),
    ),
  );
  expect(
    replies.every((reply) => reply.status === 200),
    `statuses: ${replies.map((reply) => reply.status).join(',')}`,
  );
  const ids = new Set(replies.map((reply) => reply.json?.id));
  const list = await http('GET', objects(s.board_id), { token: s.viewer_token });
  const present = objectsIn(list).filter((object) => ids.has(object.id)).length;
  expect(ids.size === 25 && present === 25, `${ids.size} distinct ids, ${present} present after the writes`);
});

console.log('Live sync over /ws/sync');
await check('the same tokens open live connections (editor and owner)', async () => {
  const s = needSession();
  await connectClient(s.board_id, s.editor_token);
});
await check('two clients see REST writes and each other’s writes, live', async () => {
  const s = needSession();
  const alice = await connectClient(s.board_id, s.editor_token);
  const bob = await connectClient(s.board_id, s.owner_token);

  let started = performance.now();
  const viaRest = await http('POST', objects(s.board_id), {
    token: s.owner_token,
    body: { ...sticky, text: 'from REST' },
  });
  expectStatus(viaRest, 200, 'POST');
  const restId = viaRest.json?.id as string;
  await waitUntil(
    () => getObject(alice, restId) !== undefined && getObject(bob, restId) !== undefined,
    'both clients to see the REST write',
  );
  const restMs = Math.round(performance.now() - started);

  started = performance.now();
  const id = createObject(
    alice,
    { type: 'rect', x: 1, y: 1, w: 50, h: 50, text: 'from a client' },
    { origin: 'smoke' },
  );
  await waitUntil(() => getObject(bob, id) !== undefined, 'the second client to see the first client’s write');
  const clientMs = Math.round(performance.now() - started);
  await waitUntil(async () => {
    const list = await http('GET', objects(s.board_id), { token: s.viewer_token });
    return objectsIn(list).some((object) => object.id === id);
  }, 'GET to show the client’s write');
  return `REST -> both clients ${restMs} ms, client -> client ${clientMs} ms`;
});
await check('a viewer’s socket is read-only: its edits never reach the server', async () => {
  const s = needSession();
  const viewer = await connectClient(s.board_id, s.viewer_token);
  const id = createObject(
    viewer,
    { type: 'sticky', x: 0, y: 0, w: 10, h: 10, text: 'viewer edit' },
    { origin: 'smoke' },
  );
  await sleep(1_500);
  const list = await http('GET', objects(s.board_id), { token: s.owner_token });
  expect(!objectsIn(list).some((object) => object.id === id), 'the viewer edit was applied');
});

for (const provider of openClients) provider.destroy();
const total = failures === 0 && skipped === 0;
console.log(
  total ? 'All checks passed.' : `${failures} check(s) failed${skipped ? `, ${skipped} skipped because of them` : ''}.`,
);
process.exit(total ? 0 : 1);
