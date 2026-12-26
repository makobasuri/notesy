/**
 * Notesy service worker (PLAN §8, batch B5).
 *
 * Policy:
 * - Precache the app shell on install so the app opens offline.
 * - Every same-origin GET is network-first: the fresh response is cached
 *   (last-known data for /api/*), and when the network fails the cached
 *   response is served instead. Navigations fall back to the cached shell.
 * - Mutations (POST/PATCH/DELETE) are never intercepted — the client-side
 *   outbox (src/client/outbox.ts) owns offline writes and replays them.
 * - /api/events (SSE) passes through untouched; streams are not cacheable.
 *
 * Bump CACHE when the shell changes in a way that must not be served stale;
 * network-first refreshes cached responses on every online load anyway.
 */

const CACHE = 'notesy-shell-v7'; // v7: v0.4 A2 access model — main.ts changed (privateToggle gone, ACL badge) (2026-12-26)

const SHELL = [
  '/',
  '/styles.css',
  '/assets/main.js',
  '/assets/dnd.js',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

// Logout clears every cache: authenticated GETs (/api/me, /api/docs …) are
// cached here, so on a shared device the next user would otherwise be served
// the previous user's data offline. Best-effort — the client posts
// { type: 'logout' } after a successful logout; no UI feedback.
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'logout') return;
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))),
  );
});

const offlineJson = () =>
  new Response(JSON.stringify({ error: 'offline' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return; // mutations pass straight through
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // cross-origin: pass through
  if (url.pathname === '/api/events') return; // SSE: never cache a stream

  const isApi = url.pathname.startsWith('/api/');
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === 'navigate') {
          // offline shell fallback (precached at install)
          const shell = await caches.match('/');
          if (shell) return shell;
        }
        if (isApi) return offlineJson();
        return Response.error();
      }),
  );
});
