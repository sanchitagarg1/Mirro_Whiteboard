// Mirro's service worker (section 5: "Cache the app shell so a reload while offline still opens the board").
// Only the shell is cached: the page and the build files it references. Board content lives in IndexedDB
// (y-indexeddb), and the API and WebSocket always go to the network.
const CACHE = 'mirro-shell-v1';
const SHELL = '/';

/** The build files a page references (content-hashed names under /assets/). */
function assetsIn(html) {
  return [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
}

/** Stores the page and every build file it needs, and drops the build files of older builds. */
async function storeShell(html) {
  const cache = await caches.open(CACHE);
  const assets = assetsIn(html);
  await Promise.all(
    assets.map(async (asset) => {
      if (!(await cache.match(asset))) await cache.add(asset);
    }),
  );
  await cache.put(SHELL, new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
  const keep = new Set(assets.map((asset) => new URL(asset, self.location.origin).href));
  for (const request of await cache.keys()) {
    if (new URL(request.url).pathname.startsWith('/assets/') && !keep.has(request.url)) await cache.delete(request);
  }
}

self.addEventListener('install', (event) => {
  // The page that registered us loaded its files before we existed: fetch the shell and everything it needs now.
  event.waitUntil(
    fetch(SHELL)
      .then((response) => response.text())
      .then(storeShell),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
      await self.clients.claim(); // control the page that registered us, so it works offline from now on
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;
  if (url.pathname === '/healthz' || url.pathname === '/readyz') return;

  if (request.mode === 'navigate') {
    // Network first, so a new build shows up at once; offline, every app route gets the cached shell.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && (response.headers.get('content-type') ?? '').includes('text/html')) {
            event.waitUntil(
              response
                .clone()
                .text()
                .then(storeShell)
                .catch(() => undefined),
            );
          }
          return response;
        })
        .catch(async () => (await caches.match(SHELL)) ?? Response.error()),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    // Build files have content hashes in their names and never change: cache first.
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ??
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone();
              event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
            }
            return response;
          }),
      ),
    );
  }
});
