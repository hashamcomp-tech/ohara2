// Run with: node --test tests/test_sync.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../docs/app.js'), 'utf8');

// In-memory Firestore holding raw typed documents, keyed by uid.
function makeCloud() {
  const docs = {}, commits = [];
  const removed = [];
  const fetch = async (url, opts = {}) => {
    if (url.includes('accounts:delete')) { removed.push(JSON.parse(opts.body).idToken); return { ok: true }; }
    assert.match(url, /\/databases\/default\/documents/);
    assert.equal(opts.headers.Authorization, 'Bearer tok');
    if (opts.method === 'POST') {
      const w = JSON.parse(opts.body).writes[0];
      const uid = w.update.name.split('/').pop();
      commits.push(w);
      const doc = docs[uid] ??= {};
      for (const p of w.updateMask.fieldPaths) {
        const [, field, raw] = p.match(/^(\w+)\.`(.*)`$/);
        const slug = raw.replace(/\\(.)/g, '$1');
        (doc[field] ??= { mapValue: { fields: {} } }).mapValue.fields[slug] =
          w.update.fields[field].mapValue.fields[slug];
      }
      return { ok: true, json: async () => ({}) };
    }
    const doc = docs[url.split('/').pop()];
    return doc ? { ok: true, status: 200, json: async () => ({ fields: doc }) } : { ok: false, status: 404 };
  };
  return { docs, commits, removed, fetch };
}

function makeBrowser(cloud, uid) {
  const m = new Map();
  const localStorage = {
    getItem: k => m.has(k) ? m.get(k) : null,
    setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k),
  };
  const ctx = vm.createContext({
    localStorage, fetch: cloud.fetch, navigator: { onLine: true }, console,
    setTimeout: () => 1, clearTimeout: () => {}, document: { getElementById: () => null, addEventListener() {} },
    window: { addEventListener() {}, location: {} }, firebaseConfig: { projectId: 'p' },
    auth: { currentUser: { uid, getIdToken: async () => 'tok' } },
  });
  vm.runInContext(source, ctx);
  return { ctx, get: k => JSON.parse(localStorage.getItem(k)) };
}

test('progress moves from one device to another', async () => {
  const cloud = makeCloud();
  const mac = makeBrowser(cloud, 'u1'), phone = makeBrowser(cloud, 'u1');
  mac.ctx.saveProgress('shadow-slave', 12.5, 'A `quoted` title');
  await mac.ctx.pullFromCloud();
  await phone.ctx.pullFromCloud();
  assert.equal(phone.ctx.getProgress('shadow-slave').chapter, 12.5);
  assert.equal(phone.ctx.getProgress('shadow-slave').title, 'A `quoted` title');
  await phone.ctx.pullFromCloud();
  assert.equal(cloud.commits.length, 1, 'nothing new, nothing written');
});

test('older progress never replaces newer', async () => {
  const cloud = makeCloud();
  const a = makeBrowser(cloud, 'u1'), b = makeBrowser(cloud, 'u1');
  b.ctx.localStorage.setItem('ohara-progress', '{"n":{"chapter":1,"title":"","timestamp":5}}');
  a.ctx.saveProgress('n', 9, '');
  await a.ctx.pullFromCloud();
  await b.ctx.pullFromCloud();
  assert.equal(b.ctx.getProgress('n').chapter, 9);
  assert.equal(cloud.commits.length, 1);
});

test('a rating changed or cleared here beats the saved one', async () => {
  const cloud = makeCloud();
  const a = makeBrowser(cloud, 'u1'), b = makeBrowser(cloud, 'u1');
  a.ctx.saveRating('n', 3);
  await a.ctx.pullFromCloud();
  await b.ctx.pullFromCloud();
  b.ctx.saveRating('n', 0);
  await b.ctx.pullFromCloud();
  await a.ctx.pullFromCloud();
  assert.equal(a.ctx.getRating('n'), 0);
  assert.deepEqual(b.get('ohara-ratings-unsent'), {});
});

test('a second account in the same browser gets its own history', async () => {
  const cloud = makeCloud();
  const b = makeBrowser(cloud, 'u1');
  b.ctx.saveProgress('n', 4, '');
  await b.ctx.pullFromCloud();
  b.ctx.auth.currentUser.uid = 'u2';
  await b.ctx.pullFromCloud();
  assert.equal(b.ctx.getProgress('n'), null);
  assert.equal(cloud.docs.u2, undefined);
  b.ctx.auth.currentUser.uid = 'u1';
  await b.ctx.pullFromCloud();
  assert.equal(b.ctx.getProgress('n').chapter, 4);
});

test('a failed read keeps local data and the unsent mark', async () => {
  const cloud = makeCloud();
  const b = makeBrowser(cloud, 'u1');
  b.ctx.console = { warn() {} };
  b.ctx.fetch = async () => ({ ok: false, status: 403 });
  b.ctx.saveRating('n', 2);
  await b.ctx.pullFromCloud();
  assert.equal(b.ctx.getRating('n'), 2);
  assert.deepEqual(b.get('ohara-ratings-unsent'), { n: 1 });
});

function makeGuest(link) {
  const cloud = makeCloud(), b = makeBrowser(cloud, 'guest');
  const auth = b.ctx.auth;
  Object.assign(auth.currentUser, { isAnonymous: true, deleted: false, delete: async function () { this.deleted = true; } });
  const signIn = async () => ({ user: auth.currentUser = { uid: 'u1', getIdToken: async () => 'tok' } });
  return { cloud, b, guest: auth.currentUser, upgrade: () => b.ctx.upgradeGuest(link, signIn) };
}
const fails = code => async () => { throw Object.assign(new Error(code), { code }); };

test('a guest who creates an account keeps the same record', async () => {
  const { b, guest, upgrade } = makeGuest(async () => {});
  b.ctx.saveProgress('n', 4, '');
  await upgrade();
  assert.equal(b.ctx.auth.currentUser, guest);
  assert.equal(guest.deleted, false);
  assert.equal(b.ctx.getProgress('n').chapter, 4);
});

test('a guest who already has an account gets their progress added to it', async () => {
  const { cloud, b, guest, upgrade } = makeGuest(fails('auth/email-already-in-use'));
  const other = makeBrowser(cloud, 'u1');
  other.ctx.saveProgress('old', 2, '');
  await other.ctx.pullFromCloud();
  b.ctx.saveProgress('new', 7, '');
  await upgrade();
  assert.equal(b.ctx.getProgress('old').chapter, 2);
  await other.ctx.pullFromCloud();
  assert.equal(other.ctx.getProgress('new').chapter, 7);
  assert.equal(guest.deleted, false, 'guest.delete() would sign the new account out');
  assert.deepEqual(cloud.removed, ['tok']);
});

test('a failed upgrade leaves the guest as they were', async () => {
  const { b, guest, upgrade } = makeGuest(fails('auth/weak-password'));
  b.ctx.saveProgress('n', 4, '');
  await assert.rejects(upgrade, { code: 'auth/weak-password' });
  assert.equal(b.ctx.auth.currentUser, guest);
  assert.equal(guest.deleted, false);
  assert.equal(b.ctx.getProgress('n').chapter, 4);
});

test('signing out a guest clears only their own data', async () => {
  const { b, guest } = makeGuest();
  b.ctx.auth.signOut = async () => {};
  b.ctx.auth.currentUser = { uid: 'u1', getIdToken: async () => 'tok' };
  b.ctx.saveProgress('mine', 3, '');
  await b.ctx.pullFromCloud();
  b.ctx.auth.currentUser = guest;
  await b.ctx.pullFromCloud();
  b.ctx.saveProgress('guests', 1, '');
  await b.ctx.logout();
  assert.equal(guest.deleted, true);
  assert.equal(b.ctx.getProgress('guests'), null);
  assert.equal(b.get('ohara-progress:u1').mine.chapter, 3);
});
