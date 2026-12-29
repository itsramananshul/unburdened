// Service worker for the dashboard: keeps the app shell (the page, its scripts and styles) so the
// inbox opens without a connection. It never caches /api/ (mail, settings) or the tracking
// pixel, and never touches anything but GET requests. Mail kept offline lives in IndexedDB,
// written by the inbox itself, and is cleared on sign-out.
'use strict';

const CACHE = 'ub-shell-v2';
const SHELL = [
  '/',
  '/assets/tokens.css',
  '/assets/theme.js',
  '/assets/fonts/inter-variable.woff2',
  '/assets/app.css',
  '/assets/app.js',
  '/assets/inbox.css',
  '/assets/calendar.css',
  '/assets/calendar.js',
  '/assets/calendar-ui.js',
  '/assets/calendar-util.js',
  '/assets/inbox.js',
  '/assets/inbox-ai.js',
  '/assets/inbox-compose.js',
  '/assets/inbox-dom.js',
  '/assets/inbox-keys.js',
  '/assets/inbox-queue.js',
  '/assets/inbox-snippets.js',
  '/assets/inbox-settings.js',
  '/assets/picker.js',
  '/assets/workflows.js',
  '/assets/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      for (const url of SHELL) {
        try {
          const res = await fetch(url, { credentials: 'same-origin', cache: 'no-cache' });
          // A signed-out request for "/" is redirected to /login: do not keep that.
          if (res.ok && !res.redirected) await cache.put(url, res);
        } catch {
          /* offline during install: the next visit fills the cache */
        }
      }
      await self.skipWaiting();
    }),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function cacheable(url) {
  return url.pathname === '/' || url.pathname.startsWith('/assets/');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/t/') || url.pathname === '/login' || url.pathname === '/sw.js') return;
  const isPage = req.mode === 'navigate';
  if (!isPage && !cacheable(url)) return;
  // Network first, so a new version is used as soon as it is online; the cache is the fallback.
  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (res.ok && !res.redirected && (isPage ? url.pathname === '/' : cacheable(url))) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(isPage ? '/' : url.pathname, copy)).catch(() => undefined);
        }
        return res;
      } catch (err) {
        const hit = await caches.match(isPage ? '/' : url.pathname);
        if (hit) return hit;
        throw err;
      }
    })(),
  );
});
