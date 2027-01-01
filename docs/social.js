/* ── Ohara · social.js — friends and reading lounges ────────────────────
   Loaded after app.js. Who may read or change any of this is decided by
   firestore.rules, not by this file.

   people/<uid>     { name }                  the name friends see
   codes/<code>     { uid }                   the code people add you with
   friends/<a>_<b>  { users, from, accepted } a request, then a friendship
   lounges/<id>     { users, from, joined, progress: { <uid>: place } }

   A lounge holds its own copy of each reader's place in the novel they picked,
   which may be the same one or not. A friend never gets access to the rest.
*/

const _CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0, O, 1 or I

const _docName = path => `${_FS_DOCS}/${path}`;
const _fields  = data => _toFirestore(data).mapValue.fields;
const _docId   = name => name.split('/').pop();
const _commit  = (writes, user) => fsRequest(':commit', { writes }, user);

async function _query(collection, field, op, value, user) {
  const rows = await fsRequest(':runQuery', { structuredQuery: {
    from: [{ collectionId: collection }],
    where: { fieldFilter: { field: { fieldPath: field }, op, value: { stringValue: value } } },
  } }, user);
  return rows.filter(r => r.document).map(r => ({
    id: _docId(r.document.name),
    ..._fromFirestore({ mapValue: { fields: r.document.fields } }),
  }));
}

const otherOf = (doc, uid = auth.currentUser.uid) => doc.users.find(u => u !== uid);

// ── Names ────────────────────────────────────────────────────
async function publishName(name) {
  await _commit([{ update: { name: _docName(`people/${auth.currentUser.uid}`), fields: _fields({ name }) } }]);
}

// uid -> name, for everyone in `uids`
async function loadNames(uids) {
  const names = {};
  if (!uids.length) return names;
  const rows = await fsRequest(':batchGet', { documents: [...new Set(uids)].map(u => _docName(`people/${u}`)) });
  for (const { found, missing } of rows) {
    if (found) names[_docId(found.name)] = found.fields.name.stringValue;
    else if (missing) names[_docId(missing)] = 'Former reader'; // their account is gone
  }
  return names;
}

// ── Friend codes ─────────────────────────────────────────────
async function myFriendCode() {
  const uid = auth.currentUser.uid;
  const mine = await _query('codes', 'uid', 'EQUAL', uid);
  if (mine.length) return mine.map(c => c.id).sort()[0];
  const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => _CODE_CHARS[b % 32]).join('');
  await _commit([{
    update: { name: _docName(`codes/${code}`), fields: _fields({ uid }) },
    currentDocument: { exists: false },
  }]);
  return code;
}

const cleanCode = text => String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// { uid, name } of the code's owner, or null
async function lookUpCode(text) {
  const code = cleanCode(text);
  if (!/^[A-Z2-9]{8}$/.test(code)) return null;
  try {
    const uid = (await fsRequest(`/codes/${code}`)).fields.uid.stringValue;
    return { uid, code, name: (await loadNames([uid]))[uid] };
  } catch (e) {
    if (e.status === 404) return null;
    throw e;
  }
}

// ── Friends ──────────────────────────────────────────────────
function listFriends(user) { return _query('friends', 'users', 'ARRAY_CONTAINS', (user || auth.currentUser).uid, user); }

// Sends a request, or accepts the one they already sent.
// Returns 'sent', 'accepted', 'already-sent' or 'already-friends'.
async function addFriend({ uid, code }) {
  const me = auth.currentUser.uid;
  const existing = (await listFriends()).find(f => otherOf(f) === uid);
  if (existing) {
    if (existing.accepted) return 'already-friends';
    if (existing.from === me) return 'already-sent';
    await acceptFriend(existing);
    return 'accepted';
  }
  const users = [me, uid].sort();
  await _commit([{
    update: {
      name: _docName(`friends/${users.join('_')}`),
      fields: _fields({ users, from: me, accepted: false, code, at: Date.now() }),
    },
    currentDocument: { exists: false },
  }]);
  return 'sent';
}

function acceptFriend(friend) {
  return _commit([{
    update: { name: _docName(`friends/${friend.id}`), fields: _fields({ accepted: true }) },
    updateMask: { fieldPaths: ['accepted'] },
    currentDocument: { exists: true },
  }]);
}

// Declines a request, cancels one, or ends a friendship and its lounges
async function removeFriend(friend) {
  const uid = otherOf(friend);
  const shared = (await listLounges()).filter(l => l.users.includes(uid));
  await _commit([
    { delete: _docName(`friends/${friend.id}`) },
    ...shared.map(l => ({ delete: _docName(`lounges/${l.id}`) })),
  ]);
}

// ── Lounges ──────────────────────────────────────────────────
function listLounges(user) { return _query('lounges', 'users', 'ARRAY_CONTAINS', (user || auth.currentUser).uid, user); }

async function loadLounge(id) {
  try {
    const doc = await fsRequest(`/lounges/${encodeURIComponent(id)}`);
    return { id, ..._fromFirestore({ mapValue: { fields: doc.fields } }) };
  } catch (e) {
    // The rules refuse a lounge that isn't yours and one that is gone alike
    if (e.status === 403 || e.status === 404) return null;
    throw e;
  }
}

async function startLounge(friend) {
  const id = crypto.randomUUID();
  await _commit([{
    update: {
      name: _docName(`lounges/${id}`),
      fields: _fields({
        users: friend.users, from: auth.currentUser.uid,
        joined: false, novel: '', progress: {}, at: Date.now(),
      }),
    },
    currentDocument: { exists: false },
  }]);
  return id;
}

const isInvitation = l => !l.joined && l.from !== auth.currentUser.uid;

function _updateLounge(id, data, fieldPaths = Object.keys(data)) {
  return _commit([{
    update: { name: _docName(`lounges/${id}`), fields: _fields(data) },
    updateMask: { fieldPaths },
    currentDocument: { exists: true },
  }]);
}

function joinLounge(id)  { return _updateLounge(id, { joined: true }); }
function closeLounge(id) { return _commit([{ delete: _docName(`lounges/${id}`) }]); }

// Each reader picks their own novel, and their place names the one they picked.
// Lounges made before that have one shared `novel`, used until a reader picks.
function placeIn(lounge, uid) { return (lounge.progress || {})[uid] || null; }
function novelOf(lounge, uid) { return (placeIn(lounge, uid) || lounge).novel || ''; }

// This reader's place in `slug`, as a lounge stores it. `at` is 0 before they start.
function _myPlace(slug) {
  const mine = getProgress(slug);
  return mine
    ? { novel: slug, chapter: mine.chapter, title: String(mine.title || '').slice(0, 300), at: mine.timestamp }
    : { novel: slug, chapter: 0, title: '', at: 0 };
}

async function _savePlace(lounge, place) {
  const uid = auth.currentUser.uid;
  await _updateLounge(lounge.id, { progress: { [uid]: place } }, [`progress.\`${uid}\``]);
  lounge.progress = { ...lounge.progress, [uid]: place };
}

function pickNovel(lounge, slug) { return _savePlace(lounge, _myPlace(slug)); }

// Copies this reader's latest place into a lounge they have joined
async function sharePlace(lounge) {
  const uid = auth.currentUser.uid, slug = novelOf(lounge, uid);
  if (!slug || isInvitation(lounge)) return;
  const place = _myPlace(slug), shown = placeIn(lounge, uid);
  if (!shown || place.at > shown.at) await _savePlace(lounge, place);
}

// Called whenever a chapter is opened
async function shareProgress(slug) {
  if (typeof auth === 'undefined' || !auth.currentUser || !navigator.onLine) return;
  try {
    const lounges = (await listLounges()).filter(l => novelOf(l, auth.currentUser.uid) === slug);
    await Promise.all(lounges.map(sharePlace));
  } catch (e) { console.warn('[ohara] lounge not updated:', e); }
}

// The friends to show while reading `slug`: one for each lounge both have joined
// where it is this reader's pick
async function loungeReaders(slug) {
  const me = auth.currentUser.uid;
  const lounges = (await listLounges()).filter(l => l.joined && novelOf(l, me) === slug);
  const names = await loadNames(lounges.map(l => otherOf(l)));
  return lounges.sort((a, b) => b.at - a.at).map(l => {
    const uid = otherOf(l);
    return { lounge: l.id, name: names[uid], novel: novelOf(l, uid), place: placeIn(l, uid) };
  });
}

// ── Both ─────────────────────────────────────────────────────
// Friend requests and lounge invitations waiting for an answer
async function countWaiting() {
  if (!auth.currentUser) return 0;
  const [friends, lounges] = await Promise.all([listFriends(), listLounges()]);
  return friends.filter(f => !f.accepted && f.from !== auth.currentUser.uid).length
       + lounges.filter(isInvitation).length;
}

// Before a guest account is deleted: take it out of everyone's lists
async function leaveEverything(user) {
  const [friends, lounges, codes] = await Promise.all([
    listFriends(user), listLounges(user), _query('codes', 'uid', 'EQUAL', user.uid, user)]);
  const paths = [
    ...lounges.map(l => `lounges/${l.id}`), ...friends.map(f => `friends/${f.id}`),
    ...codes.map(c => `codes/${c.id}`), `people/${user.uid}`];
  await _commit(paths.map(p => ({ delete: _docName(p) })), user);
}

function timeAgo(ms) {
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return 'just now';
  const [n, unit] = min < 60 ? [min, 'minute'] : min < 1440 ? [Math.floor(min / 60), 'hour'] : [Math.floor(min / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

// Runs `refresh` every `seconds` while the page is in view, and on return to it
function keepFresh(refresh, seconds) {
  const tick = () => { if (!document.hidden && navigator.onLine) refresh(); };
  setInterval(tick, seconds * 1000);
  document.addEventListener('visibilitychange', tick);
}
