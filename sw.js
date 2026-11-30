/* FileBeam service worker
 *  - Precaches the app shell and the pinned CDN libraries so the app opens instantly and offline.
 *  - Pages: network first (so updates show up), falling back to the cached copy offline.
 *  - Own files: stale-while-revalidate. CDN files are version-pinned: cache first.
 *  - Share target (Android): files shared to FileBeam from other apps are parked in a cache,
 *    then the app opens and picks them up (see loadSharedFiles in app.js).
 * Bump VERSION whenever you change files in SHELL_FILES.
 */
const VERSION = 'v1';
const SHELL = `filebeam-shell-${VERSION}`;
const RUNTIME = 'filebeam-runtime-v1';
const SHARE = 'filebeam-share';

const SHELL_FILES = [
  './',
  './index.html',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

const CDN_FILES = [
  'https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4.1.11/dist/index.global.js',
  'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js',
];

const CDN_HOSTS = new Set([
  'cdn.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await shell.addAll(SHELL_FILES);
    const runtime = await caches.open(RUNTIME);
    await Promise.all(CDN_FILES.map(async (url) => {
      if (await runtime.match(url)) return;
      try {
        const res = await fetch(url, { mode: 'cors' });
        if (res.ok) await runtime.put(url, res);
      } catch { /* cached later at runtime */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, RUNTIME, SHARE]);
    for (const key of await caches.keys()) {
      if (!keep.has(key)) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  if (req.method === 'POST' && url.origin === location.origin && url.pathname.endsWith('/share-target')) {
    event.respondWith(handleShare(req));
    return;
  }
  if (req.method !== 'GET' || !url.protocol.startsWith('http')) return;

  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req));
  } else if (url.origin === location.origin) {
    event.respondWith(staleWhileRevalidate(event, req));
  } else if (CDN_HOSTS.has(url.hostname)) {
    event.respondWith(cacheFirst(req));
  }
  // Everything else (e.g. the PeerJS signaling server) goes straight to the network.
});

async function networkFirst(req) {
  const cache = await caches.open(SHELL);
  try {
    const res = await Promise.race([
      fetch(req),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
    if (res.ok) cache.put('./index.html', res.clone());
    return res;
  } catch {
    return (await cache.match('./index.html')) || (await cache.match('./')) || Response.error();
  }
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(req, { ignoreSearch: true });
  const network = fetch(req)
    .then((res) => { if (res.ok) cache.put(req, res.clone()); return res; })
    .catch(() => null);
  event.waitUntil(network);
  return cached || (await network) || Response.error();
}

async function cacheFirst(req) {
  const cache = await caches.open(RUNTIME);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res.ok || res.type === 'opaque') cache.put(req, res.clone());
    return res;
  } catch {
    return Response.error();
  }
}

async function handleShare(req) {
  try {
    const form = await req.formData();
    const files = form.getAll('files').filter((f) => f && typeof f === 'object' && 'size' in f);
    await caches.delete(SHARE);
    const cache = await caches.open(SHARE);
    await Promise.all(files.map((file, i) => cache.put(
      new URL(`./__shared/${i}`, self.registration.scope).href,
      new Response(file, {
        headers: {
          'content-type': file.type || 'application/octet-stream',
          'x-filename': encodeURIComponent(file.name || `shared-${i + 1}`),
        },
      }),
    )));
  } catch { /* fall through: open the app anyway */ }
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}
