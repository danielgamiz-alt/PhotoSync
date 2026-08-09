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

async function main() {
  clusterTests();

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

  // Fake face store: person 1 is in h1 only; person 2 has no avatar.
  const fakeFaceStore = {
    available: true,
    people: ({ limit = 12 } = {}) => ({ people: [{ id: 1, count: 5 }, { id: 2, count: 2 }].slice(0, limit), total: 2 }),
    hashesForPerson: (id) => new Set(Number(id) === 1 ? [h1] : []),
    avatar: async (id) => (Number(id) === 1 ? avatarFile : null),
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

    const limited = await fetch(`${BASE}/api/people?limit=1`).then((r) => r.json());
    check('api/people: limit honoured', limited.people.length === 1);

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
  } finally {
    server2.close();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
