'use strict';

/**
 * Headless tests for face search: the pure clustering logic (Clusterer) and the
 * control-server routes (/api/people, /media/face, and the ?person= filter on
 * /api/media) driven by a fake face store — no ML deps or real photos needed.
 *
 * Run with: node test/face-test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { Storage } = require('../../server/src/storage');
const { Thumbnailer } = require('../src/gallery-store');
const { startControlServer } = require('../src/control-server');
const { Clusterer, distance } = require('../src/face-cluster');
const { FaceStore } = require('../src/face-store');

const PORT = 8544;
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ok   ${name}`); }
  else { failed++; console.log(`  FAIL ${name}${detail ? ` -- ${detail}` : ''}`); }
}

// A 128-d descriptor that is `base` in every slot, nudged by `d` in slot 0 — a
// controllable, deterministic stand-in for a real face embedding.
function vec(base, d = 0) {
  const v = new Array(128).fill(base);
  v[0] = base + d;
  return v;
}

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c6360000002000100' +
  '05fe02fea7c2b6000000000049454e44ae426082',
  'hex'
);

function clusterTests() {
  // Two tight groups far apart → two clusters, the bigger one ranked first.
  const c = new Clusterer({ threshold: 0.5 });
  c.add(vec(0.1, 0), { hash: 'a', faceIdx: 0, score: 0.9 });
  c.add(vec(0.1, 0.01), { hash: 'b', faceIdx: 0, score: 0.95 });
  c.add(vec(0.1, 0.02), { hash: 'c', faceIdx: 0, score: 0.8 });
  c.add(vec(5.0, 0), { hash: 'd', faceIdx: 0, score: 0.7 });
  check('cluster: near faces merge, far ones split', c.clusters.length === 2, `got ${c.clusters.length}`);
  const ranked = c.ranked(1);
  check('cluster: ranked by size desc', ranked[0].count === 3 && ranked[1].count === 1);
  check('cluster: rep is highest-scoring face', ranked[0].rep.hash === 'b', `rep=${ranked[0].rep.hash}`);
  check('cluster: minSize filters singletons', c.ranked(2).length === 1);
  check('cluster: nearest returns the close cluster', c.nearest(vec(0.1, 0.015)) === ranked[0].id);

  // JSON round-trips and keeps assigning consistently.
  const back = Clusterer.fromJSON(JSON.parse(JSON.stringify(c.toJSON())));
  check('cluster: JSON round-trip preserves clusters', back.clusters.length === 2 && back.nextId === c.nextId);

  // rebuild seeds from highest score first and re-stamps deterministically.
  const rebuilt = Clusterer.rebuild([
    { hash: 'a', faceIdx: 0, score: 0.5, desc: vec(0.1) },
    { hash: 'd', faceIdx: 0, score: 0.9, desc: vec(5.0) },
    { hash: 'b', faceIdx: 0, score: 0.8, desc: vec(0.1, 0.01) },
  ], { threshold: 0.5 });
  check('cluster: rebuild groups the same way', rebuilt.clusters.length === 2);
  check('distance: identical vectors are 0', distance(vec(1), vec(1)) === 0);
}

// Exercise the REAL FaceStore name logic (anchored to a stable face, so names
// survive re-clustering) against a hand-seeded faces.json + people.json.
function nameStoreTests() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psn-'));
  const thumbs = path.join(dir, '.thumbs');
  fs.mkdirSync(thumbs, { recursive: true });
  const descA = new Array(128).fill(0.1);
  const descB = new Array(128).fill(5.0);
  fs.writeFileSync(path.join(thumbs, 'faces.json'), JSON.stringify({
    hashA: { faces: [{ box: [0, 0, 10, 10], score: 0.9, desc: descA, person: 1 }] },
    hashB: { faces: [{ box: [0, 0, 10, 10], score: 0.8, desc: descB, person: 2 }] },
  }));
  fs.writeFileSync(path.join(thumbs, 'people.json'), JSON.stringify({
    version: 1, nextId: 3, threshold: 0.5, clusters: [
      { id: 1, count: 3, centroid: descA, rep: { hash: 'hashA', faceIdx: 0, score: 0.9 } },
      { id: 2, count: 2, centroid: descB, rep: { hash: 'hashB', faceIdx: 0, score: 0.8 } },
    ],
  }));

  const store = new FaceStore(() => dir, { recentlyActive: () => false });
  check('facestore: deps available in test env', store.available === true);
  if (!store.available) return;

  store.setName(1, 'Valeria');
  check('facestore: name shows on the person', (store.people({}).people.find((p) => p.id === 1) || {}).name === 'Valeria');
  check('facestore: q finds the named person', store.people({ q: 'val' }).people.length === 1);
  check('facestore: q is case-insensitive substring', store.people({ q: 'ALER' }).people[0].id === 1);
  check('facestore: unrelated query finds nothing', store.people({ q: 'zzz' }).people.length === 0);

  // The name must survive a full re-cluster (ids get reassigned).
  store._clusterer = store._rebuildClusterer();
  const afterRebuild = store.people({ q: 'valeria' }).people;
  check('facestore: name survives re-clustering', afterRebuild.length === 1 && afterRebuild[0].name === 'Valeria');

  // Renaming updates in place (no duplicate anchors).
  store.setName(afterRebuild[0].id, 'Val');
  check('facestore: rename updates in place', store._loadNames().size === 1 && store.people({ q: 'val' }).people.length === 1);

  // Clearing the name removes it.
  store.setName(store.people({ q: 'val' }).people[0].id, '');
  check('facestore: clearing a name removes it', store._loadNames().size === 0);
}

async function main() {
  clusterTests();
  nameStoreTests();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psf-'));
  const storage = new Storage(dir);
  await storage.init();
  const { Readable } = require('stream');
  const seed = (name, extra, takenAt) =>
    storage.store(Readable.from(Buffer.concat([PNG_1x1, Buffer.from(extra)])), { filename: name, takenAt }).then((r) => r.hash);
  const h1 = await seed('a.png', '1', Date.UTC(2026, 4, 20, 10));
  const h2 = await seed('b.png', '2', Date.UTC(2026, 4, 21, 10));

  const thumbnailer = new Thumbnailer(() => storage.root);

  // A tiny avatar file the fake store points at.
  const avatarFile = path.join(dir, 'avatar.webp');
  fs.writeFileSync(avatarFile, PNG_1x1); // bytes don't matter for the route test

  // Fake face store: person 1 (named "Valeria") is in h1 only; person 2 unnamed.
  const fakeFaceStore = {
    available: true,
    people: ({ limit = 12, q = '' } = {}) => {
      let list = [{ id: 1, count: 5, name: 'Valeria' }, { id: 2, count: 2, name: null }];
      if (q) list = list.filter((p) => p.name && p.name.toLowerCase().includes(q.toLowerCase()));
      return { people: list.slice(0, limit), total: list.length };
    },
    hashesForPerson: (id) => new Set(Number(id) === 1 ? [h1] : []),
    avatar: async (id) => (Number(id) === 1 ? avatarFile : null),
    setName: (person, name) => (Number(person) === 1 || Number(person) === 2
      ? { ok: true, name: (name || '').trim() || null }
      : { ok: false }),
  };

  const deps = {
    host: '127.0.0.1',
    port: PORT,
    publicDir: path.join(__dirname, '..', 'public'),
    getStatus: async () => ({}),
    recentActivity: () => [],
    getStorage: () => storage,
    thumbnailer,
    faceStore: fakeFaceStore,
  };

  const server = await startControlServer(deps);
  try {
    const people = await fetch(`${BASE}/api/people`).then((r) => r.json());
    check('api/people: available + 2 people', people.available === true && people.people.length === 2 && people.total === 2);
    check('api/people: includes names', people.people[0].name === 'Valeria');

    const limited = await fetch(`${BASE}/api/people?limit=1`).then((r) => r.json());
    check('api/people: limit honoured', limited.people.length === 1);

    const byName = await fetch(`${BASE}/api/people?q=vale`).then((r) => r.json());
    check('api/people?q: name search matches', byName.people.length === 1 && byName.people[0].id === 1);
    const byNameNone = await fetch(`${BASE}/api/people?q=nobody`).then((r) => r.json());
    check('api/people?q: no match returns empty', byNameNone.people.length === 0);

    const named = await fetch(`${BASE}/api/people/name`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ person: 1, name: 'Valeria' }),
    }).then((r) => r.json());
    check('api/people/name: names a person', named.ok === true && named.name === 'Valeria');

    const badName = await fetch(`${BASE}/api/people/name`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'x' }),
    });
    check('api/people/name: 400 without person', badName.status === 400);

    const av = await fetch(`${BASE}/media/face?person=1`);
    check('media/face: 200 for a person with an avatar', av.status === 200);
    const noav = await fetch(`${BASE}/media/face?person=2`);
    check('media/face: 404 when no avatar', noav.status === 404);

    const filtered = await fetch(`${BASE}/api/media?person=1`).then((r) => r.json());
    const filteredHashes = filtered.items.map((m) => m.hash);
    check('api/media?person: filters to that person', filteredHashes.length === 1 && filteredHashes[0] === h1);

    const unfiltered = await fetch(`${BASE}/api/media`).then((r) => r.json());
    check('api/media: unfiltered returns all', unfiltered.items.length === 2);

    // Unavailable path: no face store → search disabled, no crash.
    check('present: both seed hashes exist', Boolean(h1 && h2));
  } finally {
    server.close();
    await thumbnailer.dispose().catch(() => {});
  }

  // Routes must degrade gracefully when face recognition is unavailable.
  const deps2 = { ...deps, port: PORT + 1, faceStore: undefined };
  const server2 = await startControlServer(deps2);
  try {
    const people = await fetch(`http://127.0.0.1:${PORT + 1}/api/people`).then((r) => r.json());
    check('api/people: available:false when deps missing', people.available === false && people.people.length === 0);
    const face = await fetch(`http://127.0.0.1:${PORT + 1}/media/face?person=1`);
    check('media/face: 404 when unavailable', face.status === 404);
    const name = await fetch(`http://127.0.0.1:${PORT + 1}/api/people/name`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ person: 1, name: 'x' }),
    });
    check('api/people/name: 404 when unavailable', name.status === 404);
  } finally {
    server2.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
