// Friends and lounges, run against the real firestore.rules in the emulator:
//   npx firebase-tools@14 emulators:exec --only firestore --project demo-ohara "node --test tests/test_social.js"
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = ['app.js', 'social.js']
  .map(f => fs.readFileSync(path.join(__dirname, '../docs', f), 'utf8')).join('\n');

const host = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT = 'demo-ohara';
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
let run = 0;
const RUN = Date.now().toString(36); // a running emulator keeps the last run's data

function reader(name) {
  const uid = `${name}${++run}x${RUN}`, m = new Map();
  const token = `${b64({ alg: 'none' })}.${b64({
    sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
    iat: 1, exp: 4102444800 })}.`;
  const ctx = vm.createContext({
    console, crypto: globalThis.crypto, document: {}, navigator: { onLine: true },
    setTimeout: () => 1, clearTimeout() {}, window: { addEventListener() {}, location: {} },
    fetch: (url, opts) => fetch(url.replace('https://firestore.googleapis.com', `http://${host}`), opts),
    localStorage: { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) },
    firebaseConfig: { projectId: PROJECT },
    auth: { currentUser: { uid, getIdToken: async () => token } },
  });
  vm.runInContext(source, ctx);
  return Object.assign(ctx, { uid });
}

const refused = p => assert.rejects(p, { status: 403 });

async function pair() {
  const ann = reader('ann'), bob = reader('bob');
  for (const r of [ann, bob]) await r.publishName(r.uid);
  await ann.addFriend(await ann.lookUpCode(await bob.myFriendCode()));
  await bob.acceptFriend((await bob.listFriends())[0]);
  return { ann, bob, friend: (await ann.listFriends())[0] };
}

async function lounge() {
  const p = await pair();
  const id = await p.ann.startLounge(p.friend);
  await p.ann.pickNovel({ id }, 'shadow-slave');
  return { ...p, id };
}

test('a request needs the code, and only the other person can accept it', async () => {
  const ann = reader('ann'), bob = reader('bob'), eve = reader('eve');
  await bob.publishName('Bob');
  const code = await bob.myFriendCode();
  assert.equal(await bob.myFriendCode(), code);
  const found = await ann.lookUpCode(` ${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`);
  assert.equal(found.name, 'Bob');
  assert.equal(await ann.lookUpCode('ZZZZZZZZ'), null);

  await refused(ann.addFriend({ uid: bob.uid, code: await ann.myFriendCode() }));
  await refused(eve.addFriend({ uid: ann.uid, code }));
  assert.equal(await ann.addFriend(found), 'sent');
  assert.equal(await ann.addFriend(found), 'already-sent');
  const [request] = await bob.listFriends();
  await refused(ann.acceptFriend(request));
  await refused(eve.acceptFriend(request));
  await refused(ann.startLounge(request));
  await bob.acceptFriend(request);
  assert.equal(await ann.addFriend(found), 'already-friends');
  assert.equal((await eve.listFriends()).length, 0);
});

test('two people who add each other become friends', async () => {
  const ann = reader('ann'), bob = reader('bob');
  for (const r of [ann, bob]) await r.publishName(r.uid);
  await ann.addFriend(await ann.lookUpCode(await bob.myFriendCode()));
  assert.equal(await bob.addFriend(await bob.lookUpCode(await ann.myFriendCode())), 'accepted');
});

test('each friend picks a novel and sees the other\'s chapter in theirs only', async () => {
  const { ann, bob, id } = await lounge();
  bob.saveProgress('reverend-insanity', 900, 'Secret');
  bob.saveProgress('shadow-slave', 40, 'Forty');
  await bob.shareProgress('shadow-slave');
  assert.equal(ann.placeIn(await ann.loadLounge(id), bob.uid), null, 'not shared before joining');

  await bob.joinLounge(id);
  await bob.shareProgress('shadow-slave');
  assert.equal(ann.placeIn(await ann.loadLounge(id), bob.uid), null, 'not shared before picking');
  await bob.pickNovel({ id }, 'super-gene');
  assert.equal(ann.placeIn(await ann.loadLounge(id), bob.uid).at, 0, 'picked, not started');
  bob.saveProgress('super-gene', 40, 'Forty');
  await bob.shareProgress('super-gene');
  await bob.shareProgress('reverend-insanity');
  ann.saveProgress('shadow-slave', 52, 'Fifty-two');
  await ann.shareProgress('shadow-slave');
  const seen = await ann.loadLounge(id);
  assert.equal(ann.placeIn(seen, bob.uid).chapter, 40);
  assert.equal(ann.novelOf(seen, bob.uid), 'super-gene');
  assert.equal(ann.novelOf(seen, ann.uid), 'shadow-slave');
  assert.equal(ann.placeIn(seen, ann.uid).chapter, 52);
  assert.doesNotMatch(JSON.stringify(seen), /reverend|Secret/);

  await bob.pickNovel({ id }, 'shadow-slave');
  const now = ann.placeIn(await ann.loadLounge(id), bob.uid);
  assert.equal(now.novel, 'shadow-slave');
  assert.equal(now.chapter, 40, 'a novel already started keeps its place');
});

test('while reading your pick, you see the friends in its lounges', async () => {
  const { ann, bob, id } = await lounge();
  assert.equal((await ann.loungeReaders('shadow-slave')).length, 0, 'not before they join');
  await bob.joinLounge(id);
  await bob.pickNovel({ id }, 'super-gene');
  const [seen, ...more] = await ann.loungeReaders('shadow-slave');
  assert.equal(more.length, 0);
  assert.equal(seen.lounge, id);
  assert.equal(seen.name, bob.uid);
  assert.equal(seen.novel, 'super-gene');
  assert.equal((await ann.loungeReaders('super-gene')).length, 0, 'not in a novel you did not pick');
});

test('a lounge from before, with one shared novel, still works', async () => {
  const { ann, bob, friend } = await pair();
  const id = await ann.startLounge(friend);
  await ann._updateLounge(id, { novel: 'shadow-slave' });
  await bob.joinLounge(id);
  assert.equal(bob.novelOf(await bob.loadLounge(id), bob.uid), 'shadow-slave');
  bob.saveProgress('shadow-slave', 9, 'Nine');
  await bob.shareProgress('shadow-slave');
  await bob.pickNovel({ id }, 'super-gene');
  const seen = await ann.loadLounge(id);
  assert.equal(ann.novelOf(seen, bob.uid), 'super-gene');
  assert.equal(ann.novelOf(seen, ann.uid), 'shadow-slave');
});

test('a lounge is closed to everyone else, and to tampering', async () => {
  const { ann, bob, id } = await lounge();
  const eve = reader('eve');
  assert.equal(await eve.loadLounge(id), null);
  await refused(eve.joinLounge(id));
  await refused(eve.closeLounge(id));
  await refused(eve.fsRequest(`/users/${ann.uid}`));
  await refused(ann.fsRequest(`/users/${bob.uid}`));
  await refused(eve.fsRequest('/lounges'));
  await refused(eve.fsRequest('/codes'));
  await refused(eve.fsRequest('/people'));

  await refused(bob.pickNovel({ id }, 'x'));
  await refused(ann.joinLounge(id));
  await bob.joinLounge(id);
  const place = { novel: 'shadow-slave', chapter: 1, title: '', at: 1 };
  const write = (uid, p) => ann._updateLounge(id, { progress: { [uid]: p } }, [`progress.\`${uid}\``]);
  await refused(write(bob.uid, place));
  await refused(write(ann.uid, { ...place, chapter: '<b>1</b>' }));
  await refused(write(ann.uid, { ...place, extra: 1 }));
  await write(ann.uid, place);
  await refused(ann._updateLounge(id, { users: [ann.uid, eve.uid] }));
});

test('ending a friendship closes its lounges and blocks new ones', async () => {
  const { ann, bob, id, friend } = await lounge();
  await bob.removeFriend(friend);
  assert.equal(await ann.loadLounge(id), null);
  assert.equal((await ann.listFriends()).length, 0);
  await refused(ann.startLounge(friend));
});

test('a guest who leaves disappears from everyone\'s lists', async () => {
  const { ann, bob, id } = await lounge();
  const code = await bob.myFriendCode();
  assert.equal(await bob.countWaiting(), 1);
  await bob.leaveEverything(bob.auth.currentUser);
  assert.equal(await ann.loadLounge(id), null);
  assert.equal((await ann.listFriends()).length, 0);
  assert.equal(await ann.lookUpCode(code), null);
  assert.equal((await ann.loadNames([bob.uid]))[bob.uid], 'Former reader');
});

test('opening a chapter shares it right away', async () => {
  const { ann, bob, id } = await lounge();
  await bob.joinLounge(id);
  await bob.pickNovel({ id }, 'shadow-slave');
  let shared;
  const share = bob.shareProgress;
  bob.shareProgress = slug => (shared = share(slug));
  bob.saveProgress('shadow-slave', 7, 'Seven');
  await shared;
  assert.equal(ann.placeIn(await ann.loadLounge(id), bob.uid).chapter, 7);
});
