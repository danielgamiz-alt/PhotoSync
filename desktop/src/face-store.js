'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');

const { THUMB_DIR } = require('./gallery-store');
const { Clusterer } = require('./face-cluster');

// Face recognition is a pure enhancement layered on top of the thumbnail cache.
// It needs the full ML stack AND sharp (to decode thumbnails). If any piece is
// missing the whole feature disables cleanly — the dashboard hides the search
// bar and everything else works exactly as before. See face-search notes: the
// stack is deliberately WASM (no native tfjs-node build).
function depsAvailable() {
  for (const m of ['@vladmandic/face-api', '@tensorflow/tfjs', '@tensorflow/tfjs-backend-wasm', 'sharp']) {
    try {
      require.resolve(m);
    } catch {
      return false;
    }
  }
  return true;
}

let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

const FACES_FILE = 'faces.json'; // { <hash>: { faces: [{ box, score, desc, person }] } }
const PEOPLE_FILE = 'people.json'; // serialised Clusterer
// Person names, keyed by a stable content-addressed anchor face ("<hash>:<idx>")
// rather than a cluster id — cluster ids get reassigned when clustering is
// rebuilt (e.g. after a delete), but the anchor face is permanent, so the name
// re-attaches to whichever cluster that face lands in. { "<hash>:<idx>": name }
const NAMES_FILE = 'names.json';
const MAX_NAME_LEN = 80;
const FACE_CROP_DIR = 'faces'; // avatar crops live under .thumbs/faces/
const DETECT_THUMB = 512; // detect on the 512px grid thumbnail (already cached)
const AVATAR_SIZE = 128; // square avatar crop, in px
const AVATAR_MARGIN = 0.4; // grow the detection box this fraction on each side
const FACE_WORKER = path.join(__dirname, 'face-worker.js');
const WORKER_TIMEOUT_MS = 30000;
// Detection saturates a core; keep the pool small so it coexists with the HEIC
// pool and the main HTTP thread. This runs entirely in the background.
const POOL_SIZE = Math.max(1, Math.min(2, os.cpus().length - 2));
// Only clusters with at least this many photos are surfaced as "people" — a
// one-off face (a passer-by, a photo on a wall) isn't someone you search for.
const MIN_PERSON_SIZE = 2;

class FaceStore {
  /**
   * @param {() => string} getRoot   current storage root (changes with folder)
   * @param {Thumbnailer}  thumbnailer  reused to guarantee the 512px thumbnail
   *   (and its HEIC/format handling) that detection runs on.
   */
  constructor(getRoot, thumbnailer) {
    this.getRoot = getRoot;
    this.thumbnailer = thumbnailer;
    this._enabled = depsAvailable() && sharp !== null;
    this._faces = null; // Map<hash, { faces:[...] }>, lazily loaded
    this._clusterer = null; // Clusterer, lazily loaded
    this._names = null; // Map<"<hash>:<idx>", name>, lazily loaded
    this._dirtyFaces = false;
    this._dirtyPeople = false;
    this._dirtyNames = false;
    this._saveTimer = null;
    this._warmupAbort = false;
    this._pool = []; // { worker, busy }
    this._queue = []; // { thumbPath, resolve }
    this._jobs = new Map(); // jobId -> { slot, resolve, timer }
    this._nextJob = 1;
  }

  get available() {
    return this._enabled;
  }

  // ---- persistence ---------------------------------------------------------

  _facesFile() {
    return path.join(this.getRoot(), THUMB_DIR, FACES_FILE);
  }

  _peopleFile() {
    return path.join(this.getRoot(), THUMB_DIR, PEOPLE_FILE);
  }

  _namesFile() {
    return path.join(this.getRoot(), THUMB_DIR, NAMES_FILE);
  }

  _loadNames() {
    if (this._names) return this._names;
    try {
      this._names = new Map(Object.entries(JSON.parse(fs.readFileSync(this._namesFile(), 'utf8'))));
    } catch {
      this._names = new Map();
    }
    return this._names;
  }

  /**
   * Map of clusterId -> name, resolved from the anchor faces in names.json.
   * Each anchor ("<hash>:<idx>") is looked up in faces.json to find the cluster
   * that face currently belongs to, so names follow their person across
   * re-clustering. Cheap to recompute (there are only as many entries as named
   * people), so we don't cache it.
   */
  _clusterNames() {
    const map = new Map();
    const faces = this._loadFaces();
    for (const [key, name] of this._loadNames()) {
      const { hash, idx } = parseAnchor(key);
      const rec = faces.get(hash);
      const person = rec && rec.faces && rec.faces[idx] && rec.faces[idx].person;
      if (person != null && !map.has(person)) map.set(person, name);
    }
    return map;
  }

  /**
   * Give a person (cluster) a name, or clear it with an empty string. The name
   * is anchored to a stable face so it survives re-clustering: we reuse the
   * cluster's existing anchor if it already has one, otherwise anchor to its
   * representative face. Returns { ok, name }.
   */
  setName(clusterId, rawName) {
    if (!this._enabled) return { ok: false };
    const id = Number(clusterId);
    const cluster = this._loadClusterer().clusters.find((c) => c.id === id);
    if (!cluster) return { ok: false };
    const names = this._loadNames();
    const faces = this._loadFaces();
    const name = String(rawName || '').trim().slice(0, MAX_NAME_LEN);

    // Reuse an existing anchor for this cluster if there is one, so renaming
    // updates in place rather than piling up stale anchors.
    let anchorKey = null;
    for (const [key] of names) {
      const { hash, idx } = parseAnchor(key);
      const rec = faces.get(hash);
      const person = rec && rec.faces && rec.faces[idx] && rec.faces[idx].person;
      if (person === id) {
        anchorKey = key;
        break;
      }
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

  _loadFaces() {
    if (this._faces) return this._faces;
    try {
      const obj = JSON.parse(fs.readFileSync(this._facesFile(), 'utf8'));
      this._faces = new Map(Object.entries(obj));
    } catch {
      this._faces = new Map();
    }
    return this._faces;
  }

  _loadClusterer() {
    if (this._clusterer) return this._clusterer;
    try {
      this._clusterer = Clusterer.fromJSON(JSON.parse(fs.readFileSync(this._peopleFile(), 'utf8')));
    } catch {
      // No people file (or corrupt): rebuild from whatever faces we have so a
      // library scanned by an older build still gets clustered on next open.
      this._clusterer = this._rebuildClusterer();
    }
    return this._clusterer;
  }

  _rebuildClusterer() {
    const faces = this._loadFaces();
    const flat = [];
    for (const [hash, rec] of faces) {
      (rec.faces || []).forEach((f, i) => {
        if (f.desc) flat.push({ hash, faceIdx: i, score: f.score || 0, desc: f.desc });
      });
    }
    const c = Clusterer.rebuild(flat);
    // rebuild() assigns fresh ids (in score order), so the records' stale
    // person ids no longer match. Re-stamp each face to its nearest rebuilt
    // centroid and persist the corrected ids.
    for (const [, rec] of faces) {
      for (const f of rec.faces || []) {
        if (f.desc) f.person = c.nearest(f.desc);
      }
    }
    if (faces.size) this._dirtyFaces = true;
    return c;
  }

  _scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._flush().catch(() => {});
    }, 4000);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  async _flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    const dir = path.join(this.getRoot(), THUMB_DIR);
    try {
      await fsp.mkdir(dir, { recursive: true });
      if (this._dirtyFaces && this._faces) {
        this._dirtyFaces = false;
        await writeJsonAtomic(this._facesFile(), Object.fromEntries(this._faces));
      }
      if (this._dirtyPeople && this._clusterer) {
        this._dirtyPeople = false;
        await writeJsonAtomic(this._peopleFile(), this._clusterer.toJSON());
      }
      if (this._dirtyNames && this._names) {
        this._dirtyNames = false;
        await writeJsonAtomic(this._namesFile(), Object.fromEntries(this._names));
      }
    } catch {
      // Best-effort; the next change reschedules a save.
      this._dirtyFaces = this._dirtyFaces || (this._faces && true);
    }
  }

  // ---- background scan -----------------------------------------------------

  /**
   * Detect + cluster faces for every image item that hasn't been processed
   * yet. Mirrors Thumbnailer.warmUp: limited concurrency, resumable (already-
   * processed hashes are skipped), and it backs off while the gallery is
   * actively rendering so it never competes with on-screen thumbnails.
   */
  async warmUp(items) {
    if (!this._enabled) return;
    this._warmupAbort = false;
    const faces = this._loadFaces();
    this._loadClusterer();
    const root = this.getRoot();
    const pending = items.filter((m) => m.type !== 'video' && !faces.has(m.hash));

    let i = 0;
    const worker = async () => {
      while (i < pending.length && !this._warmupAbort) {
        // Yield to the user: while the gallery is actively requesting thumbs,
        // pause so detection doesn't steal cores from on-screen rendering.
        while (!this._warmupAbort && this.thumbnailer.recentlyActive(1500)) {
          await sleep(400);
        }
        if (this._warmupAbort) return;
        const m = pending[i++];
        if (faces.has(m.hash)) continue; // filled in by another worker meanwhile
        try {
          await this._process(m, root);
        } catch {
          // A single bad file must not halt the whole scan.
        }
      }
    };

    await Promise.all(Array.from({ length: POOL_SIZE }, worker));
    await this._flush();
  }

  /** Detect + record + cluster the faces for one media item. */
  async _process(m, root) {
    const abs = path.join(root, m.path);
    // Guarantee the 512px thumbnail (reuses sharp + the HEIC worker pool) and
    // detect on it — cheap, and the box coords land in the crop's own space.
    const thumbPath = await this.thumbnailer.thumb(m.hash, abs, m.type, DETECT_THUMB);
    if (!thumbPath) {
      // Couldn't render a thumbnail (e.g. a decode failure). Don't mark as
      // processed, so a later pass can retry once the thumbnail exists.
      return;
    }
    const detected = await this._detect(thumbPath);
    const clusterer = this._loadClusterer();
    const rec = { faces: detected.map((f) => ({ box: f.box, score: f.score, desc: f.desc, person: null })) };
    rec.faces.forEach((f, idx) => {
      f.person = clusterer.add(f.desc, { hash: m.hash, faceIdx: idx, score: f.score });
    });
    this._loadFaces().set(m.hash, rec);
    this._dirtyFaces = true;
    if (detected.length) this._dirtyPeople = true;
    this._scheduleSave();
  }

  // ---- worker pool ---------------------------------------------------------

  _detect(thumbPath) {
    return new Promise((resolve) => {
      this._queue.push({ thumbPath, resolve });
      this._pump();
    });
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
      slot.worker.postMessage({ id: jobId, thumbPath: item.thumbPath });
    }
  }

  _idleSlot() {
    const idle = this._pool.find((s) => !s.busy);
    if (idle) return idle;
    if (this._pool.length >= POOL_SIZE) return null;
    const slot = { worker: new Worker(FACE_WORKER), busy: false };
    slot.worker.on('message', (msg) => this._settle(slot, msg));
    slot.worker.on('error', () => this._killSlot(slot));
    slot.worker.on('exit', () => {
      if (this._pool.includes(slot)) this._killSlot(slot);
    });
    slot.worker.unref(); // never keep the process alive for a background scan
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

  /** Tear down a wedged/crashed worker; its in-flight job resolves as "no faces". */
  _killSlot(slot) {
    const i = this._pool.indexOf(slot);
    if (i >= 0) this._pool.splice(i, 1);
    slot.worker.terminate().catch(() => {});
    for (const [id, job] of this._jobs) {
      if (job.slot === slot) {
        clearTimeout(job.timer);
        this._jobs.delete(id);
        job.resolve([]);
      }
    }
    this._pump();
  }

  cancelWarmUp() {
    this._warmupAbort = true;
  }

  async dispose() {
    this._warmupAbort = true;
    for (const [, job] of this._jobs) {
      clearTimeout(job.timer);
      job.resolve([]);
    }
    this._jobs.clear();
    const pool = this._pool.splice(0);
    await Promise.all(pool.map((s) => s.worker.terminate().catch(() => {})));
    await this._flush();
  }

  // ---- queries (for the dashboard API) -------------------------------------

  /**
   * The most common faces: clusters ranked by photo count, each with a stable
   * id, a representative face for its avatar, and a name if one was set.
   * `limit` caps the row; `total` lets the UI show a "see all" affordance.
   * With `q`, results are instead the named people whose name matches the
   * query (any size) — that's how a typed name like "Valeria" finds a person.
   */
  people({ limit = 12, minSize = MIN_PERSON_SIZE, q = '' } = {}) {
    if (!this._enabled) return { people: [], total: 0 };
    const names = this._clusterNames();
    const query = String(q || '').trim().toLowerCase();
    // A name search should surface a named person even if they appear in only
    // one photo, so drop the min-size floor when querying.
    let ranked = this._loadClusterer().ranked(query ? 1 : minSize).filter((c) => c.rep);
    if (query) {
      ranked = ranked.filter((c) => {
        const n = names.get(c.id);
        return n && n.toLowerCase().includes(query);
      });
    }
    const total = ranked.length;
    const people = ranked.slice(0, limit).map((c) => ({ id: c.id, count: c.count, name: names.get(c.id) || null }));
    return { people, total };
  }

  /** The set of photo hashes that contain a given person (cluster id). */
  hashesForPerson(id) {
    const out = new Set();
    if (!this._enabled) return out;
    const pid = Number(id);
    for (const [hash, rec] of this._loadFaces()) {
      if ((rec.faces || []).some((f) => f.person === pid)) out.add(hash);
    }
    return out;
  }

  /**
   * Absolute path to a cached square avatar crop for a person, generated on
   * first request from the representative face's 512px thumbnail. Content-
   * addressed by the rep face (hash+index) so avatars survive re-clustering.
   * Returns null if the person/thumbnail can't be resolved.
   */
  async avatar(id) {
    if (!this._enabled || !sharp) return null;
    const cluster = this._loadClusterer().clusters.find((c) => c.id === Number(id));
    if (!cluster || !cluster.rep) return null;
    const { hash, faceIdx } = cluster.rep;
    const rec = this._loadFaces().get(hash);
    const face = rec && rec.faces && rec.faces[faceIdx];
    if (!face) return null;

    const dir = path.join(this.getRoot(), THUMB_DIR, FACE_CROP_DIR);
    const out = path.join(dir, `${hash}-${faceIdx}.webp`);
    if (fs.existsSync(out)) return out;

    const thumbAbs = path.join(this.getRoot(), THUMB_DIR, `${hash}-t${DETECT_THUMB}.webp`);
    if (!fs.existsSync(thumbAbs)) return null;
    try {
      const meta = await sharp(thumbAbs).metadata();
      const crop = expandBox(face.box, AVATAR_MARGIN, meta.width, meta.height);
      await fsp.mkdir(dir, { recursive: true });
      await sharp(thumbAbs)
        .extract({ left: crop.x, top: crop.y, width: crop.w, height: crop.h })
        .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' })
        .webp({ quality: 80 })
        .toFile(out);
      return out;
    } catch {
      return null;
    }
  }

  /** Drop a deleted photo's faces and its avatar crops. */
  async forget(hash) {
    if (!this._enabled) return;
    const faces = this._loadFaces();
    const rec = faces.get(hash);
    if (!rec) return;
    faces.delete(hash);
    this._dirtyFaces = true;
    // Drop any name anchor that pointed at a face in this (now-gone) photo.
    const names = this._loadNames();
    for (const key of [...names.keys()]) {
      if (parseAnchor(key).hash === hash) {
        names.delete(key);
        this._dirtyNames = true;
      }
    }
    // Remove any avatar crops that came from this photo.
    const dir = path.join(this.getRoot(), THUMB_DIR, FACE_CROP_DIR);
    const n = (rec.faces || []).length;
    for (let i = 0; i < n; i++) {
      fsp.unlink(path.join(dir, `${hash}-${i}.webp`)).catch(() => {});
    }
    // Cluster centroids/counts are now slightly stale; they'll be corrected on
    // the next rebuild. Cheap correctness for a rare op: rebuild now.
    this._clusterer = this._rebuildClusterer();
    this._dirtyPeople = true;
    this._scheduleSave();
  }
}

// Grow a detection box by `margin` on every side, clamped to the image, so the
// avatar shows the whole head with a little breathing room rather than a tight
// crop of just the face.
function expandBox([x, y, w, h], margin, imgW, imgH) {
  const dx = Math.round(w * margin);
  const dy = Math.round(h * margin);
  const left = Math.max(0, x - dx);
  const top = Math.max(0, y - dy);
  const right = Math.min(imgW, x + w + dx);
  const bottom = Math.min(imgH, y + h + dy);
  return { x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) };
}

// Split a name anchor key ("<hash>:<faceIdx>") back into its parts. The hash is
// hex (no colons), so the last colon separates the index.
function parseAnchor(key) {
  const i = key.lastIndexOf(':');
  return { hash: key.slice(0, i), idx: Number(key.slice(i + 1)) };
}

async function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(obj));
  await fsp.rename(tmp, file);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { FaceStore };
