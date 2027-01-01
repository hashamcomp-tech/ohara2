/* ── Ohara · social.js — friends and reading lounges ────────────────────
   Loaded after app.js. Who may read or change any of this is decided by
   firestore.rules, not by this file.

   people/<uid>     { name }                  the name friends see
   codes/<code>     { uid }                   the code people add you with
   friends/<a>_<b>  { users, from, accepted } a request, then a friendship
   lounges/<id>     { users, from, joined, novel, progress: { <uid>: place } }

   A lounge holds its own copy of each reader's place in its novel, so a friend
   never gets access to the rest of your reading.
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

function joinLounge(id)            { return _updateLounge(id, { joined: true }); }
function setLoungeNovel(id, novel) { return _updateLounge(id, { novel }); }
function closeLounge(id)           { return _commit([{ delete: _docName(`lounges/${id}`) }]); }

// A reader's place in the lounge's novel. Places carry the novel they belong to,
// so one saved just before the novel changed is not mistaken for the new one.
function placeIn(lounge, uid) {
  const place = (lounge.progress || {})[uid];
  return place && lounge.novel && place.novel === lounge.novel ? place : null;
}

// Copies this reader's place into a lounge they have joined. True if it changed.
async function sharePlace(lounge) {
  const uid = auth.currentUser.uid;
  const mine = lounge.novel && getProgress(lounge.novel);
  if (!mine || isInvitation(lounge)) return false;
  const shown = placeIn(lounge, uid);
  if (shown && shown.at >= mine.timestamp) return false;
  const place = {
    novel: lounge.novel, chapter: mine.chapter,
    title: String(mine.title || '').slice(0, 300), at: mine.timestamp,
  };
  await _updateLounge(lounge.id, { progress: { [uid]: place } }, [`progress.\`${uid}\``]);
  lounge.progress = { ...lounge.progress, [uid]: place };
  return true;
}

// Called whenever a chapter is opened
async function shareProgress(slug) {
  if (typeof auth === 'undefined' || !auth.currentUser || !navigator.onLine) return;
  try {
    const lounges = (await listLounges()).filter(l => l.novel === slug);
    await Promise.all(lounges.map(sharePlace));
  } catch (e) { console.warn('[ohara] lounge not updated:', e); }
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
