// RainCheck service worker: offline app shell. Weather data is NOT cached here: the app keeps
// its last result in IndexedDB and labels it "Offline – showing HH:MM result".
const VERSION = 'raincheck-shell-16f085ae7a'; // replaced at build with a content hash
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png'];
const ASSETS = ["/assets/barlow-condensed-latin-500-normal-BgYH2mbd.woff2","/assets/barlow-condensed-latin-500-normal-HIEiP5Ov.woff","/assets/barlow-condensed-latin-600-normal-BFJEwTuo.woff","/assets/barlow-condensed-latin-600-normal-DepVgxBB.woff2","/assets/barlow-condensed-latin-700-normal-Dmwat-ge.woff","/assets/barlow-condensed-latin-700-normal-v1xN8_Wq.woff2","/assets/index-CL1KVfMq.js","/assets/index-DOTnyMMp.css","/assets/maplibre-BS3NeydQ.js","/assets/maplibre-gl-CVpPnWVS.js","/assets/maplibre-gl-DNVN2dqC.css"]; // filled by scripts/precache.mjs after `vite build`
// Pre-drive reminder: the push handler, built from src/sw/reminder.ts (vite.sw.config.ts). Absent in a dev build.
try {
  importScripts('/sw-reminder.js');
} catch {
  /* not built: the offline shell still works */
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(VERSION)
      .then((c) => c.addAll([...SHELL, ...ASSETS]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // tiles & APIs: straight to network
  if (url.pathname.startsWith('/api/')) return; // data: app handles caching (IndexedDB)

  if (req.mode === 'navigate') {
    // Network first, so a deploy is picked up; shell when offline.
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put('/index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('/index.html').then((r) => r || caches.match('/'))),
    );
    return;
  }

  // Hashed build assets and static files: cache first, fill on miss.
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok && (url.pathname.startsWith('/assets/') || SHELL.includes(url.pathname))) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});

// Pre-drive reminder clicked: bring RainCheck forward on that tab, or open it.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const preset = e.notification.data && e.notification.data.preset;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const win = list.find((c) => new URL(c.url).origin === self.location.origin);
      if (win) {
        win.postMessage({ type: 'rc-show-preset', preset });
        return win.focus();
      }
      return self.clients.openWindow('/');
    }),
  );
});
