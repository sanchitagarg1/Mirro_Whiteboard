// Small network helpers for the run scripts (dev, start, share, smoke). Node only, no dependencies.

import net from 'node:net';
import os from 'node:os';

/** Resolves true when nothing listens on `port` (checked on all interfaces, like the server binds). */
export function isPortFree(port, host = '0.0.0.0') {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** IPv4 addresses other devices on the same network can use, with the interface name, e.g. Wi-Fi. */
export function lanAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([name, entries]) =>
    (entries ?? [])
      .filter((entry) => entry.family === 'IPv4' && !entry.internal && !entry.address.startsWith('169.254.'))
      .map((entry) => ({ name, address: entry.address })),
  );
}

/** True when a Mirro server answers /healthz at `baseUrl`. */
export async function isMirroUp(baseUrl, timeoutMs = 2_000) {
  try {
    const response = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json().catch(() => ({}));
    return body.status === 'ok';
  } catch {
    return false;
  }
}

/** Polls `check` until it resolves true, `giveUp` returns true, or the timeout passes. */
export async function waitUntil(check, { timeoutMs, intervalMs = 500, giveUp = () => false }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    if (giveUp()) return false;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
