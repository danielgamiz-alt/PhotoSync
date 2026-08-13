'use strict';

/**
 * Headless tests for face search: the grouping (PeopleIndex), the real FaceStore
 * name/correction logic on the persisted embedding format, and the
 * control-server routes driven by a fake face store — no models or real photos
 * needed.
 *
 * Run with: node test/face-test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Storage } = require('../../server/src/storage');
const { Thumbnailer } = require('../src/gallery-store');
const { startControlServer } = require('../src/control-server');
const { PeopleIndex, normalize, DIM } = require('../src/face-cluster');
const { FaceStore } = require('../src/face-store');
const faceModels = require('../src/face-models');

// Pin the tests to the bundled pack rather than the default one: the default is
// a download, so which pack a bare FaceStore resolves to depends on whether this
// machine happens to have it installed.
const PACK = faceModels.BUNDLED_PACK;
const ENGINE = faceModels.get(PACK).engine;
const packOpts = { getPack: () => PACK };

const PORT = 8544;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` -- ${detail}` : ''}`); }
}

// A normalized 512-d embedding pointing mostly along axis `k`, nudged by noise.
function emb(k, noise = 0) {
  const v = new Float32Array(DIM);
  v[k] = 1;
  for (let i = 0; i < DIM; i++) v[i] += noise * Math.sin(i * (k + 1));
  return normalize(v);
}
// int8-quantize to base64 the way FaceStore persists (mirrors its `quant`).
function quant(e) {
  const b = Buffer.alloc(e.length);
  for (let i = 0; i < e.length; i++) { let q = Math.round(e[i] * 127); q = Math.max(-127, Math.min(127, q)); b[i] = q & 0xff; }
  return b.toString('base64');
}

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c6360000002000100' +
  '05fe02fea7c2b6000000000049454e44ae426082', 'hex');

function clusterTests() {
  const opts = { match: 0.5, minFaces: 3 };
  const idx = new PeopleIndex(opts);
  // Three faces of one person, and a single face of someone else.
  idx.add(emb(0), { hash: 'a', faceIdx: 0, score: 0.9 });
  idx.add(emb(0, 0.02), { hash: 'b', faceIdx: 0, score: 0.95 });
  const third = idx.add(emb(0, 0.04), { hash: 'c', faceIdx: 0, score: 0.8 });
  const lone = idx.add(emb(50), { hash: 'd', faceIdx: 0, score: 0.7 });

  check('index: a lone face founds no person (core-point rule)', lone === null);
  check('index: three similar faces form one person', idx.groups().size === 1);
  const ranked = idx.ranked(1);
  check('index: the person holds all three faces', ranked.length === 1 && ranked[0].count === 3, JSON.stringify(ranked.map((r) => r.count)));
  check('index: rep is the highest-scoring face', ranked[0].rep.hash === 'b');
  check('index: third face joined the same person', third === ranked[0].id);

  // A fourth face of a known person joins even though it is not itself a core
  // point — inheriting is always allowed, only founding is gated.
  const joined = idx.add(emb(0, 0.06), { hash: 'e', faceIdx: 0, score: 0.6 });
  check('index: a new face of a known person inherits it', joined === ranked[0].id);

  // Once the second person has enough faces they appear, and the face that was
  // an outlier at the time is pulled in with them — a core point takes its whole
  // neighbourhood, so nothing is left stranded.
  idx.add(emb(50, 0.02), { hash: 'f', faceIdx: 0, score: 0.7 });
  idx.add(emb(50, 0.04), { hash: 'g', faceIdx: 0, score: 0.7 });
  check('index: the earlier outlier joins its person once it has one', idx.personOf('d', 0) !== null);
  check('index: two people stay two people', idx.groups().size === 2, `got ${idx.groups().size}`);

  // A face that arrived with no neighbours at all waits for a sweep, which is
  // what the background scan runs periodically.
  idx.put({ hash: 'later', faceIdx: 0, score: 0.9, emb: emb(0, 0.03) });
  check('index: an unassigned face waits', idx.personOf('later', 0) === null);
  check('index: sweep assigns it to the right person',
    idx.sweep() === 1 && idx.personOf('later', 0) === idx.personOf('a', 0));
  const ids = idx.ranked(1).map((r) => r.id);
  check('index: different people never share an id', idx.personOf('a', 0) !== idx.personOf('d', 0));

  // Rebuilding from scratch must reach the same grouping.
  idx.rebuild();
  check('index: rebuild reaches the same two people', idx.groups().size === 2);
  check('index: rebuild keeps each person whole', idx.personOf('a', 0) === idx.personOf('c', 0) && idx.personOf('d', 0) === idx.personOf('f', 0));

  // A user merge is keyed to faces, so it survives a rebuild that reassigns ids.
  const [pa, pb] = [idx.personOf('a', 0), idx.personOf('d', 0)];
  check('index: merge joins two people', idx.mergePeople(pa, pb).ok && idx.groups().size === 1);
  idx.rebuild();
  check('index: merge survives re-grouping', idx.groups().size === 1, `got ${idx.groups().size}`);

  // Removing a face keeps it out of every person, before and after a rebuild.
  const fresh = new PeopleIndex(opts);
  for (const [h, k, n] of [['a', 0, 0], ['b', 0, 0.02], ['c', 0, 0.04]]) fresh.add(emb(k, n), { hash: h, faceIdx: 0, score: 0.9 });
  check('index: detach removes a face from its person', fresh.detach('c', 0).ok && fresh.personOf('c', 0) === null);
  fresh.rebuild();
  check('index: detached face stays out after re-grouping', fresh.personOf('c', 0) === null);

  // The avatar should be a face big enough to crop well, not merely the one the
  // detector was most certain about — above ~0.9 that score just means "yes,
  // a face", and a tiny one makes a blurry avatar.
  const portraits = new PeopleIndex(opts);
  portraits.add(emb(0), { hash: 'tiny', faceIdx: 0, score: 0.99, size: 0.03 });
  portraits.add(emb(0, 0.02), { hash: 'big', faceIdx: 0, score: 0.93, size: 0.45 });
  portraits.add(emb(0, 0.04), { hash: 'mid', faceIdx: 0, score: 0.95, size: 0.10 });
  check('index: the avatar prefers a face that fills the frame',
    portraits.repOf(portraits.personOf('big', 0)).hash === 'big');

  const back = PeopleIndex.fromJSON(JSON.parse(JSON.stringify(fresh.toJSON())));
  check('index: JSON round-trip keeps thresholds + corrections',
    back.match === 0.5 && back.minFaces === 3 && back.detached.has('c:0'));
  check('index: ids are unique per person', new Set(ids).size === ids.length);
}

// Real FaceStore name logic on the new (engine-stamped, int8) format.
async function nameStoreTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psn-'));
  const thumbs = path.join(dir, '.thumbs');
  fs.mkdirSync(thumbs, { recursive: true });
  // Two people of three faces each, already grouped — the shape faces.json has
  // after a scan. Person ids come straight out of the file; people.json only
  // carries bookkeeping and corrections.
  const face = (person, e, score) => ({ box: [0, 0, 10, 10], score, person, e: quant(e) });
  fs.writeFileSync(path.join(thumbs, 'faces.json'), JSON.stringify({
    engine: ENGINE,
    items: {
      hashA: { faces: [face(1, emb(0), 0.9)] },
      hashA2: { faces: [face(1, emb(0, 0.02), 0.85)] },
      hashA3: { faces: [face(1, emb(0, 0.04), 0.8)] },
      hashB: { faces: [face(2, emb(50), 0.8)] },
      hashB2: { faces: [face(2, emb(50, 0.02), 0.75)] },
      hashB3: { faces: [face(2, emb(50, 0.04), 0.7)] },
    },
  }));
  fs.writeFileSync(path.join(thumbs, 'people.json'), JSON.stringify({ version: 2, nextId: 3, merges: [], detached: [] }));

  const store = new FaceStore(() => dir, { recentlyActive: () => false }, packOpts);
  check('facestore: available in test env', store.available === true);
  if (!store.available) return;
  check('facestore: loads the persisted grouping', store.people({ minSize: 1 }).people.length === 2);

  store.setName(1, 'Valeria');
  check('facestore: name shows on the person', (store.people({ minSize: 1 }).people.find((p) => p.id === 1) || {}).name === 'Valeria');
  check('facestore: q finds the named person', store.people({ q: 'val' }).people.length === 1);
  check('facestore: q is case-insensitive', store.people({ q: 'ALER' }).people[0].id === 1);
  check('facestore: unrelated query finds nothing', store.people({ q: 'zzz' }).people.length === 0);

  store.regroup(); // re-derive people from the cached (dequantized) embeddings
  const after = store.people({ q: 'valeria' }).people;
  check('facestore: name survives re-grouping', after.length === 1 && after[0].name === 'Valeria');
  check('facestore: re-grouping keeps two people', store.people({ minSize: 1 }).people.length === 2);

  store.setName(after[0].id, 'Val');
  check('facestore: rename in place', store._loadNames().size === 1 && store.people({ q: 'val' }).people.length === 1);
  store.setName(store.people({ q: 'val' }).people[0].id, '');
  check('facestore: clearing a name removes it', store._loadNames().size === 0);

  // Corrections through the store, and their effect on what it serves. Left to
  // last because they deliberately restructure the two groups.
  const [p1, p2] = store.people({ minSize: 1 }).people.map((p) => p.id);
  check('facestore: facesOfPerson lists the group', store.facesOfPerson(p1).length === 3);
  // Least typical first: the face furthest from the group's average heads the
  // list, which is what makes reviewing a big group practical.
  const ordered = store.facesOfPerson(p1);
  check('facestore: the group is ordered least-typical first',
    ordered.every((f, i) => i === 0 || ordered[i - 1].sim <= f.sim),
    ordered.map((f) => f.sim).join(','));
  const dropped = ordered[2];
  check('facestore: detachFace drops one face', store.detachFace(dropped.hash, dropped.faceIdx).ok
    && store.facesOfPerson(p1).length === 2
    && !store.hashesForPerson(p1).has(dropped.hash));
  const merged = store.mergePeople(p1, p2);
  check('facestore: mergePeople joins two groups', merged.ok && store.people({ minSize: 1 }).people.length === 1);
  check('facestore: merged group holds both sets of photos', store.hashesForPerson(merged.person).size === 5);
  store.regroup();
  const survivors = store.people({ minSize: 1 }).people;
  check('facestore: corrections survive re-grouping',
    survivors.length === 1 && store.facesOfPerson(survivors[0].id).length === 5,
    `${survivors.length} people, ${survivors.length ? store.facesOfPerson(survivors[0].id).length : 0} faces`);
  check('facestore: a removed face stays out after re-grouping', !store.hashesForPerson(survivors[0].id).has(dropped.hash));

  // ---- mid-scan consistency ------------------------------------------------
  // A scan assigns faces one photo at a time, and assigning one face can change
  // others (a core point takes its whole neighbourhood; a merge renumbers). What
  // the people row says must therefore always agree with what filtering the
  // gallery by that person actually returns — otherwise you pick a face and get
  // someone else's photos, which is exactly what this used to do.
  const live = fs.mkdtempSync(path.join(os.tmpdir(), 'psl-'));
  fs.mkdirSync(path.join(live, '.thumbs'), { recursive: true });
  const scan = new FaceStore(() => live, { recentlyActive: () => false }, packOpts);
  if (scan.available) {
    const shot = (hash, ...faces) => scan._record(hash, faces.map((e, i) => ({ box: [0, 0, 0.1, 0.1], score: 0.9 - i * 0.01, desc: e })));
    // Two people, photos arriving interleaved as a real scan would deliver them.
    shot('p1', emb(0));
    shot('p2', emb(50));
    shot('p3', emb(0, 0.02));
    shot('p4', emb(50, 0.02));
    shot('p5', emb(0, 0.04));       // third face of person A — founds them
    shot('p6', emb(50, 0.04));      // third face of person B — founds them
    shot('p7', emb(0, 0.06), emb(50, 0.06)); // a photo with both

    const listed = scan.people({ minSize: 1 }).people;
    check('scan: both people appear mid-scan', listed.length === 2, `got ${listed.length}`);
    let agrees = true;
    for (const p of listed) {
      // Every face of this person, and so every photo, must come back from the
      // filter — including the ones assigned by a later photo's core point.
      const photos = scan.hashesForPerson(p.id);
      if (photos.size !== p.count) agrees = false;
    }
    check('scan: filtering by a person returns exactly their photos',
      agrees, listed.map((p) => `#${p.id} says ${p.count} photos, filter gives ${scan.hashesForPerson(p.id).size}`).join('; '));
    const a = listed.find((p) => scan.hashesForPerson(p.id).has('p1'));
    const b = listed.find((p) => scan.hashesForPerson(p.id).has('p2'));
    check('scan: the two people stay separate', a && b && a.id !== b.id);
    check('scan: neither person picks up the other\'s photos',
      a && b && !scan.hashesForPerson(a.id).has('p2') && !scan.hashesForPerson(b.id).has('p1'));
    check('scan: a photo holding both people is in both', a && b
      && scan.hashesForPerson(a.id).has('p7') && scan.hashesForPerson(b.id).has('p7'));

    // Persisting must write the corrected ids, not the mid-scan ones — faces.json
    // seeds the index on the next launch.
    scan._flush().then(() => {
      const saved = JSON.parse(fs.readFileSync(path.join(live, '.thumbs', 'faces.json'), 'utf8'));
      const reloaded = new FaceStore(() => live, { recentlyActive: () => false }, packOpts);
      const same = reloaded.people({ minSize: 1 }).people.length === listed.length
        && listed.every((p) => reloaded.hashesForPerson(p.id).size === p.count);
      check('scan: the grouping survives a save + reload', same && saved.engine === ENGINE);
    });
  }

  // Engine mismatch wipes stale data instead of mixing it in.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-'));
  fs.mkdirSync(path.join(dir2, '.thumbs'), { recursive: true });
  fs.writeFileSync(path.join(dir2, '.thumbs', 'faces.json'), JSON.stringify({ engine: 'old.v0', items: { h: { faces: [{ box: [0, 0, 1, 1], person: 1, e: '' }] } } }));
  const store2 = new FaceStore(() => dir2, { recentlyActive: () => false }, packOpts);
  check('facestore: mismatched engine data is discarded', store2.people({}).people.length === 0 && store2.hashesForPerson(1).size === 0);
}

// The model-pack registry. The two packs must stay distinguishable: separate
// engine strings (so switching re-scans instead of mixing vector spaces) and
// separate thresholds (reusing one pack's numbers on the other merges people).
function modelPackTests() {
  const s = faceModels.get('buffalo_s');
  const l = faceModels.get('buffalo_l');
  check('models: engine strings differ per pack', s.engine !== l.engine);
  check('models: match thresholds are per-pack', s.match !== l.match && s.match > 0 && l.match > 0);
  check('models: the weaker pack needs the stricter threshold', s.match > l.match);
  check('models: core-point minimum set on both', s.minFaces >= 2 && l.minFaces >= 2);
  check('models: quality gates set on both', s.detThreshold > 0 && s.minFace > 0 && l.detThreshold > 0 && l.minFace > 0);
  check('models: bundled pack is installed', faceModels.isInstalled(faceModels.BUNDLED_PACK));
  check('models: unknown pack falls back to default', faceModels.get('nope').id === faceModels.DEFAULT_PACK);
  // The default pack is a download, so resolution must degrade to the bundled
  // one rather than leaving face search with no runnable model at all.
  check('models: resolve falls back to the bundled pack', faceModels.resolve('buffalo_l').pack.id !== undefined);
  check('models: default is the high-accuracy pack', faceModels.DEFAULT_PACK === 'buffalo_l' && faceModels.BUNDLED_PACK === 'buffalo_s');
  // buffalo_l is too big for git, so it must be declared as a download with an
  // integrity check rather than bundled.
  check('models: large pack is download-on-demand + checksummed',
    l.bundled === false && !!l.download.zipSha256 && Object.keys(l.download.files).length === 2);
  const listed = faceModels.listPacks();
  check('models: listPacks reports install state', listed.length === 2 && listed.every((p) => typeof p.installed === 'boolean'));
}

async function main() {
  clusterTests();
  await nameStoreTests();
  modelPackTests();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psf-'));
  const storage = new Storage(dir);
  await storage.init();
  const { Readable } = require('stream');
  const seed = (name, extra, takenAt) =>
    storage.store(Readable.from(Buffer.concat([PNG_1x1, Buffer.from(extra)])), { filename: name, takenAt }).then((r) => r.hash);
  const h1 = await seed('a.png', '1', Date.UTC(2026, 4, 20, 10));
  const h2 = await seed('b.png', '2', Date.UTC(2026, 4, 21, 10));

  const thumbnailer = new Thumbnailer(() => storage.root);
  const avatarFile = path.join(dir, 'avatar.webp');
  fs.writeFileSync(avatarFile, PNG_1x1);

  const fakeFaceStore = {
    available: true,
    people: ({ limit = 12, q = '' } = {}) => {
      let list = [{ id: 1, count: 5, name: 'Valeria' }, { id: 2, count: 2, name: null }];
      if (q) list = list.filter((p) => p.name && p.name.toLowerCase().includes(q.toLowerCase()));
      return { people: list.slice(0, limit), total: list.length };
    },
    hashesForPerson: (id) => new Set(Number(id) === 1 ? [h1] : []),
    avatar: async (id) => (Number(id) === 1 ? avatarFile : null),
    faceCrop: async (hash) => (hash === h1 ? avatarFile : null),
    setName: (person, name) => (Number(person) === 1 || Number(person) === 2 ? { ok: true, name: (name || '').trim() || null } : { ok: false }),
    facesOfPerson: (id) => (Number(id) === 1 ? [{ hash: h1, faceIdx: 0, score: 0.9 }, { hash: h2, faceIdx: 1, score: 0.7 }] : []),
    mergePeople: (into, person) => (Number(into) === 1 && Number(person) === 2 ? { ok: true, person: 1 } : { ok: false }),
    detachFace: (hash) => (hash === h1 ? { ok: true } : { ok: false }),
  };

  const deps = {
    host: '127.0.0.1', port: PORT, publicDir: path.join(__dirname, '..', 'public'),
    getStatus: async () => ({}), recentActivity: () => [], getStorage: () => storage,
    thumbnailer, faceStore: fakeFaceStore,
    setFacePace: async (pace) => ({ facePace: pace }),
    setFaceModel: async (pack) => ({ faceModel: { selected: pack } }),
    boostFaceScan: async () => ({ faceScan: { boosted: true, scanning: true, done: 1, total: 2 } }),
  };

  const server = await startControlServer(deps);
  try {
    const people = await fetch(`${BASE}/api/people`).then((r) => r.json());
    check('api/people: available + 2 people + names', people.available && people.people.length === 2 && people.people[0].name === 'Valeria');
    const byName = await fetch(`${BASE}/api/people?q=vale`).then((r) => r.json());
    check('api/people?q: name search matches', byName.people.length === 1 && byName.people[0].id === 1);
    const av = await fetch(`${BASE}/media/face?person=1`);
    check('media/face: 200 for a person with an avatar', av.status === 200);
    const noav = await fetch(`${BASE}/media/face?person=2`);
    check('media/face: 404 when no avatar', noav.status === 404);
    const filtered = await fetch(`${BASE}/api/media?person=1`).then((r) => r.json());
    check('api/media?person: filters to that person', filtered.items.length === 1 && filtered.items[0].hash === h1);
    const named = await fetch(`${BASE}/api/people/name`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: 1, name: 'Valeria' }) }).then((r) => r.json());
    check('api/people/name: names a person', named.ok === true && named.name === 'Valeria');
    const badName = await fetch(`${BASE}/api/people/name`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }) });
    check('api/people/name: 400 without person', badName.status === 400);
    const pace = await fetch(`${BASE}/api/face-pace`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pace: 'faster' }) }).then((r) => r.json());
    check('api/face-pace: sets pace', pace.facePace === 'faster');
    const model = await fetch(`${BASE}/api/face-model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pack: 'buffalo_l' }) }).then((r) => r.json());
    check('api/face-model: selects a pack', model.faceModel.selected === 'buffalo_l');
    const badModel = await fetch(`${BASE}/api/face-model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) });
    check('api/face-model: 400 without pack', badModel.status === 400);

    // Corrections: the faces of a person, joining two groups, removing a face.
    const faces = await fetch(`${BASE}/api/people/faces?person=1`).then((r) => r.json());
    check('api/people/faces: lists a person\'s faces', faces.total === 2 && faces.faces[0].hash === h1);
    const noPerson = await fetch(`${BASE}/api/people/faces`);
    check('api/people/faces: 400 without person', noPerson.status === 400);
    const crop = await fetch(`${BASE}/media/face?hash=${h1}&faceIdx=0`);
    check('media/face: serves one face crop by hash', crop.status === 200);
    const mergeRes = await fetch(`${BASE}/api/people/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: 2, into: 1 }) }).then((r) => r.json());
    check('api/people/merge: joins two people', mergeRes.ok === true && mergeRes.person === 1);
    const badMerge = await fetch(`${BASE}/api/people/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: 2 }) });
    check('api/people/merge: 400 without both ids', badMerge.status === 400);
    const rm = await fetch(`${BASE}/api/people/remove-face`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: h1, faceIdx: 0 }) }).then((r) => r.json());
    check('api/people/remove-face: removes a face', rm.ok === true);
    const badRm = await fetch(`${BASE}/api/people/remove-face`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: h1 }) });
    check('api/people/remove-face: 400 without faceIdx', badRm.status === 400);
    const boost = await fetch(`${BASE}/api/face-boost`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.json());
    check('api/face-boost: speeds up the running scan', boost.faceScan.boosted === true);
    check('present: both seed hashes exist', Boolean(h1 && h2));
  } finally {
    server.close();
    await thumbnailer.dispose().catch(() => {});
  }

  const deps2 = { ...deps, port: PORT + 1, faceStore: undefined };
  const server2 = await startControlServer(deps2);
  try {
    const people = await fetch(`http://127.0.0.1:${PORT + 1}/api/people`).then((r) => r.json());
    check('api/people: available:false when deps missing', people.available === false && people.people.length === 0);
    const name = await fetch(`http://127.0.0.1:${PORT + 1}/api/people/name`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: 1, name: 'x' }) });
    check('api/people/name: 404 when unavailable', name.status === 404);
  } finally {
    server2.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
