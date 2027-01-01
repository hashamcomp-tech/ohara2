/* ── Ohara · sw.js — app shell cache for offline page loads ──
   This only caches the static HTML/CSS/JS shell so pages can open
   with zero network connection. Chapter/novel data is handled
   separately via IndexedDB in app.js (see saveNovelOffline).
*/

const CACHE_NAME = 'ohara-shell-v14';

const SHELL_FILES = [
  'index.html',
  'novel.html',
  'chapter.html',
  'reader.html',
  'login.html',
  'profile.html',
  'manage-art.html',
  'style.css',
  'app.js',
  'hero-art.js',
  'friends.html',
  'lounge.html',
  'social.js',
  'lounge-bar.js',
  'firebase-config.js',
];

// Firebase SDK scripts loaded from Google CDN — must be cached so the
// app shell can boot offline and Firebase Auth can restore its persisted
// session from IndexedDB without needing a network roundtrip.
const CDN_FILES = [
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore-compat.js',
];

const SHELL_TYPES = {
  html: 'text/html; charset=utf-8',
  css:  'text/css; charset=utf-8',
  js:   'text/javascript; charset=utf-8',
};

// Fetches a shell file and saves it. A page that reaches the browser without
// its type is downloaded as a file instead of opened, so only complete
// responses are saved, and always with the type set here.
async function refreshShell(filename) {
  // 'reload' always asks for the whole file. Safari can hand over an empty
  // "not modified" (304) reply, which then downloads as a 0-byte file.
  const res = await fetch(filename, { cache: 'reload' });
  if (res.status === 304) throw new Error(`${filename} came back empty`);
  if (res.status !== 200) return res;
  const body = await res.blob();
  if (!body.size) throw new Error(`${filename} came back empty`);
  const page = new Response(body, {
    headers: { 'Content-Type': SHELL_TYPES[filename.split('.').pop()] },
  });
  const cache = await caches.open(CACHE_NAME);
  await cache.put(filename, page.clone()).catch(() => {}); // storage full: still show the page
  return page;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) => cache.addAll(CDN_FILES)),
      ...SHELL_FILES.map((f) => refreshShell(f).then((res) => {
        if (!res.ok) throw new Error(`${f}: ${res.status}`);
      })),
    ]).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // ── CDN files (Firebase SDK) — cache-first ──────────────────
  // Serve from cache immediately; update cache in the background if online.
  if (CDN_FILES.includes(url.href)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        const networkFetch = fetch(req)
          .then((res) => {
            if (res.ok) {
              caches.open(CACHE_NAME).then((cache) => cache.put(req, res.clone()));
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
    return;
  }

  // ── Local shell files — stale-while-revalidate ──────────────
  if (url.origin !== location.origin) return;

  const folder = new URL('./', location.href).pathname;
  const filename = url.pathname.slice(folder.length) || 'index.html';
  if (!SHELL_FILES.includes(filename)) return; // let data requests pass through normally

  // Saved under the bare file name, so chapter.html?slug=...&ch=2 finds 'chapter.html'.
  const fresh = refreshShell(filename);
  event.waitUntil(fresh.catch(() => {}));
  event.respondWith(
    caches.open(CACHE_NAME)
      .then((cache) => cache.match(filename))
      .then((cached) => cached || fresh)
      // Always resolve to a real Response — never undefined, which Safari rejects.
      .catch(() => new Response(
        '<!DOCTYPE html><html><body style="background:#111010;color:#e9e4da;' +
        'font-family:Georgia,serif;text-align:center;padding:80px 24px">' +
        '<h1>You\u2019re offline</h1>' +
        '<p>This page hasn\u2019t been cached yet. Connect once so Ohara can save it for offline use.</p>' +
        '</body></html>',
        { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
      ))
  );
});
