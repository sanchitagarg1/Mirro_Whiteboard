// npm run seed:demo -- <url>
//
// Creates the demo logins listed in README.md: four accounts (owner, editor, commenter, viewer) on one demo board
// with some content, through the public API only, exactly as a person would in the browser. Safe to run again:
// existing accounts log in, the board is found by name, and content is added only to an empty board.
// The passwords are deliberately low-value and published in the README; these accounts reach only the demo board
// and their own empty workspaces (section 11).

export {}; // a module, for top-level await

const target = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
if (!target) {
  console.error('Usage: npm run seed:demo -- <url>\nExample: npm run seed:demo -- http://localhost:4000');
  process.exit(2);
}
const base = new URL(target).origin;

const PASSWORD = 'mirro-demo-2026';
const BOARD_NAME = 'Mirro demo board';
const PEOPLE = [
  { role: 'owner', name: 'Demo Owner', email: 'owner@demo.mirro.example' },
  { role: 'editor', name: 'Demo Editor', email: 'editor@demo.mirro.example' },
  { role: 'commenter', name: 'Demo Commenter', email: 'commenter@demo.mirro.example' },
  { role: 'viewer', name: 'Demo Viewer', email: 'viewer@demo.mirro.example' },
] as const;

type Json = Record<string, unknown>;

async function call(method: string, path: string, cookie?: string, body?: unknown) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000), // a sleeping free host takes about a minute to wake
  });
  const text = await response.text();
  const json = (text ? JSON.parse(text) : {}) as Json;
  return { status: response.status, json, setCookie: response.headers.get('set-cookie') };
}

function fail(what: string, result: { status: number; json: Json }): never {
  console.error(`[seed] ${what} failed: HTTP ${result.status} ${JSON.stringify(result.json)}`);
  process.exit(1);
}

/** Signs up, or logs in when the account already exists. Returns the session cookie. */
async function session(person: (typeof PEOPLE)[number]): Promise<string> {
  const { name, email } = person;
  let result = await call('POST', '/api/auth/signup', undefined, { name, email, password: PASSWORD });
  if (result.status === 409) {
    result = await call('POST', '/api/auth/login', undefined, { email, password: PASSWORD });
  }
  if (result.status >= 300 || !result.setCookie) fail(`signing in ${email}`, result);
  return result.setCookie.split(';')[0] ?? '';
}

const cookies = new Map<string, string>();
for (const person of PEOPLE) cookies.set(person.role, await session(person));
const owner = cookies.get('owner') as string;

// The owner's own workspace (created at sign-up), then the demo board in it.
const workspaces = await call('GET', '/api/workspaces', owner);
if (workspaces.status !== 200) fail('listing workspaces', workspaces);
const mine = (workspaces.json.workspaces as { id: string; role: string }[]).find((w) => w.role === 'owner');
if (!mine) fail('finding the owner workspace', workspaces);
const workspace = await call('GET', `/api/workspaces/${mine.id}`, owner);
let board = (workspace.json.boards as { id: string; name: string }[] | undefined)?.find((b) => b.name === BOARD_NAME);
if (!board) {
  const created = await call('POST', `/api/workspaces/${mine.id}/boards`, owner, { name: BOARD_NAME });
  if (created.status !== 201) fail('creating the board', created);
  board = created.json.board as { id: string; name: string };
}
const boardPath = `/api/boards/${board.id}`;

for (const person of PEOPLE.filter((p) => p.role !== 'owner')) {
  const added = await call('PUT', `${boardPath}/members`, owner, { email: person.email, role: person.role });
  if (added.status !== 200) fail(`adding ${person.email}`, added);
}

const existing = await call('GET', `${boardPath}/objects`, owner);
if (existing.status !== 200) fail('reading the board', existing);
if ((existing.json.objects as unknown[]).length > 0) {
  console.log('[seed] the board already has content; left as it is');
} else {
  const add = async (object: Json): Promise<string> => {
    const result = await call('POST', `${boardPath}/objects`, owner, object);
    if (result.status !== 200) fail(`adding a ${object.type}`, result);
    return result.json.id as string;
  };
  await add({ type: 'text', x: 0, y: -90, w: 760, h: 40, text: 'Welcome to Mirro: edit, comment, or ask the AI' });
  const frame = await add({ type: 'frame', x: 0, y: 0, w: 760, h: 400, text: 'Sprint retro' });
  const notes: [string, string][] = [
    ['Live sync felt instant, even on a phone', 'green'],
    ['Offline edits merged cleanly on reconnect', 'green'],
    ['Undo never touched other people’s work', 'teal'],
    ['Too many tabs open during planning', 'orange'],
    ['Reviews waited a day for feedback', 'red'],
    ['Try the AI: select these and click Cluster', 'yellow'],
  ];
  for (const [index, [text, color]] of notes.entries()) {
    const column = index % 3;
    const row = Math.floor(index / 3);
    await add({
      type: 'sticky',
      x: 40 + column * 240,
      y: 60 + row * 160,
      w: 200,
      h: 130,
      text,
      color,
      parentId: frame,
    });
  }
  const browser = await add({ type: 'rect', x: 900, y: 40, w: 200, h: 80, text: 'Browser (canvas)', color: 'blue' });
  const server = await add({
    type: 'rect',
    x: 900,
    y: 200,
    w: 200,
    h: 80,
    text: 'Server: API + sync',
    color: 'purple',
  });
  const database = await add({ type: 'ellipse', x: 900, y: 360, w: 200, h: 90, text: 'Postgres', color: 'gray' });
  const worker = await add({ type: 'rect', x: 1180, y: 200, w: 180, h: 80, text: 'AI worker', color: 'teal' });
  for (const [from, to] of [
    [browser, server],
    [server, database],
    [worker, server],
  ]) {
    await add({ type: 'connector', x: 0, y: 0, w: 0, h: 0, text: '', from, to });
  }
  console.log('[seed] added the demo content');
}

console.log(`\nDemo board: ${base}/board/${board.id}\nPassword for every account: ${PASSWORD}`);
for (const person of PEOPLE) console.log(`  ${person.role.padEnd(10)} ${person.email}`);
