'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Worker } = require('worker_threads');

const { THUMB_DIR } = require('./gallery-store');
const { Clusterer, normalize, DIM } = require('./face-cluster');
const faceModels = require('./face-models');

// Face recognition (InsightFace: SCRFD + ArcFace via onnxruntime-node) is an
// optional enhancement layered on the thumbnail cache. It needs onnxruntime,
// sharp, and an installed model pack; otherwise the whole feature disables
// cleanly and the dashboard hides the search bar.
//
// Which pack is active matters beyond speed: embeddings from two packs are not
// comparable, so the pack's `engine` string is stamped into faces.json and a
// mismatch on load discards the old data and re-scans rather than mixing two
// vector spaces in one cluster (which would group the wrong people together).

const FACES_FILE = 'faces.json';
const PEOPLE_FILE = 'people.json';
const NAMES_FILE = 'names.json';
const FACE_CROP_DIR = 'faces';
const AVATAR_SIZE = 128;
const AVATAR_MARGIN = 0.4;
const MAX_NAME_LEN = 80;
const QUANT = 127; // int8 quantization scale for persisted embeddings
// After this many newly-embedded faces, re-cluster from scratch (cheap — pure
// vector math on cached embeddings) so groups stay clean as the scan proceeds.
const RECLUSTER_EVERY = 400;
const WORKER_TIMEOUT_MS = 60000;

// CPU pacing presets. `duty` = fraction of wall-clock the scan spends working
// (the rest it sleeps), so "gentle" sips CPU in the background even though it
// takes longer. `intraOp` caps onnxruntime's own thread pool per worker.
const PACES = {
  gentle: { workers: 1, intraOp: 2, duty: 0.35 },
  balanced: { workers: 1, intraOp: 3, duty: 0.65 },
  faster: { workers: 2, intraOp: 4, duty: 1.0 },
};
const DEFAULT_PACE = 'gentle';

function runtimeAvailable() {
  for (const m of ['onnxruntime-node', 'sharp']) {
    try { require.resolve(m); } catch { return false; }
  }
  return true;
}

let sharp = null;
try { sharp = require('sharp'); } catch { sharp = null; }

class FaceStore {
  /**
   * @param {() => string} getRoot     current storage root
   * @param {Thumbnailer}  thumbnailer used for the HEIC-safe full-frame input
   * @param {object}       [options]   { getPace: () => 'gentle'|'balanced'|'faster',
   *                                     getPack: () => 'buffalo_s'|'buffalo_l' }
   */
  constructor(getRoot, thumbnailer, options = {}) {
    this.getRoot = getRoot;
    this.thumbnailer = thumbnailer;
    this.getPace = options.getPace || (() => DEFAULT_PACE);
    this.getPack = options.getPack || (() => faceModels.DEFAULT_PACK);
    this._runtime = runtimeAvailable() && sharp !== null;
    this._enabled = this._runtime && faceModels.resolve(this.getPack()) !== null;
    this._items = null;      // Map<hash, { faces:[{box,score,person,emb:Float32}] }>
    this._clusterer = null;
    this._names = null;      // Map<"<hash>:<idx>", name>
    this._dirtyItems = false;
    this._dirtyPeople = false;
    this._dirtyNames = false;
    this._saveTimer = null;
    this._warmupAbort = false;
    this._sinceRecluster = 0;
    this._pool = [];         // { worker, busy }
    this._queue = [];        // { imgPath, resolve }
    this._jobs = new Map();  // jobId -> { slot, resolve, timer }
    this._nextJob = 1;
  }

  // Evaluated live: a model pack can be installed (downloaded) while running.
  get available() {
    this._enabled = this._runtime && faceModels.resolve(this.getPack()) !== null;
    return this._enabled;
  }

  /** The pack actually in use ({ pack, dir }), falling back to the bundled one. */
  _active() {
    return faceModels.resolve(this.getPack());
  }

  _engine() {
    const a = this._active();
    return a ? a.pack.engine : 'none';
  }

  _thresholds() {
    const a = this._active();
    return a ? { join: a.pack.join, merge: a.pack.merge } : {};
  }

  _pace() { return PACES[this.getPace()] || PACES[DEFAULT_PACE]; }

  // ---- persistence ---------------------------------------------------------

  _file(name) { return path.join(this.getRoot(), THUMB_DIR, name); }

  _loadItems() {
    if (this._items) return this._items;
    this._items = new Map();
    try {
      const obj = JSON.parse(fs.readFileSync(this._file(FACES_FILE), 'utf8'));
      if (obj && obj.engine === this._engine() && obj.items) {
        for (const [hash, rec] of Object.entries(obj.items)) {
          const faces = (rec.faces || []).map((f) => ({
            box: f.box, score: f.score, person: f.person == null ? null : f.person,
            emb: f.e ? dequant(f.e) : null,
          }));
          this._items.set(hash, { faces });
        }
      } else if (obj && obj.engine !== this._engine()) {
        // A different model produced the old data — its vectors aren't
        // comparable with this pack's, so discard and re-scan.
        this._wipeStale();
      }
    } catch {
      this._items = new Map();
    }
    return this._items;
  }

  // Remove artifacts from a previous engine so nothing stale is served or mixed
  // into the new cluster space. Best-effort and synchronous-safe.
  _wipeStale() {
    for (const f of [FACES_FILE, PEOPLE_FILE, NAMES_FILE]) {
      try { fs.unlinkSync(this._file(f)); } catch { /* ignore */ }
    }
    try { fs.rmSync(this._file(FACE_CROP_DIR), { recursive: true, force: true }); } catch { /* ignore */ }
    this._items = new Map();
    this._clusterer = new Clusterer(this._thresholds());
    this._names = new Map();
  }

  _loadClusterer() {
    if (this._clusterer) return this._clusterer;
    try {
      // Persisted thresholds are overridden by the active pack's, so a
      // re-tuned pack takes effect on the next recompute.
      this._clusterer = Clusterer.fromJSON({ ...JSON.parse(fs.readFileSync(this._file(PEOPLE_FILE), 'utf8')), ...this._thresholds() });
    } catch {
      this._clusterer = new Clusterer(this._thresholds());
    }
    return this._clusterer;
  }

  _loadNames() {
    if (this._names) return this._names;
    try {
      this._names = new Map(Object.entries(JSON.parse(fs.readFileSync(this._file(NAMES_FILE), 'utf8'))));
    } catch {
      this._names = new Map();
    }
    return this._names;
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this._flush().catch(() => {}); }, 4000);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async _flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    try {
      await fsp.mkdir(this._file(''), { recursive: true });
      if (this._dirtyItems && this._items) {
        this._dirtyItems = false;
        const items = {};
        for (const [hash, rec] of this._items) {
          items[hash] = { faces: rec.faces.map((f) => ({ box: f.box, score: f.score, person: f.person, e: f.emb ? quant(f.emb) : null })) };
        }
        await writeJsonAtomic(this._file(FACES_FILE), { engine: this._engine(), items });
      }
      if (this._dirtyPeople && this._clusterer) {
        this._dirtyPeople = false;
        await writeJsonAtomic(this._file(PEOPLE_FILE), this._clusterer.toJSON());
      }
      if (this._dirtyNames && this._names) {
        this._dirtyNames = false;
        await writeJsonAtomic(this._file(NAMES_FILE), Object.fromEntries(this._names));
      }
    } catch {
      this._dirtyItems = this._dirtyItems || (this._items && true);
    }
  }

  // ---- background scan -----------------------------------------------------

  /**
   * Detect + embed + cluster faces for every image not yet processed. Resumable
   * (skips done hashes), yields while the gallery is active, and paces itself to
   * the configured CPU budget. Re-clusters periodically and once at the end.
   */
  async warmUp(items) {
    if (!this._enabled) return;
    this._warmupAbort = false;
    const map = this._loadItems();
    this._loadClusterer();
    this._loadNames();
    const pending = items.filter((m) => m.type !== 'video' && !map.has(m.hash));
    if (!pending.length) return;
    const pace = this._pace();
    const root = this.getRoot();

    let i = 0;
    const worker = async () => {
      while (!this._warmupAbort) {
        // Grab our index synchronously — `i` can change across the awaits below
        // when several workers run, so we must claim it before yielding.
        const idx = i++;
        if (idx >= pending.length) return;
        const m = pending[idx];
        while (!this._warmupAbort && this.thumbnailer.recentlyActive(1500)) await sleep(400);
        if (this._warmupAbort) return;
        if (map.has(m.hash)) continue;
        const t0 = Date.now();
        try {
          await this._process(m, root);
        } catch { /* one bad file must not halt the scan */ }
        // Duty-cycle pacing: rest in proportion to how long the work took.
        const duty = this._pace().duty;
        if (duty < 1) await sleep(Math.min(5000, (Date.now() - t0) * (1 / duty - 1)));
      }
    };
    await Promise.all(Array.from({ length: pace.workers }, worker));
    if (!this._warmupAbort) this._recompute();
    await this._flush();
  }

  async _process(m, root) {
    const abs = path.join(root, m.path);
    const fd = await this.thumbnailer.faceInput(m.hash, abs, m.type);
    if (!fd) return; // couldn't render input — leave unprocessed so a later pass retries
    const detected = await this._detect(fd);
    const clusterer = this._loadClusterer();
    const rec = {
      faces: detected.map((f) => ({ box: f.box, score: f.score, person: null, emb: f.desc && Float32Array.from(f.desc) })),
    };
    rec.faces.forEach((f, idx) => {
      if (f.emb) f.person = clusterer.add(f.emb, { hash: m.hash, faceIdx: idx, score: f.score });
    });
    this._loadItems().set(m.hash, rec);
    this._dirtyItems = true;
    if (detected.length) {
      this._dirtyPeople = true;
      this._sinceRecluster += detected.length;
      if (this._sinceRecluster >= RECLUSTER_EVERY) this._recompute();
    }
    this._scheduleSave();
  }

  /** Re-cluster from scratch over all cached embeddings and re-stamp person ids. */
  _recompute() {
    const flat = [];
    for (const [hash, rec] of this._loadItems()) {
      rec.faces.forEach((f, i) => { if (f.emb) flat.push({ hash, faceIdx: i, score: f.score, emb: f.emb }); });
    }
    if (!flat.length) return;
    const c = Clusterer.rebuild(flat, this._thresholds());
    // Stamp each face with the cluster it landed in.
    for (const [, rec] of this._loadItems()) for (const f of rec.faces) f.person = null;
    for (const cl of c.clusters) {
      for (const mem of cl.members) {
        const rec = this._loadItems().get(mem.hash);
        if (rec && rec.faces[mem.faceIdx]) rec.faces[mem.faceIdx].person = cl.id;
      }
    }
    this._clusterer = c;
    this._dirtyItems = true;
    this._dirtyPeople = true;
    this._sinceRecluster = 0;
  }

  // ---- worker pool ---------------------------------------------------------

  _detect(imgPath) {
    if (!this._active()) return Promise.resolve([]); // no pack — never leave a caller hanging
    return new Promise((resolve) => { this._queue.push({ imgPath, resolve }); this._pump(); });
  }

  _pump() {
    while (this._queue.length) {
      const slot = this._idleSlot();
      if (!slot) return;
      const item = this._queue.shift();
      slot.busy = true;
      const jobId = this._nextJob++;
      const timer = setTimeout(() => this._killSlot(slot), WORKER_TIMEOUT_MS);
      this._jobs.set(jobId, { slot, resolve: item.resolve, timer });
      slot.worker.postMessage({ id: jobId, imgPath: item.imgPath });
    }
  }

  _idleSlot() {
    const idle = this._pool.find((s) => !s.busy);
    if (idle) return idle;
    if (this._pool.length >= this._pace().workers) return null;
    const active = this._active();
    if (!active) return null; // no usable model pack installed
    const workerData = {
      detPath: path.join(active.dir, active.pack.det),
      recPath: path.join(active.dir, active.pack.rec),
      intraOp: this._pace().intraOp,
      detThreshold: active.pack.detThreshold,
      minFace: active.pack.minFace,
    };
    const slot = { worker: new Worker(path.join(__dirname, 'face-worker.js'), { workerData }), busy: false };
    slot.worker.on('message', (msg) => this._settle(slot, msg));
    slot.worker.on('error', () => this._killSlot(slot));
    slot.worker.on('exit', () => { if (this._pool.includes(slot)) this._killSlot(slot); });
    slot.worker.unref();
    this._pool.push(slot);
    return slot;
  }

  _settle(slot, msg) {
    const job = this._jobs.get(msg.id);
    if (!job) return;
    this._jobs.delete(msg.id);
    clearTimeout(job.timer);
    slot.busy = false;
    job.resolve(msg.ok && Array.isArray(msg.faces) ? msg.faces : []);
    this._pump();
  }

  _killSlot(slot) {
    const i = this._pool.indexOf(slot);
    if (i >= 0) this._pool.splice(i, 1);
    slot.worker.terminate().catch(() => {});
    for (const [id, job] of this._jobs) {
      if (job.slot === slot) { clearTimeout(job.timer); this._jobs.delete(id); job.resolve([]); }
    }
    this._pump();
  }

  cancelWarmUp() { this._warmupAbort = true; }

  /**
   * Drop every worker and in-memory cache so the next scan picks up a newly
   * selected model pack. The on-disk face data is left alone — _loadItems sees
   * the engine mismatch and clears it, which also re-scans the library.
   */
  async reload() {
    await this.dispose();
    this._items = null;
    this._clusterer = null;
    this._names = null;
    this._sinceRecluster = 0;
    this._warmupAbort = false;
  }

  /** Model/accuracy state for the dashboard. */
  describe() {
    const active = this._active();
    return {
      available: this.available,
      runtime: this._runtime,
      selected: this.getPack(),
      active: active ? active.pack.id : null,
      packs: faceModels.listPacks(),
    };
  }

  async dispose() {
    this._warmupAbort = true;
    for (const [, job] of this._jobs) { clearTimeout(job.timer); job.resolve([]); }
    this._jobs.clear();
    const pool = this._pool.splice(0);
    await Promise.all(pool.map((s) => s.worker.terminate().catch(() => {})));
    await this._flush();
  }

  // ---- queries -------------------------------------------------------------

  _clusterNames() {
    const map = new Map();
    const items = this._loadItems();
    for (const [key, name] of this._loadNames()) {
      const { hash, idx } = parseAnchor(key);
      const rec = items.get(hash);
      const person = rec && rec.faces && rec.faces[idx] && rec.faces[idx].person;
      if (person != null && !map.has(person)) map.set(person, name);
    }
    return map;
  }

  /**
   * Most common faces (or, with `q`, named people whose name matches). Each
   * carries a stable id, photo count, and name if set.
   */
  people({ limit = 12, minSize = 2, q = '' } = {}) {
    if (!this._enabled) return { people: [], total: 0 };
    const names = this._clusterNames();
    const query = String(q || '').trim().toLowerCase();
    let ranked = this._loadClusterer().ranked(query ? 1 : minSize).filter((c) => c.rep);
    if (query) ranked = ranked.filter((c) => { const n = names.get(c.id); return n && n.toLowerCase().includes(query); });
    const total = ranked.length;
    const people = ranked.slice(0, limit).map((c) => ({ id: c.id, count: c.count, name: names.get(c.id) || null }));
    return { people, total };
  }

  hashesForPerson(id) {
    const out = new Set();
    if (!this._enabled) return out;
    const pid = Number(id);
    for (const [hash, rec] of this._loadItems()) {
      if (rec.faces.some((f) => f.person === pid)) out.add(hash);
    }
    return out;
  }

  /**
   * Cached square avatar crop for a person, cropped from the representative
   * face's full-frame detection derivative. Content-addressed by the rep face,
   * so it survives re-clustering. Null if it can't be resolved.
   */
  async avatar(id) {
    if (!this._enabled || !sharp) return null;
    const cluster = this._loadClusterer().clusters.find((c) => c.id === Number(id));
    if (!cluster || !cluster.rep) return null;
    const { hash, faceIdx } = cluster.rep;
    const rec = this._loadItems().get(hash);
    const face = rec && rec.faces && rec.faces[faceIdx];
    if (!face) return null;

    const dir = this._file(FACE_CROP_DIR);
    const out = path.join(dir, `${hash}-${faceIdx}.webp`);
    if (fs.existsSync(out)) return out;
    const fd = path.join(this._file(''), `${hash}-fd.webp`);
    if (!fs.existsSync(fd)) return null;
    try {
      const meta = await sharp(fd).metadata();
      const crop = expandBox(face.box, AVATAR_MARGIN, meta.width, meta.height);
      await fsp.mkdir(dir, { recursive: true });
      await sharp(fd).extract({ left: crop.x, top: crop.y, width: crop.w, height: crop.h })
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' }).webp({ quality: 82 }).toFile(out);
      return out;
    } catch {
      return null;
    }
  }

  // ---- names ---------------------------------------------------------------

  setName(clusterId, rawName) {
    if (!this._enabled) return { ok: false };
    const id = Number(clusterId);
    const cluster = this._loadClusterer().clusters.find((c) => c.id === id);
    if (!cluster) return { ok: false };
    const names = this._loadNames();
    const items = this._loadItems();
    const name = String(rawName || '').trim().slice(0, MAX_NAME_LEN);

    let anchorKey = null;
    for (const [key] of names) {
      const { hash, idx } = parseAnchor(key);
      const rec = items.get(hash);
      const person = rec && rec.faces && rec.faces[idx] && rec.faces[idx].person;
      if (person === id) { anchorKey = key; break; }
    }
    if (!anchorKey) {
      if (!cluster.rep) return { ok: false };
      anchorKey = `${cluster.rep.hash}:${cluster.rep.faceIdx}`;
    }
    if (name) names.set(anchorKey, name);
    else names.delete(anchorKey);
    this._dirtyNames = true;
    this._scheduleSave();
    return { ok: true, name: name || null };
  }

  // ---- deletion ------------------------------------------------------------

  async forget(hash) {
    if (!this._enabled) return;
    const items = this._loadItems();
    const rec = items.get(hash);
    if (!rec) return;
    items.delete(hash);
    this._dirtyItems = true;
    const names = this._loadNames();
    for (const key of [...names.keys()]) {
      if (parseAnchor(key).hash === hash) { names.delete(key); this._dirtyNames = true; }
    }
    const dir = this._file(FACE_CROP_DIR);
    for (let i = 0; i < rec.faces.length; i++) fsp.unlink(path.join(dir, `${hash}-${i}.webp`)).catch(() => {});
    this._recompute();
    this._scheduleSave();
  }
}

// int8-quantize an L2-normalized embedding to base64 (roughly 4x smaller on
// disk than JSON floats, negligible accuracy loss after re-normalizing).
function quant(emb) {
  const q = Buffer.alloc(emb.length);
  for (let i = 0; i < emb.length; i++) {
    let v = Math.round(emb[i] * QUANT);
    if (v > 127) v = 127; else if (v < -127) v = -127;
    q[i] = v & 0xff;
  }
  return q.toString('base64');
}
function dequant(b64) {
  const buf = Buffer.from(b64, 'base64');
  const v = new Float32Array(buf.length);
  for (let i = 0; i < buf.length; i++) { const s = buf[i] << 24 >> 24; v[i] = s / QUANT; }
  return normalize(v); // renormalize so cosine math stays exact
}

function expandBox([x, y, w, h], margin, imgW, imgH) {
  const dx = Math.round(w * margin), dy = Math.round(h * margin);
  const left = Math.max(0, x - dx), top = Math.max(0, y - dy);
  const right = Math.min(imgW, x + w + dx), bottom = Math.min(imgH, y + h + dy);
  return { x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) };
}

function parseAnchor(key) {
  const i = key.lastIndexOf(':');
  return { hash: key.slice(0, i), idx: Number(key.slice(i + 1)) };
}

async function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj));
  await fsp.rename(tmp, file);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { FaceStore, PACES };
