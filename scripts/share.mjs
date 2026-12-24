// npm run share: a temporary public HTTPS link to Mirro on this machine, through a Cloudflare quick tunnel.
// No account and no configuration. Uses the server already running on PORT, or starts the production build.
// Everything (page, API, WebSockets) is on one port, so one tunnel is enough. Ctrl+C stops sharing.
//
// Quick tunnel limits (Cloudflare docs, checked 2026-12-24): no uptime guarantee, at most 200 requests in flight,
// no Server-Sent Events. Mirro uses WebSockets, which work. Alternative: ngrok (see README).

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { bin, install, Tunnel } from 'cloudflared';
import qrcode from 'qrcode-terminal';
import { configuredPort, ensureEnv, repoRoot } from './lib/env-file.mjs';
import { isMirroUp, lanAddresses, waitUntil } from './lib/net.mjs';

ensureEnv();
const port = configuredPort();
const local = `http://127.0.0.1:${port}`; // IPv4 on purpose: the server listens on IPv4
const log = (message) => console.log(`[share] ${message}`);

let server; // the production server, if this script started it
let tunnel;
let stopping = false;

function stop(code) {
  if (stopping) return;
  stopping = true;
  tunnel?.stop();
  if (server && server.exitCode === null) {
    // On Windows, Ctrl+C already reached the server through the shared console; this covers other exits.
    server.kill('SIGINT');
    setTimeout(() => process.exit(code), 5_000).unref();
    server.once('exit', () => process.exit(code));
  } else {
    process.exit(code);
  }
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

// 1. A server to share.
if (await isMirroUp(local)) {
  log(`using the Mirro server already running on port ${port}`);
  log('(a server started with `npm run dev` serves the last production build; use `npm start` for the latest)');
} else {
  log(`no server on port ${port}: starting the production build (npm start)...`);
  server = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'start.mjs')], { cwd: repoRoot, stdio: 'inherit' });
  server.once('exit', (code) => {
    if (!stopping) {
      log(`the server stopped (exit code ${code}); stopping the tunnel`);
      stop(code ?? 1);
    }
  });
  const up = await waitUntil(() => isMirroUp(local), { timeoutMs: 180_000, giveUp: () => server.exitCode !== null });
  if (!up) {
    log('the server did not start; see its output above');
    stop(1);
  }
}

// 2. The tunnel. The package downloads the cloudflared binary on first use.
if (!existsSync(bin)) log('downloading cloudflared (first run only)...');
await install(bin, {});
log('opening a Cloudflare quick tunnel...');
tunnel = Tunnel.quick(local);
const recentOutput = [];
tunnel.on('stderr', (line) => recentOutput.push(line) > 20 && recentOutput.shift());
tunnel.on('exit', (code) => {
  if (stopping) return;
  log(`cloudflared exited unexpectedly (code ${code}). Last output:\n${recentOutput.join('')}`);
  log('Possible causes: no internet, a firewall blocking outbound connections, or a ~/.cloudflared/config.yml');
  log('that changes cloudflared defaults. Run `npm run share` again, or use ngrok (README).');
  stop(1);
});

const publicUrl = await new Promise((resolve) => tunnel.once('url', resolve));
await new Promise((resolve) => tunnel.once('connected', resolve));

// 3. A new quick tunnel name can take a few seconds to resolve everywhere. Wait until it answers.
log(`tunnel connected: ${publicUrl}; waiting until it answers...`);
const reachable = await waitUntil(() => isMirroUp(publicUrl, 5_000), { timeoutMs: 90_000, intervalMs: 2_000 });
if (!reachable) log('the public URL is not answering yet; it may need another minute');

// 4. Where to open it.
const lan = lanAddresses().map(({ name, address }) => `http://${address}:${port}   (same network: ${name})`);
console.log(`
  Mirro is shared.
  Public link (any device, any network):  ${publicUrl}
  Same Wi-Fi:                              ${lan.join('\n                                           ')}
  This computer:                           http://localhost:${port}

  Scan to open the public link on a phone:`);
qrcode.generate(publicUrl, { small: true }, (code) => console.log(code.replace(/^/gm, '  ')));
console.log(`
  Anyone with the public link can open Mirro while this runs. Press Ctrl+C to stop sharing.
  Quick tunnels have no uptime guarantee; if the link stops working, run npm run share again (new link).
`);
