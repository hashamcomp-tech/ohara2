/* ── Ohara · hero-art.js — the fan art in the home page hero ────────────
   Loaded after app.js, by index.html and manage-art.html.

   The list of pictures is one Firestore document, site/hero. Each uploaded
   picture is its own document, art/<id>. Until the list is first saved, the
   hero uses the pictures bundled in docs/art/. Who may change any of this is
   decided by firestore.rules, not by this file.
*/

const HERO_NOVELS = ['shadow-slave', 'reverend-insanity', 'lord-of-the-mysteries'];

// The list maps each novel to its pictures. `shuffle` maps a novel to true when
// its pictures show in random order.
// A picture is { src } (bundled) or { id } (uploaded), plus `focus`: the point
// that stays in view when the picture is cropped, as a CSS object-position.
const HERO_DEFAULT_ART = {
  'reverend-insanity': [
    { src: 'art/reverend-insanity-1.jpg', focus: '65% 35%' },
    { src: 'art/reverend-insanity-2.jpg', focus: '50% 25%' },
    { src: 'art/reverend-insanity-3.jpg', focus: '50% 8%' },
    { src: 'art/reverend-insanity-4.jpg', focus: '50% 4%' },
    { src: 'art/reverend-insanity-5.jpg', focus: '50% 30%' },
    { src: 'art/reverend-insanity-6.jpg', focus: '65% 45%' },
    { src: 'art/reverend-insanity-7.jpg', focus: '50% 35%' },
    { src: 'art/reverend-insanity-8.jpg', focus: '60% 35%' },
  ],
};

const _ART_LIST_KEY = 'ohara-hero-art';
const _ART_CACHE    = 'ohara-art';

async function _artRequest(path, body) {
  const user = auth.currentUser;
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

// The list this browser saw last, so the hero can draw without waiting
function savedHeroArt() {
  try { return JSON.parse(localStorage.getItem(_ART_LIST_KEY)) || HERO_DEFAULT_ART; }
  catch { return HERO_DEFAULT_ART; }
}

async function loadHeroArt() {
  let art = HERO_DEFAULT_ART;
  try {
    const doc = await _artRequest('/site/hero');
    art = JSON.parse(doc.fields.config.stringValue);
  } catch (e) {
    if (e.status !== 404) throw e; // 404: nothing saved yet
  }
  localStorage.setItem(_ART_LIST_KEY, JSON.stringify(art));
  return art;
}

// Saves the list, together with one added or removed picture, so the two
// can never disagree.
async function saveHeroArt(art, { add, remove } = {}) {
  const writes = [{
    update: { name: `${_FS_DOCS}/site/hero`, fields: { config: { stringValue: JSON.stringify(art) } } },
  }];
  if (add) writes.push({
    update: { name: `${_FS_DOCS}/art/${add.id}`, fields: { image: { stringValue: add.image } } },
    currentDocument: { exists: false },
  });
  if (remove) writes.push({ delete: `${_FS_DOCS}/art/${remove}` });
  await _artRequest(':commit', { writes });
  localStorage.setItem(_ART_LIST_KEY, JSON.stringify(art));
}

// An uploaded picture never changes, so each browser downloads it only once
async function artURL(pic) {
  if (pic.src) return pic.src;
  const key = `art-upload/${pic.id}`;
  const cache = await caches.open(_ART_CACHE).catch(() => null);
  const hit = cache && await cache.match(key);
  if (hit) return hit.text();
  const image = (await _artRequest(`/art/${encodeURIComponent(pic.id)}`)).fields.image.stringValue;
  if (cache) await cache.put(key, new Response(image)).catch(() => {});
  return image;
}

async function isSiteOwner() {
  try { await _artRequest(`/admins/${auth.currentUser.uid}`); return true; }
  catch (e) {
    if (e.status === 403 || e.status === 404) return false;
    throw e;
  }
}
