'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');

const { THUMB_DIR } = require('./gallery-store');
const { PeopleIndex, normalize, anchorOf } = require('./face-cluster');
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
// Which viewer derivative face crops are cut from. Big enough that a small face
// still yields a sharp 128px avatar, and it is a size the viewer already caches.
const AVATAR_SOURCE_SIZE = 1024;
const MAX_NAME_LEN = 80;
const QUANT = 127; // int8 quantization scale for persisted embeddings
// After this many newly-embedded faces, reconsider the faces that matched
// nothing at the time they were scanned — by now some of them have neighbours.
// Grouping itself is incremental (see face-cluster.js), so unlike the old
// centroid scheme there is no periodic from-scratch pass to pay for.
//
// A sweep costs one scan of the library per leftover face, so the interval grows
// with the library: on a small one it runs often and keeps the people row fresh,
// on a big one it backs off instead of re-checking the same stubborn faces.
const SWEEP_EVERY = 400;
const sweepInterval = (faces) => Math.max(SWEEP_EVERY, Math.round(faces / 10));
const WORKER_TIMEOUT_MS = 60000;

// CPU pacing presets. `duty` = fraction of wall-clock the scan spends working
// (the rest it sleeps), so "gentle" sips CPU in the background even though it
// takes longer. `intraOp` caps onnxruntime's own thread pool per worker.
//
// The thread counts are a FRACTION OF THIS MACHINE rather than fixed numbers.
// They used to be absolute, which meant "gentle" was one worker on two threads
// whether the PC had four cores or thirty-two — on a big machine that is ~2% of
// it, and turns a 25k-photo library into a multi-day scan for no reason. The
// scan also pauses entirely while the gallery is being used, so it stays
// unobtrusive without having to be this timid.
const CORES = Math.max(2, os.cpus().length || 4);
const share = (fraction, max) => Math.max(1, Math.min(max, Math.round(CORES * fraction)));
const PACES = {
  // ~1/8 of the machine, and idle two thirds of the time on top of that.
  gentle: { workers: share(1 / 8, 2), intraOp: 2, duty: 0.35 },
  // ~1/4 of the machine.
  balanced: { workers: share(1 / 8, 3), intraOp: 3, duty: 0.65 },
  // ~half the machine, flat out.
  faster: { workers: share(1 / 4, 4), intraOp: 4, duty: 1.0 },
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
   *                                     getPack: () => 'buffalo_s'|'buffalo_l',
   *                                     getMedia: (hash) => ({ path, type }) | null }
   */
  constructor(getRoot, thumbnailer, options = {}) {
    this.getRoot = getRoot;
    this.thumbnailer = thumbnailer;
    this.getPace = options.getPace || (() => DEFAULT_PACE);
    this.getPack = options.getPack || (() => faceModels.DEFAULT_PACK);
    // Used to re-render a photo when a face crop is needed, since the big
    // face-detection input is thrown away after the scan.
    this.getMedia = options.getMedia || (() => null);
    this._runtime = runtimeAvailable() && sharp !== null;
    this._enabled = this._runtime && faceModels.resolve(this.getPack()) !== null;
    this._items = null;      // Map<hash, { faces:[{box,score,person,emb:Float32}] }>
    this._index = null;
    this._names = null;      // Map<"<hash>:<idx>", name>
    this._dirtyItems = false;
    this._dirtyPeople = false;
    this._dirtyNames = false;
    this._saveTimer = null;
    this._warmupAbort = false;
    this._sinceSweep = 0;
    this._pool = [];         // { worker, busy }
    this._queue = [];        // { imgPath, resolve }
    this._jobs = new Map();  // jobId -> { slot, resolve, timer }
    this._nextJob = 1;
  }

  /** True when onnxruntime + sharp are present, whatever model is installed. */
  get runtimeAvailable() {
    return this._runtime;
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
    return a ? { match: a.pack.match, minFaces: a.pack.minFaces } : {};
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
  // into the new cluster space. Best-effort and synchronous-safe. The user's
  // names and corrections are anchored to faces that are about to be re-detected
  // with different embeddings, so they go too.
  _wipeStale() {
    for (const f of [FACES_FILE, PEOPLE_FILE, NAMES_FILE]) {
      try { fs.unlinkSync(this._file(f)); } catch { /* ignore */ }
    }
    try { fs.rmSync(this._file(FACE_CROP_DIR), { recursive: true, force: true }); } catch { /* ignore */ }
    this._items = new Map();
    this._index = null;
    this._names = new Map();
  }

  /**
   * The people index, populated from the cached faces. people.json holds only
   * bookkeeping and the user's corrections — which person each face belongs to
   * lives in faces.json, so there is no second copy of the grouping to drift out
   * of sync. Thresholds always come from the active pack, so a re-tuned pack
   * takes effect on the next sweep.
   */
  _loadIndex() {
    if (this._index) return this._index;
    // Load the faces first: an engine mismatch in there wipes everything,
    // including the index we are about to build.
    const items = this._loadItems();
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(this._file(PEOPLE_FILE), 'utf8')); } catch { saved = null; }
    this._index = PeopleIndex.fromJSON(saved, this._thresholds());
    for (const [hash, rec] of items) {
      rec.faces.forEach((f, faceIdx) => {
        if (!f.emb) return;
        const row = this._index.put({ hash, faceIdx, score: f.score, size: faceSize(f.box), emb: f.emb });
        this._index.meta[row].person = f.person == null ? null : f.person;
        if (f.person != null && f.person >= this._index.nextId) this._index.nextId = f.person + 1;
      });
    }
    this._index.applyCorrections();
    return this._index;
  }

  /** Copy the index's person assignments back onto the records we persist. */
  _stamp() {
    const items = this._loadItems();
    const index = this._index;
    if (!index) return;
    for (const [, rec] of items) for (const f of rec.faces) f.person = null;
    for (let r = 0; r < index.n; r++) {
      const m = index.meta[r];
      const rec = items.get(m.hash);
      if (rec && rec.faces[m.faceIdx]) rec.faces[m.faceIdx].person = m.person;
    }
    this._dirtyItems = true;
    this._dirtyPeople = true;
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
    // Copy the index's assignments onto the records first. faces.json is what
    // seeds the index on the next launch, so persisting the stale `person` values
    // would bake a wrong grouping in permanently.
    if (this._dirtyItems && this._index) this._stamp();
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
      if (this._dirtyPeople && this._index) {
        this._dirtyPeople = false;
        await writeJsonAtomic(this._file(PEOPLE_FILE), this._index.toJSON());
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
   * Detect + embed + group faces for every image not yet processed. Resumable
   * (skips done hashes), yields while the gallery is active, and paces itself to
   * the configured CPU budget. Grouping happens as each photo is scanned; the
   * leftovers that matched nothing are swept periodically.
   */
  async warmUp(items) {
    if (!this._enabled) return;
    // Clear detection inputs left behind by an earlier scan — one can be briefly
    // locked when that scan tries to remove it, and if the library is fully
    // scanned this method returns below without ever sweeping again.
    await this.thumbnailer.sweepFaceInputs().catch(() => {});
    this._warmupAbort = false;
    const map = this._loadItems();
    this._loadIndex();
    this._loadNames();
    const pending = items.filter((m) => m.type !== 'video' && !map.has(m.hash));
    if (!pending.length) {
      // Nothing new to look at, but faces left unassigned by an earlier scan can
      // usually be placed now that the library is fuller — and a library scanned
      // by a build that persisted stale ids repairs itself here. Only touches the
      // leftovers, so it costs nothing when there are none.
      this._sweep();
      await this._flush();
      return;
    }
    const pace = this._pace();
    const root = this.getRoot();
    this._scanning = true;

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
    try {
      await Promise.all(Array.from({ length: pace.workers }, worker));
      if (!this._warmupAbort) this._sweep();
      await this._flush();
    } finally {
      this._scanning = false;
      // Catch any detection input that couldn't be deleted at the time (on
      // Windows the file is occasionally still mapped when we ask).
      await this.thumbnailer.sweepFaceInputs().catch(() => {});
    }
  }

  async _process(m, root) {
    const abs = path.join(root, m.path);
    const fd = await this.thumbnailer.faceInput(m.hash, abs, m.type);
    if (!fd) return; // couldn't render input — leave unprocessed so a later pass retries
    const detected = await this._detect(fd);
    // The input is a large full-frame render kept only for this step; boxes are
    // stored as fractions so an avatar can later be cut from any derivative.
    await this.thumbnailer.dropFaceInput(m.hash);
    this._record(m.hash, detected);
  }

  /**
   * Store one photo's detected faces and assign each to a person. Split out of
   * `_process` so the incremental path can be tested without models or images.
   *
   * Note the `person` written here is only what was true the moment each face was
   * added — assigning a face can change others (see the note above the queries),
   * so nothing should read these values back. They are refreshed from the index
   * before being persisted.
   */
  _record(hash, detected) {
    const index = this._loadIndex();
    const rec = {
      faces: detected.map((f) => ({ box: f.box, score: f.score, person: null, emb: f.desc && Float32Array.from(f.desc) })),
    };
    this._loadItems().set(hash, rec);
    rec.faces.forEach((f, idx) => {
      if (f.emb) f.person = index.add(f.emb, { hash, faceIdx: idx, score: f.score, size: faceSize(f.box) });
    });
    this._dirtyItems = true;
    if (detected.length) {
      this._dirtyPeople = true;
      this._sinceSweep += detected.length;
      if (this._sinceSweep >= sweepInterval(index.n)) this._sweep();
    }
    this._scheduleSave();
    return rec;
  }

  /**
   * Reconsider the faces that matched nothing when they were scanned. Grouping is
   * otherwise fully incremental, so this is the only periodic pass — and it only
   * looks at the leftovers, not the whole library.
   */
  _sweep() {
    const index = this._loadIndex();
    this._sinceSweep = 0;
    if (!index.n) return 0;
    const assigned = index.sweep();
    this._stamp();
    this._scheduleSave();
    return assigned;
  }

  /**
   * Re-derive every person from scratch over the cached embeddings. Only needed
   * when the grouping rules themselves change (a re-tuned threshold), since the
   * incremental path keeps up otherwise. O(faces²), so it is never scheduled —
   * callers ask for it explicitly.
   */
  regroup() {
    const index = this._loadIndex();
    if (!index.n) return { ok: true, people: 0 };
    index.rebuild();
    this._stamp();
    this._scheduleSave();
    return { ok: true, people: index.groups().size };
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
      flipTta: active.pack.flipTta !== false,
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
    this._index = null;
    this._names = null;
    this._sinceSweep = 0;
    this._warmupAbort = false;
  }

  /**
   * How far the background scan has got, for the dashboard. `total` is the number
   * of images in the library, which the store doesn't own.
   */
  progress(total = 0) {
    if (!this._enabled) return { done: 0, total: 0, scanning: false };
    return { done: this._items ? this._items.size : 0, total, scanning: this._scanning === true };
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

  // Everything below answers from the index, never from the cached face records.
  // The index is the only place person ids are correct at all times: assigning
  // one face routinely changes others (a core point takes its whole
  // neighbourhood, and a merge renumbers), so the copy held in `_items` is stale
  // between stamps — reading it made the gallery filter disagree with the people
  // row about who is in which group.

  _clusterNames() {
    const map = new Map();
    const index = this._loadIndex();
    for (const [key, name] of this._loadNames()) {
      const { hash, idx } = parseAnchor(key);
      const person = index.personOf(hash, idx);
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
    let ranked = this._loadIndex().ranked(query ? 1 : minSize).filter((c) => c.rep);
    if (query) ranked = ranked.filter((c) => { const n = names.get(c.id); return n && n.toLowerCase().includes(query); });
    const total = ranked.length;
    const people = ranked.slice(0, limit).map((c) => ({ id: c.id, count: c.count, name: names.get(c.id) || null }));
    return { people, total };
  }

  hashesForPerson(id) {
    const out = new Set();
    if (!this._enabled) return out;
    const pid = Number(id);
    const index = this._loadIndex();
    for (let r = 0; r < index.n; r++) if (index.meta[r].person === pid) out.add(index.meta[r].hash);
    return out;
  }

  /**
   * Cached square avatar crop for one face, cut out of a viewer-sized derivative
   * of the photo. Content-addressed by the face, so it survives re-grouping.
   * Null if it can't be resolved.
   */
  async faceCrop(hash, faceIdx) {
    if (!this._enabled || !sharp) return null;
    const rec = this._loadItems().get(hash);
    const face = rec && rec.faces && rec.faces[faceIdx];
    if (!face || !Array.isArray(face.box)) return null;

    const dir = this._file(FACE_CROP_DIR);
    const out = path.join(dir, `${hash}-${faceIdx}.webp`);
    if (fs.existsSync(out)) return out;
    // Boxes are fractions of the frame, so any full-frame derivative will do. The
    // face-detection input is deleted after a scan, so ask for the viewer copy.
    const media = this.getMedia(hash);
    if (!media) return null;
    const src = await this.thumbnailer.view(hash, path.join(this.getRoot(), media.path), media.type, AVATAR_SOURCE_SIZE);
    if (!src) return null;
    try {
      const meta = await sharp(src).metadata();
      const crop = expandBox(face.box, AVATAR_MARGIN, meta.width, meta.height);
      await fsp.mkdir(dir, { recursive: true });
      await sharp(src).extract({ left: crop.x, top: crop.y, width: crop.w, height: crop.h })
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' }).webp({ quality: 82 }).toFile(out);
      return out;
    } catch {
      return null;
    }
  }

  /** Avatar for a person: the crop of its clearest face. */
  async avatar(id) {
    if (!this._enabled) return null;
    const rep = this._loadIndex().repOf(id);
    return rep ? this.faceCrop(rep.hash, rep.faceIdx) : null;
  }

  // ---- names ---------------------------------------------------------------

  setName(clusterId, rawName) {
    if (!this._enabled) return { ok: false };
    const id = Number(clusterId);
    const index = this._loadIndex();
    const names = this._loadNames();
    const name = String(rawName || '').trim().slice(0, MAX_NAME_LEN);

    let anchorKey = null;
    for (const [key] of names) {
      const { hash, idx } = parseAnchor(key);
      if (index.personOf(hash, idx) === id) { anchorKey = key; break; }
    }
    if (!anchorKey) {
      const rep = index.repOf(id);
      if (!rep) return { ok: false };
      anchorKey = anchorOf(rep.hash, rep.faceIdx);
    }
    if (name) names.set(anchorKey, name);
    else names.delete(anchorKey);
    this._dirtyNames = true;
    this._scheduleSave();
    return { ok: true, name: name || null };
  }

  // ---- corrections ---------------------------------------------------------

  /**
   * Declare two people to be the same person. The grouping deliberately errs
   * towards splitting someone rather than mixing two people up, so this is the
   * repair for the failure it does make. The merge is remembered against a face
   * in each group, so it still holds after re-grouping (see face-cluster.js).
   */
  mergePeople(a, b) {
    if (!this._enabled) return { ok: false };
    const index = this._loadIndex();
    const res = index.mergePeople(Number(a), Number(b));
    if (!res.ok) return res;
    this._stamp();
    this._scheduleSave();
    return { ok: true, person: res.person };
  }

  /** Remove one face from the person it was put in — "that isn't them". */
  detachFace(hash, faceIdx) {
    if (!this._enabled) return { ok: false };
    const index = this._loadIndex();
    const res = index.detach(hash, Number(faceIdx));
    if (!res.ok) return res;
    const names = this._loadNames();
    const key = anchorOf(hash, Number(faceIdx));
    if (names.delete(key)) this._dirtyNames = true;
    fsp.unlink(path.join(this._file(FACE_CROP_DIR), `${hash}-${Number(faceIdx)}.webp`)).catch(() => {});
    this._stamp();
    this._scheduleSave();
    return { ok: true };
  }

  /**
   * Every face of a person, least typical first, so the UI can show what it put
   * in a group and the wrong ones are the first thing the user sees.
   */
  facesOfPerson(id) {
    if (!this._enabled) return [];
    return this._loadIndex().facesOf(id);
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
    // Dropping a photo's faces leaves everyone else's grouping valid, so there is
    // nothing to recompute — unlike the old centroid scheme, where every centroid
    // shifted.
    if (this._index) { this._index.forget(hash); this._dirtyPeople = true; }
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

// A face's short edge as a fraction of the frame — how much of the photo it
// fills, which is what decides whether it crops into a sharp avatar.
function faceSize(box) {
  return Array.isArray(box) ? Math.min(box[2], box[3]) : 0;
}

// `box` is [x, y, w, h] as fractions of the frame; the result is pixels in an
// image of the given size, padded by `margin` so an avatar shows some hair and
// chin rather than a tight crop.
function expandBox([fx, fy, fw, fh], margin, imgW, imgH) {
  const x = fx * imgW, y = fy * imgH, w = fw * imgW, h = fh * imgH;
  const dx = w * margin, dy = h * margin;
  const left = Math.max(0, Math.round(x - dx)), top = Math.max(0, Math.round(y - dy));
  const right = Math.min(imgW, Math.round(x + w + dx)), bottom = Math.min(imgH, Math.round(y + h + dy));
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
