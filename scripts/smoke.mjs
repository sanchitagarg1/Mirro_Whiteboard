// npm run smoke -- <url> [--wait <seconds>]
//
// Checks a running Mirro from the outside, the way a browser would: health, readiness, the web page, and a
// WebSocket through the same address (with the page's Origin). Works against localhost, a LAN address, the tunnel
// URL, and later the hosted link. Exit code 0 when every check passes.
// P1 adds the section 1 API contract and a multi-client sync check.

import WebSocket from 'ws';
import { isMirroUp, waitUntil } from './lib/net.mjs';

const args = process.argv.slice(2);
const target = args.find((arg) => !arg.startsWith('--'));
const waitIndex = args.indexOf('--wait');
const waitSeconds = waitIndex >= 0 ? Number(args[waitIndex + 1]) : 0;

if (!target) {
  console.error('Usage: npm run smoke -- <url> [--wait <seconds>]\nExample: npm run smoke -- http://localhost:4000');
  process.exit(2);
}
const base = new URL(target).origin;
const TIMEOUT_MS = 15_000;

let failures = 0;
async function check(name, run) {
  const started = performance.now();
  try {
    const detail = await run();
    console.log(`  ✓ ${name} (${Math.round(performance.now() - started)} ms)${detail ? `  ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    console.log(`  ✗ ${name}: ${error.message}`);
  }
}

async function getJson(path, expectedStatus = 200) {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.status !== expectedStatus) throw new Error(`HTTP ${response.status}, expected ${expectedStatus}`);
  return response.json();
}

function echoRoundTrip() {
  const wsUrl = `${base.replace(/^http/, 'ws')}/ws/echo`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { origin: base, handshakeTimeout: TIMEOUT_MS });
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('no echo within 15 s'));
    }, TIMEOUT_MS);
    const ping = JSON.stringify({ type: 'ping', id: 1, sentAt: Date.now() });
    let sentAt = 0;
    ws.on('open', () => {
      sentAt = performance.now();
      ws.send(ping);
    });
    ws.on('message', (data) => {
      clearTimeout(timer);
      ws.close();
      if (data.toString() === ping) resolve(`${wsUrl}, round trip ${Math.round(performance.now() - sentAt)} ms`);
      else reject(new Error('echo did not match what was sent'));
    });
    ws.on('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      reject(new Error(`upgrade refused with HTTP ${response.statusCode}`));
    });
    ws.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

console.log(`Smoke test against ${base}`);
if (waitSeconds > 0 && !(await waitUntil(() => isMirroUp(base), { timeoutMs: waitSeconds * 1000 }))) {
  console.log(`  ✗ no answer from ${base}/healthz within ${waitSeconds} s`);
  process.exit(1);
}

await check('GET /healthz', async () => {
  const body = await getJson('/healthz');
  if (body.status !== 'ok') throw new Error(`status ${JSON.stringify(body.status)}`);
});
await check('GET /readyz (database reachable)', async () => {
  const body = await getJson('/readyz');
  if (body.status !== 'ready') throw new Error(`status ${JSON.stringify(body.status)}`);
  return `database: ${body.database}`;
});
await check('GET / serves the web app', async () => {
  const response = await fetch(`${base}/`, {
    headers: { accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const html = await response.text();
  if (response.status !== 200)
    throw new Error(`HTTP ${response.status}${response.status === 503 ? ' (web app not built?)' : ''}`);
  if (!html.includes('id="root"')) throw new Error('response is not the Mirro page');
});
await check('WebSocket echo through the same address', echoRoundTrip);

console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
