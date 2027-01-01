/* ── Ohara · app.js — shared utilities ────────────────────────────────── */

const DATA = './data';

// ── Vercel Blob cloud fallback ────────────────────────────────────
// When a local fetch fails (e.g. the file lives in Blob storage
// rather than the repo), the loaders below automatically retry the
// request against the Blob base URL stored in docs/data/config.json
// (written automatically by the scraper’s --cloud run).
let _cloudBase = null; // null = not yet fetched, '' = no cloud configured
async function _getCloudBase() {
  if (_cloudBase !== null) return _cloudBase;
  try {
    const res = await fetch('./data/config.json');
    if (!res.ok) { _cloudBase = ''; return ''; }
    const cfg = await res.json();
    _cloudBase = cfg.blobBase || '';
  } catch { _cloudBase = ''; }
  return _cloudBase;
}

async function _fetchWithCloudFallback(localPath, blobRelPath) {
  try {
    return await fetchJSON(localPath);
  } catch {
    const base = await _getCloudBase();
    if (!base) throw new Error(`Not found and no cloud configured: ${localPath}`);
    return fetchJSON(`${base}/${blobRelPath}`);
  }
}

// ── Auth (Firebase) ──────────────────────────────────────────
function checkAuth() {
  const _offlineUser = { uid: 'offline', displayName: 'Offline', email: '' };

  return new Promise((resolve) => {
    // If offline and user has logged in before, skip Firebase auth entirely
    if (!navigator.onLine && localStorage.getItem('ohara-auth-ok')) {
      resolve(_offlineUser);
      return;
    }

    // Guard: if Firebase SDK failed to load (CDN unreachable, etc.),
    // fall back to the persisted flag rather than crashing.
    if (typeof auth === 'undefined' || !auth || !auth.onAuthStateChanged) {
      if (localStorage.getItem('ohara-auth-ok')) {
        resolve(_offlineUser);
      } else {
        window.location.replace('login.html');
      }
      return;
    }

    let settled = false;
    const unsub = auth.onAuthStateChanged(user => {
      if (settled) return;
      settled = true;
      unsub();
      if (user) {
        // Persist the "logged in once" flag
        localStorage.setItem('ohara-auth-ok', 'true');
        resolve(user);
      } else {
        // Online but not logged in — clear flag and redirect
        localStorage.removeItem('ohara-auth-ok');
        window.location.replace('login.html');
      }
    });

    // Safety timeout: if Firebase SDK is broken/slow (e.g. partially offline),
    // fall back to the saved flag after 4 seconds
    setTimeout(() => {
      if (settled) return;
      if (localStorage.getItem('ohara-auth-ok')) {
        settled = true;
        try { unsub(); } catch (_) {}
        resolve(_offlineUser);
      }
    }, 4000);
  });
}

async function logout() {
  const user = auth.currentUser;
  localStorage.removeItem('ohara-auth-ok');
  // Nobody can sign back in to a guest account, so don't leave it behind
  if (user && user.isAnonymous) {
    if (localStorage.getItem('ohara-owner') === user.uid) {
      for (const key of ['ohara-progress', 'ohara-ratings', 'ohara-ratings-unsent', 'ohara-owner'])
        localStorage.removeItem(key);
    }
    if (typeof leaveEverything === 'function') await leaveEverything(user).catch(() => {});
    try { await user.delete(); } catch (e) { /* signed out below */ }
  }
  try { await auth.signOut(); } catch (e) { /* ignore */ }
  window.location.href = 'login.html';
}

// Turns the guest into a full account and keeps their progress. `link` adds the
// new sign-in to the guest. If that sign-in already has an account, `signIn`
// opens it and the guest's progress is merged in.
async function upgradeGuest(link, signIn) {
  const guest = auth.currentUser;
  try {
    await link(guest); // first, because Safari blocks a pop-up opened after a wait
    await guest.getIdToken(true);
    return;
  } catch (err) {
    if (!['auth/email-already-in-use', 'auth/credential-already-in-use'].includes(err.code)) throw err;
    await pullFromCloud(); // this browser's data is now the guest's, and complete
    const { user } = await signIn(err);
    localStorage.setItem('ohara-owner', user.uid);
  }
  await pullFromCloud();
  if (typeof leaveEverything === 'function') await leaveEverything(guest).catch(() => {});
  // Merged, so the guest is no longer needed. Not guest.delete(): that also
  // signs out the account just opened.
  try {
    await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:delete?key=${firebaseConfig.apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: await guest.getIdToken() }),
    });
  } catch (e) { /* an unused guest account is harmless */ }
}

function getCurrentUser() { return auth.currentUser; }

// Round profile button: shows the first letter of the name or email
function renderAvatar(el, user) {
  const initial = (user.displayName || user.email || '').trim().charAt(0);
  if (el && initial) el.textContent = initial.toUpperCase();
}

// ── Progress ─────────────────────────────────────────────────
function saveProgress(slug, num, title) {
  const all = JSON.parse(localStorage.getItem('ohara-progress') || '{}');
  all[slug] = { chapter: num, title, timestamp: Date.now() };
  localStorage.setItem('ohara-progress', JSON.stringify(all));
  _scheduleSyncToCloud();
  if (typeof shareProgress === 'function') shareProgress(slug); // pages that load social.js
}

function getProgress(slug) {
  const all = JSON.parse(localStorage.getItem('ohara-progress') || '{}');
  return all[slug] || null;
}

function getAllProgress() {
  return JSON.parse(localStorage.getItem('ohara-progress') || '{}');
}

// ── Ratings ──────────────────────────────────────────────────
function saveRating(slug, rating) {
  const all = JSON.parse(localStorage.getItem('ohara-ratings') || '{}');
  all[slug] = rating;
  localStorage.setItem('ohara-ratings', JSON.stringify(all));
  localStorage.setItem('ohara-ratings-unsent',
    JSON.stringify({ ..._readStore('ohara-ratings-unsent'), [slug]: 1 }));
  _scheduleSyncToCloud();
}

function getRating(slug) {
  const all = JSON.parse(localStorage.getItem('ohara-ratings') || '{}');
  return all[slug] || 0;
}

function starsHTML(slug, currentRating) {
  return Array.from({ length: 5 }, (_, i) => {
    const n = i + 1;
    const filled = n <= currentRating;
    return `<span class="star ${filled ? 'filled' : ''}"
      onclick="rateNovel('${slug}', ${n})"
      title="${n} star${n > 1 ? 's' : ''}">&#9733;</span>`;
  }).join('');
}

function rateNovel(slug, rating) {
  const current = getRating(slug);
  const newRating = current === rating ? 0 : rating;
  saveRating(slug, newRating);
  const container = document.getElementById(`stars-${slug}`);
  if (container) container.innerHTML = starsHTML(slug, newRating);
}

// ── Cloud sync (Firestore) ───────────────────────────────────
// The project's database is named "default", not "(default)". The compat SDK
// can only open "(default)", so this talks to Firestore's REST API instead.
const _FS_DOCS = `projects/${typeof firebaseConfig === 'undefined' ? '' : firebaseConfig.projectId}/databases/default/documents`;
let _syncTimer = null;
const _SYNC_DEBOUNCE_MS = 3000;

function _readStore(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
}

function _scheduleSyncToCloud() {
  if (!navigator.onLine) return;
  if (_syncTimer) clearTimeout(_syncTimer);
  _syncTimer = setTimeout(pullFromCloud, _SYNC_DEBOUNCE_MS);
}

function _toFirestore(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(_toFirestore) } };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, _toFirestore(x)])) } };
}

function _fromFirestore(v) {
  if ('mapValue' in v) return Object.fromEntries(
    Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, _fromFirestore(x)]));
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(_fromFirestore);
  if ('integerValue' in v) return Number(v.integerValue);
  return Object.values(v)[0];
}

// One Firestore request as the signed-in reader, or as `user` if given
async function fsRequest(path, body, user = auth.currentUser) {
  if (!user) throw new Error('signed out');
  const res = await fetch(`https://firestore.googleapis.com/v1/${_FS_DOCS}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${await user.getIdToken()}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw Object.assign(new Error(`Firestore ${res.status}`), { status: res.status });
  return res.json();
}

// Two people can share a browser. Park the previous reader's data and load this
// one's, so one account's history is never uploaded to another.
function _claimLocalData(uid) {
  const owner = localStorage.getItem('ohara-owner');
  if (owner && owner !== uid) {
    for (const key of ['ohara-progress', 'ohara-ratings', 'ohara-ratings-unsent']) {
      localStorage.setItem(`${key}:${owner}`, localStorage.getItem(key) || '{}');
      localStorage.setItem(key, localStorage.getItem(`${key}:${uid}`) || '{}');
      localStorage.removeItem(`${key}:${uid}`);
    }
  }
  localStorage.setItem('ohara-owner', uid);
}

// Read the account's saved data, merge it with this browser's, and write back
// only the entries that changed.
async function pullFromCloud() {
  const user = typeof auth === 'undefined' ? null : auth.currentUser;
  if (!user || !navigator.onLine) return;
  try {
    _claimLocalData(user.uid);
    const name = `${_FS_DOCS}/users/${user.uid}`;
    const api = 'https://firestore.googleapis.com/v1/';
    const headers = { Authorization: `Bearer ${await user.getIdToken()}` };

    const res = await fetch(api + name, { headers });
    if (!res.ok && res.status !== 404) throw new Error(`read ${res.status}`);
    const cloud = res.ok ? _fromFirestore({ mapValue: { fields: (await res.json()).fields } }) : {};
    const cloudProgress = cloud.progress || {}, cloudRatings = cloud.ratings || {};

    // Read local data only now: it may have changed while the request ran.
    const progress = getAllProgress(), ratings = _readStore('ohara-ratings');
    const unsent = _readStore('ohara-ratings-unsent');
    const send = { progress: {}, ratings: {} };

    // Progress: the latest timestamp wins per novel
    for (const slug of new Set([...Object.keys(progress), ...Object.keys(cloudProgress)])) {
      const mine = progress[slug], theirs = cloudProgress[slug];
      if (!mine || (theirs && (theirs.timestamp || 0) > (mine.timestamp || 0))) progress[slug] = theirs;
      else if (!theirs || (mine.timestamp || 0) > (theirs.timestamp || 0)) send.progress[slug] = mine;
    }
    // Ratings: the cloud wins, except for ones changed here and not sent yet
    for (const slug of new Set([...Object.keys(ratings), ...Object.keys(cloudRatings)])) {
      if (slug in cloudRatings && !(slug in unsent)) ratings[slug] = cloudRatings[slug];
      else if (ratings[slug] !== cloudRatings[slug]) send.ratings[slug] = ratings[slug];
    }
    localStorage.setItem('ohara-progress', JSON.stringify(progress));
    localStorage.setItem('ohara-ratings', JSON.stringify(ratings));

    const fieldPaths = Object.entries(send).flatMap(([field, entries]) =>
      Object.keys(entries).map(slug => `${field}.\`${slug.replace(/[\\\`]/g, '\\$&')}\``));
    if (fieldPaths.length) {
      const write = { update: { name, fields: _toFirestore(send).mapValue.fields }, updateMask: { fieldPaths } };
      const put = await fetch(`${api}${_FS_DOCS}:commit`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ writes: [write] }),
      });
      if (!put.ok) throw new Error(`write ${put.status}`);
    }
    // Keep a mark if that rating changed again while sending
    const now = _readStore('ohara-ratings'), left = _readStore('ohara-ratings-unsent');
    for (const slug of Object.keys(unsent)) if (now[slug] === ratings[slug]) delete left[slug];
    localStorage.setItem('ohara-ratings-unsent', JSON.stringify(left));
  } catch (e) { console.warn('[ohara] cloud sync failed:', e); }
}

// Novels with any of these tags are hidden while the content filter is on
const BLOCKED_TAGS = ['adult', 'smut', 'harem', 'ecchi', 'erotic', 'r-18', 'r18', 'sexual content', 'nsfw', '18+', '18plus', 'josei'];
function hasBlockedTag(novel) {
  return (novel.tags || []).some(t => BLOCKED_TAGS.includes(t.toLowerCase()));
}

// ── Network fetch ────────────────────────────────────────────
async function fetchJSON(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} — ${url}`);
  return res.json();
}

async function networkLoadIndex() {
  const localPromise = fetchJSON(`${DATA}/index.json`).catch(() => ({ novels: [] }));
  const cloudPromise = _getCloudBase().then(base => 
    base ? fetchJSON(`${base}/data/index.json`).catch(() => ({ novels: [] })) : { novels: [] }
  );

  const [localData, cloudData] = await Promise.all([localPromise, cloudPromise]);

  // Merge (cloud takes precedence if a novel exists in both)
  const merged = new Map();
  for (const n of localData.novels || []) merged.set(n.slug, n);
  for (const n of cloudData.novels || []) merged.set(n.slug, n);

  if (merged.size === 0) throw new Error("Could not load index from local or cloud.");

  return { novels: Array.from(merged.values()) };
}
async function networkLoadNovelMeta(slug)  { return _fetchWithCloudFallback(`${DATA}/${slug}/meta.json`, `data/${slug}/meta.json`); }
async function networkLoadChapter(slug, n) { return _fetchWithCloudFallback(`${DATA}/${slug}/chapters/${n}.json`, `data/${slug}/chapters/${n}.json`); }

// ── IndexedDB — offline storage ─────────────────────────────
const OFFLINE_DB_NAME    = 'ohara-offline';
const OFFLINE_DB_VERSION = 1;

function openOharaDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('novels')) {
        db.createObjectStore('novels', { keyPath: 'slug' });
      }
      if (!db.objectStoreNames.contains('chapters')) {
        const store = db.createObjectStore('chapters', { keyPath: 'key' });
        store.createIndex('bySlug', 'slug', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function idbPut(db, storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}

function idbGet(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror   = () => reject(req.error);
  });
}

function idbDelete(db, storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}

function idbGetAll(db, storeName) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror   = () => reject(req.error);
  });
}

function idbGetAllByIndex(db, storeName, indexName, value) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(storeName, 'readonly');
    const idx = tx.objectStore(storeName).index(indexName);
    const req = idx.getAll(value);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror   = () => reject(req.error);
  });
}

function idbDeleteAllByIndex(db, storeName, indexName, value) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(storeName, 'readwrite');
    const idx = tx.objectStore(storeName).index(indexName);
    const req = idx.openCursor(IDBKeyRange.only(value));
    req.onsuccess = e => {
      const cursor = e.target.result;
      if (cursor) { cursor.delete(); cursor.continue(); }
    };
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}

// ── Offline novel management ─────────────────────────────────
async function isNovelOffline(slug) {
  try {
    const db  = await openOharaDB();
    const rec = await idbGet(db, 'novels', slug);
    return !!rec;
  } catch (e) { return false; }
}

async function listOfflineSlugs() {
  try {
    const db  = await openOharaDB();
    const all = await idbGetAll(db, 'novels');
    return all.map(n => n.slug);
  } catch (e) { return []; }
}

async function listOfflineNovels() {
  try {
    const db  = await openOharaDB();
    const all = await idbGetAll(db, 'novels');
    return all.map(n => ({
      slug:          n.slug,
      title:         n.meta.title,
      cover:         n.meta.cover || '',
      tags:          n.meta.tags || [],
      totalChapters: n.meta.totalChapters || (n.meta.chapters || []).length,
      lastUpdated:   n.meta.lastUpdated || '',
    }));
  } catch (e) { return []; }
}

async function getOfflineNovelMeta(slug) {
  const db  = await openOharaDB();
  const rec = await idbGet(db, 'novels', slug);
  return rec ? rec.meta : null;
}

async function getOfflineChapter(slug, num) {
  const db  = await openOharaDB();
  const rec = await idbGet(db, 'chapters', `${slug}:${num}`);
  if (!rec) return null;
  return { num: rec.num, title: rec.title, content: rec.content };
}

async function getOfflineChapterCount(slug) {
  try {
    const db  = await openOharaDB();
    const chs = await idbGetAllByIndex(db, 'chapters', 'bySlug', slug);
    return chs.length;
  } catch (e) { return 0; }
}

async function removeNovelOffline(slug) {
  const db = await openOharaDB();
  await idbDelete(db, 'novels', slug);
  await idbDeleteAllByIndex(db, 'chapters', 'bySlug', slug);
}

/**
 * Silently re-sync every offline-saved novel in the background —
 * fetches fresh meta and downloads only chapters not already stored.
 * Safe to call often since saveNovelOffline() skips existing chapters.
 */
async function autoSyncOfflineLibrary(onNovelDone) {
  if (!navigator.onLine) return;
  const slugs = await listOfflineSlugs();
  for (const slug of slugs) {
    try {
      await saveNovelOffline(slug);
    } catch (e) { /* skip — will retry on next sync */ }
    if (onNovelDone) onNovelDone(slug);
  }
}

/**
 * Download a novel for offline reading.
 * Fetches meta + every chapter not already stored locally.
 * Safe to call again later — it only fetches missing chapters,
 * so this doubles as the "update offline copy" function.
 * progressCb(done, total) is called as chapters download.
 */
async function saveNovelOffline(slug, progressCb) {
  const db   = await openOharaDB();
  const meta = await networkLoadNovelMeta(slug);

  // Fetch and store the cover image as a blob
  if (meta.cover) {
    try {
      const res  = await fetch(meta.cover);
      const blob = await res.blob();
      await idbPut(db, 'novels', { slug, meta, coverBlob: blob, savedAt: Date.now() });
    } catch (e) {
      // Cover fetch failed (network error, CORS, etc.) — store without it
      await idbPut(db, 'novels', { slug, meta, savedAt: Date.now() });
    }
  } else {
    await idbPut(db, 'novels', { slug, meta, savedAt: Date.now() });
  }

  const chapters = meta.chapters || [];
  const existing = await idbGetAllByIndex(db, 'chapters', 'bySlug', slug);
  const haveNums = new Set(existing.map(c => c.num));
  const toFetch  = chapters.filter(c => !haveNums.has(c.num));

  let done = chapters.length - toFetch.length;
  if (progressCb) progressCb(done, chapters.length);

  const BATCH = 6;
  for (let i = 0; i < toFetch.length; i += BATCH) {
    const batch = toFetch.slice(i, i + BATCH);
    await Promise.all(batch.map(async c => {
      try {
        const chData = await networkLoadChapter(slug, c.num);
        await idbPut(db, 'chapters', {
          key: `${slug}:${c.num}`, slug, num: c.num,
          title: chData.title, content: chData.content,
        });
      } catch (e) { /* skip — will retry on next save/update */ }
      done++;
      if (progressCb) progressCb(done, chapters.length);
    }));
  }

  return meta;
}

/**
 * Get the best available cover URL for a novel.
 * Online: returns the remote URL directly.
 * Offline: returns an object URL created from the stored blob,
 *          or the remote URL as fallback if no blob was saved.
 * Call URL.revokeObjectURL() on the returned URL when done if it starts with 'blob:'.
 */
async function getCoverURL(slug, remoteURL) {
  if (navigator.onLine) return remoteURL || '';
  try {
    const db  = await openOharaDB();
    const rec = await idbGet(db, 'novels', slug);
    if (rec && rec.coverBlob) {
      return URL.createObjectURL(rec.coverBlob);
    }
  } catch (e) { /* fall through */ }
  return remoteURL || '';
}

// ── Offline-aware loaders (drop-in replacements) ─────────────
// Every page already calls loadIndex / loadNovelMeta / loadChapter,
// so making these offline-aware gives offline support everywhere
// for free, with zero changes needed on the calling pages.
async function loadIndex() {
  try {
    return await networkLoadIndex();
  } catch (e) {
    const offline = await listOfflineNovels();
    return { novels: offline };
  }
}

async function loadNovelMeta(slug) {
  try {
    return await networkLoadNovelMeta(slug);
  } catch (e) {
    const offlineMeta = await getOfflineNovelMeta(slug);
    if (offlineMeta) return offlineMeta;
    throw e;
  }
}

async function loadChapter(slug, n) {
  try {
    return await networkLoadChapter(slug, n);
  } catch (e) {
    const offlineCh = await getOfflineChapter(slug, n);
    if (offlineCh) return offlineCh;
    throw e;
  }
}

// ── Helpers ───────────────────────────────────────────────────
function params() {
  return new URLSearchParams(window.location.search);
}

function esc(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function go(page, queryObj) {
  const q = new URLSearchParams(queryObj).toString();
  window.location.href = `${page}?${q}`;
}

function showState(id) {
  ['state-loading', 'state-error', 'state-empty', 'content'].forEach(s => {
    const el = document.getElementById(s);
    if (el) el.classList.toggle('hidden', s !== id);
  });
}

function renderContent(content) {
  if (!content) return '<p><em>No content available.</em></p>';
  return content
    .split(/\n\n+/)
    .filter(p => p.trim())
    .map(p => `<p>${esc(p.trim())}</p>`)
    .join('\n');
}

// ── Service worker — caches the app shell so pages can load ──
// even with zero network connection, not just the chapter data.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
