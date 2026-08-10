'use strict';

/**
 * Headless tests for face search: the cosine clustering (Clusterer), the real
 * FaceStore name logic on the new embedding format, and the control-server
 * routes driven by a fake face store — no models or real photos needed.
 *
 * Run with: node test/face-test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Storage } = require('../../server/src/storage');
const { Thumbnailer } = require('../src/gallery-store');
const { startControlServer } = require('../src/control-server');
const { Clusterer, normalize, DIM } = require('../src/face-cluster');
const { FaceStore } = require('../src/face-store');
const faceModels = require('../src/face-models');

// The bundled pack is what a default FaceStore runs, so its engine string is
// what freshly-written face data must carry.
const ENGINE = faceModels.get('buffalo_s').engine;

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
  const c = new Clusterer({ join: 0.5, merge: 0.46 });
  const a0 = emb(0), a1 = emb(0, 0.02), a2 = emb(0, 0.04), b0 = emb(50);
  c.add(a0, { hash: 'a', faceIdx: 0, score: 0.9 });
  c.add(a1, { hash: 'b', faceIdx: 0, score: 0.95 });
  c.add(a2, { hash: 'c', faceIdx: 0, score: 0.8 });
  c.add(b0, { hash: 'd', faceIdx: 0, score: 0.7 });
  check('cluster: similar faces merge, different split', c.clusters.length === 2, `got ${c.clusters.length}`);
  const ranked = c.ranked(1);
  check('cluster: ranked by size', ranked[0].count === 3 && ranked[1].count === 1);
  check('cluster: rep is highest-scoring member', ranked[0].rep.hash === 'b');
  check('cluster: nearest finds the close cluster', c.nearest(emb(0, 0.03)) === ranked[0].id);
  check('cluster: nearest rejects a far vector', c.nearest(emb(200)) === null);

  const back = Clusterer.fromJSON(JSON.parse(JSON.stringify(c.toJSON())));
  check('cluster: JSON round-trip preserves clusters + centroids', back.clusters.length === 2 && back.nearest(emb(0, 0.03)) === ranked[0].id);

  const rebuilt = Clusterer.rebuild([
    { hash: 'a', faceIdx: 0, score: 0.5, emb: emb(0) },
    { hash: 'd', faceIdx: 0, score: 0.9, emb: emb(50) },
    { hash: 'b', faceIdx: 0, score: 0.8, emb: emb(0, 0.02) },
  ], { join: 0.5, merge: 0.46 });
  check('cluster: rebuild groups the same way', rebuilt.clusters.length === 2);
}

// Real FaceStore name logic on the new (engine-stamped, int8) format.
function nameStoreTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psn-'));
  const thumbs = path.join(dir, '.thumbs');
  fs.mkdirSync(thumbs, { recursive: true });
  const eA = emb(0), eB = emb(50);
  fs.writeFileSync(path.join(thumbs, 'faces.json'), JSON.stringify({
    engine: ENGINE,
    items: {
      hashA: { faces: [{ box: [0, 0, 10, 10], score: 0.9, person: 1, e: quant(eA) }] },
      hashB: { faces: [{ box: [0, 0, 10, 10], score: 0.8, person: 2, e: quant(eB) }] },
    },
  }));
  const seed = new Clusterer({ join: 0.5, merge: 0.46 });
  seed.add(eA, { hash: 'hashA', faceIdx: 0, score: 0.9 });
  seed.add(eB, { hash: 'hashB', faceIdx: 0, score: 0.8 });
  fs.writeFileSync(path.join(thumbs, 'people.json'), JSON.stringify(seed.toJSON()));

  const store = new FaceStore(() => dir, { recentlyActive: () => false });
  check('facestore: available in test env', store.available === true);
  if (!store.available) return;

  store.setName(1, 'Valeria');
  check('facestore: name shows on the person', (store.people({ minSize: 1 }).people.find((p) => p.id === 1) || {}).name === 'Valeria');
  check('facestore: q finds the named person', store.people({ q: 'val' }).people.length === 1);
  check('facestore: q is case-insensitive', store.people({ q: 'ALER' }).people[0].id === 1);
  check('facestore: unrelated query finds nothing', store.people({ q: 'zzz' }).people.length === 0);

  store._recompute(); // re-cluster from the cached (dequantized) embeddings
  const after = store.people({ q: 'valeria' }).people;
  check('facestore: name survives re-clustering', after.length === 1 && after[0].name === 'Valeria');

  store.setName(after[0].id, 'Val');
  check('facestore: rename in place', store._loadNames().size === 1 && store.people({ q: 'val' }).people.length === 1);
  store.setName(store.people({ q: 'val' }).people[0].id, '');
  check('facestore: clearing a name removes it', store._loadNames().size === 0);

  // Engine mismatch wipes stale data instead of mixing it in.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-'));
  fs.mkdirSync(path.join(dir2, '.thumbs'), { recursive: true });
  fs.writeFileSync(path.join(dir2, '.thumbs', 'faces.json'), JSON.stringify({ engine: 'old.v0', items: { h: { faces: [{ box: [0, 0, 1, 1], person: 1, e: '' }] } } }));
  const store2 = new FaceStore(() => dir2, { recentlyActive: () => false });
  check('facestore: mismatched engine data is discarded', store2.people({}).people.length === 0 && store2.hashesForPerson(1).size === 0);
}

// The model-pack registry. The two packs must stay distinguishable: separate
// engine strings (so switching re-scans instead of mixing vector spaces) and
// separate thresholds (reusing one pack's numbers on the other merges people).
function modelPackTests() {
  const s = faceModels.get('buffalo_s');
  const l = faceModels.get('buffalo_l');
  check('models: engine strings differ per pack', s.engine !== l.engine);
  check('models: thresholds are per-pack', s.join !== l.join && s.merge !== l.merge);
  check('models: merge is looser than join', s.merge < s.join && l.merge < l.join);
  check('models: quality gates set on both', s.detThreshold > 0 && s.minFace > 0 && l.detThreshold > 0 && l.minFace > 0);
  check('models: bundled pack is installed', faceModels.isInstalled('buffalo_s'));
  check('models: unknown pack falls back to default', faceModels.get('nope').id === faceModels.DEFAULT_PACK);
  check('models: resolve always yields a runnable pack', faceModels.resolve('buffalo_l').pack.id !== undefined);
  // buffalo_l is too big for git, so it must be declared as a download with an
  // integrity check rather than bundled.
  check('models: large pack is download-on-demand + checksummed',
    l.bundled === false && !!l.download.zipSha256 && Object.keys(l.download.files).length === 2);
  const listed = faceModels.listPacks();
  check('models: listPacks reports install state', listed.length === 2 && listed.every((p) => typeof p.installed === 'boolean'));
}

async function main() {
  clusterTests();
  nameStoreTests();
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
    setName: (person, name) => (Number(person) === 1 || Number(person) === 2 ? { ok: true, name: (name || '').trim() || null } : { ok: false }),
  };

  const deps = {
    host: '127.0.0.1', port: PORT, publicDir: path.join(__dirname, '..', 'public'),
    getStatus: async () => ({}), recentActivity: () => [], getStorage: () => storage,
    thumbnailer, faceStore: fakeFaceStore,
    setFacePace: async (pace) => ({ facePace: pace }),
    setFaceModel: async (pack) => ({ faceModel: { selected: pack } }),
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
