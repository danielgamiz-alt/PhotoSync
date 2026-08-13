'use strict';

// Grouping ArcFace face embeddings into people.
//
// ArcFace embeddings are L2-normalized 512-d vectors: the same person's faces
// have high cosine similarity, different people low. We don't know how many
// people a library holds, so the grouping has to discover them.
//
// This is a port of the algorithm Immich uses (a k-NN variant of DBSCAN), which
// replaced an earlier centroid-based scheme here. The difference matters, and
// measurably so on a real library:
//
//   * Faces are compared FACE-TO-FACE, never face-to-centroid. A person's mean
//     embedding sits at their average appearance, so a profile shot, sunglasses
//     or a new beard falls outside it and used to start a group of its own —
//     while a centroid that had absorbed two people became a magnet that pulled
//     in everybody. Measured on a 700-photo library, same-person pairs have a
//     median cosine of only ~0.53, so a threshold high enough to be safe
//     against a drifting centroid (0.68) rejected most genuine matches: 76 of
//     100 groups came out as single faces.
//   * A face may only FOUND a person if it is a "core point" — at least
//     `minFaces` faces (itself included) sit within the threshold. That is what
//     keeps logos, patterns, motion-blurred faces and one-off strangers from
//     each becoming a "person", without needing a harsh similarity threshold.
//   * A face that matches nothing is left UNASSIGNED rather than seeded as a new
//     person, and retried by `sweep()` once the library holds more faces.
//   * Nothing merges two people automatically. An accidental merge is confusing
//     and hard to undo, whereas a person split in two is visible and fixable —
//     so splits are the failure we accept, and `mergePeople` (driven by the UI)
//     is how they get repaired.
//
// User corrections — merges and removed faces — are keyed to content-addressed
// face anchors ("<hash>:<faceIdx>") rather than person ids, because ids are
// reassigned on every rebuild. `applyCorrections` re-derives them afterwards, so
// a correction survives re-clustering. This mirrors how names are anchored (see
// face-store.js).

const DIM = 512;

// Cosine-similarity threshold for "these two faces are the same person", and how
// many near neighbours a face needs before it may found a new person. The active
// model pack supplies its own (see face-models.js) because the two packs'
// similarity distributions differ; these are the fallbacks.
const T_MATCH = 0.45;
const MIN_FACES = 3;

const dot = (a, b) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

function normalize(v) {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i] * v[i];
  n = Math.sqrt(n) || 1;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / n;
  return out;
}

const anchorOf = (hash, faceIdx) => `${hash}:${faceIdx}`;

/**
 * Every known face, plus which person each belongs to.
 *
 * Embeddings live in one contiguous Float32Array rather than a vector per face:
 * a search is a linear scan over all of them, and the flat layout keeps that
 * scan cache-friendly enough to stay a few milliseconds even at library scale.
 */
class PeopleIndex {
  constructor({ match = T_MATCH, minFaces = MIN_FACES } = {}) {
    this.match = match;
    this.minFaces = minFaces;
    // "So close it cannot be anyone else" — lets `_assign` stop scanning early.
    this.certain = Math.min(0.9, match + 0.15);
    this._vec = new Float32Array(0);
    this._cap = 0;
    this.n = 0;
    // Parallel to the vector rows: { hash, faceIdx, score, person }.
    this.meta = [];
    this._rowByAnchor = new Map();
    this.nextId = 1;
    // User corrections, anchored to faces so they outlive person ids.
    this.merges = [];        // [anchorA, anchorB] — "these two are one person"
    this.detached = new Set(); // anchors excluded from every person
  }

  // ---- storage -------------------------------------------------------------

  _grow(rows) {
    if (this.n + rows <= this._cap) return;
    const cap = Math.max(1024, this._cap * 2, this.n + rows);
    const next = new Float32Array(cap * DIM);
    next.set(this._vec.subarray(0, this.n * DIM));
    this._vec = next;
    this._cap = cap;
  }

  /**
   * Add a face's embedding without assigning it, or overwrite the embedding of a
   * face already known (a photo re-scanned after being restored). Returns its row.
   */
  put({ hash, faceIdx, score = 0, size = 0, emb }) {
    const anchor = anchorOf(hash, faceIdx);
    const existing = this._rowByAnchor.get(anchor);
    let row = existing;
    if (row == null) {
      this._grow(1); // must come before claiming the row, so the buffer can hold it
      row = this.n++;
      this.meta[row] = { hash, faceIdx, score, size, person: null };
      this._rowByAnchor.set(anchor, row);
    } else {
      // A re-scan can change how clearly the face was detected.
      this.meta[row].score = score;
      this.meta[row].size = size;
    }
    this._vec.set(emb, row * DIM);
    return row;
  }

  row(anchor) {
    const r = this._rowByAnchor.get(anchor);
    return r == null ? null : r;
  }

  _sim(row, emb) {
    const off = row * DIM;
    let s = 0;
    for (let i = 0; i < DIM; i++) s += this._vec[off + i] * emb[i];
    return s;
  }

  /** Every row within the match threshold of `emb`, nearest first (diagnostics). */
  neighbours(emb, skipRow = -1) {
    const hits = [];
    for (let r = 0; r < this.n; r++) {
      if (r === skipRow) continue;
      const m = this.meta[r];
      if (!m || this.detached.has(anchorOf(m.hash, m.faceIdx))) continue;
      const s = this._sim(r, emb);
      if (s >= this.match) hits.push({ row: r, sim: s });
    }
    hits.sort((a, b) => b.sim - a.sim);
    return hits;
  }

  // ---- assignment ----------------------------------------------------------

  /**
   * Decide which person a face belongs to. Returns the person id, or null when
   * the face is an outlier for now — the caller leaves it unassigned and a later
   * `sweep()` reconsiders it once the library holds more faces.
   *
   * Two rules, in order: inherit the person of the NEAREST neighbour that has
   * one (a face may always do this, however few neighbours it has, so a single
   * new photo of a known face still lands in the right group), otherwise found a
   * new person only if this is a core point — at least `minFaces` faces
   * including itself sit within the threshold.
   *
   * Written as one fused scan rather than "collect neighbours, then sort": at
   * library scale a scan touches every embedding, so the allocation and sort
   * dominated. `certain` short-circuits the scan when an unambiguously close
   * match is found — at that similarity no later row could plausibly be a
   * different person, so finishing the scan cannot change the answer.
   */
  _assign(row) {
    const m = this.meta[row];
    if (!m || this.detached.has(anchorOf(m.hash, m.faceIdx))) return null;
    const emb = this._vec.subarray(row * DIM, row * DIM + DIM);
    let person = null;
    let bestSim = -2;
    let near = 0;
    const unassigned = [];
    for (let r = 0; r < this.n; r++) {
      if (r === row) continue;
      const other = this.meta[r];
      if (!other || this.detached.has(anchorOf(other.hash, other.faceIdx))) continue;
      const s = this._sim(r, emb);
      if (s < this.match) continue;
      near++;
      if (other.person == null) { unassigned.push(r); continue; }
      if (s > bestSim) {
        bestSim = s;
        person = other.person;
        if (s >= this.certain) break;
      }
    }
    if (person != null) { m.person = person; return person; }
    if (near + 1 >= this.minFaces) {
      // Founding a person: its neighbourhood joins it, exactly as a DBSCAN core
      // point pulls in its whole epsilon-neighbourhood. Without this the faces
      // scanned before this one would sit unassigned until the next sweep.
      m.person = this.nextId++;
      for (const r of unassigned) this.meta[r].person = m.person;
      return m.person;
    }
    return null;
  }

  /**
   * Assign one newly-embedded face. `ref` = { hash, faceIdx, score }. Returns the
   * person id it joined, or null if it's an outlier for now.
   */
  add(emb, ref) {
    const row = this.put({ ...ref, emb });
    const person = this._assign(row);
    if (person != null) this.applyCorrections();
    return this.meta[row].person;
  }

  /**
   * Reconsider every unassigned face. Cheap (pure vector math) and worth running
   * whenever the library has grown, because a face that had no neighbours at the
   * time may have several now.
   */
  sweep() {
    let assigned = 0;
    for (const r of this._byScore()) {
      if (this.meta[r].person != null) continue;
      if (this._assign(r) != null) assigned++;
    }
    if (assigned) this.applyCorrections();
    return assigned;
  }

  _byScore() {
    return Array.from({ length: this.n }, (_, r) => r)
      .sort((a, b) => (this.meta[b].score || 0) - (this.meta[a].score || 0));
  }

  /**
   * Re-derive every person from scratch. Faces are processed
   * highest-detection-score first, so the clearest examples found the people and
   * the awkward ones join them rather than the other way round; a second pass
   * then retries whatever was left over against the now-populated index.
   */
  rebuild() {
    const order = this._byScore();
    for (const r of order) this.meta[r].person = null;
    this.nextId = 1;
    for (const r of order) this._assign(r);
    for (const r of order) if (this.meta[r].person == null) this._assign(r);
    // Corrections first, then one more pass: a merge can give a person to a face
    // that the core-point rule left out, and its neighbours can then inherit it.
    this.applyCorrections();
    for (const r of order) if (this.meta[r].person == null) this._assign(r);
    this.applyCorrections();
  }

  // ---- user corrections ----------------------------------------------------

  /** Record that two people are one, keyed to a face in each so it survives a rebuild. */
  mergePeople(idA, idB) {
    const a = this.repOf(idA), b = this.repOf(idB);
    if (!a || !b || idA === idB) return { ok: false };
    this.merges.push([anchorOf(a.hash, a.faceIdx), anchorOf(b.hash, b.faceIdx)]);
    this.applyCorrections();
    return { ok: true, person: this.meta[this.row(anchorOf(a.hash, a.faceIdx))].person };
  }

  /** Exclude one face from every person — the "that isn't them" correction. */
  detach(hash, faceIdx) {
    const anchor = anchorOf(hash, faceIdx);
    const row = this.row(anchor);
    if (row == null) return { ok: false };
    this.detached.add(anchor);
    this.meta[row].person = null;
    return { ok: true };
  }

  /** Re-apply merges (and removals) on top of whatever the clustering produced. */
  applyCorrections() {
    for (const anchor of this.detached) {
      const row = this.row(anchor);
      if (row != null) this.meta[row].person = null;
    }
    // Union-find over the person ids the merged anchors currently land in. A
    // merged face that the grouping left unassigned (its group may have fallen
    // below the core-point minimum this time round) takes the other side's
    // person, so the user's correction is never quietly undone by re-grouping.
    const parent = new Map();
    const find = (x) => {
      while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
      return x;
    };
    const add = (x) => { if (!parent.has(x)) parent.set(x, x); };
    for (const [a, b] of this.merges) {
      const ra = this.row(a), rb = this.row(b);
      if (ra == null || rb == null) continue;
      const pa = this.meta[ra].person, pb = this.meta[rb].person;
      if (pa == null && pb == null) {
        this.meta[ra].person = this.meta[rb].person = this.nextId++;
        continue;
      }
      if (pa == null) { this.meta[ra].person = pb; continue; }
      if (pb == null) { this.meta[rb].person = pa; continue; }
      if (pa === pb) continue;
      add(pa); add(pb);
      const x = find(pa), y = find(pb);
      if (x !== y) parent.set(y, x);
    }
    if (!parent.size) return;
    for (const m of this.meta) {
      if (m && m.person != null && parent.has(m.person)) m.person = find(m.person);
    }
  }

  // ---- queries -------------------------------------------------------------

  /** Rows grouped by person: Map<personId, rowIndex[]>. */
  groups() {
    const g = new Map();
    for (let r = 0; r < this.n; r++) {
      const p = this.meta[r].person;
      if (p == null) continue;
      if (!g.has(p)) g.set(p, []);
      g.get(p).push(r);
    }
    return g;
  }

  /**
   * How good a face is as the picture OF this person. Detection score alone
   * picked tiny faces: above ~0.9 the detector is simply saying "definitely a
   * face", and among those the one that fills more of the frame makes the sharper
   * avatar. `size` is the face's short edge as a fraction of the photo, so the
   * square root keeps a much larger face preferred without letting one enormous
   * blurry close-up beat a clean portrait.
   */
  _quality(m) {
    return (m.score || 0) * Math.sqrt(m.size || 0.0001);
  }

  _bestOf(rows) {
    let best = null;
    for (const r of rows) {
      const m = this.meta[r];
      if (!best || this._quality(m) > this._quality(best)) best = m;
    }
    return best ? { hash: best.hash, faceIdx: best.faceIdx, score: best.score || 0 } : null;
  }

  /** The face that best represents a person — its avatar and its name anchor. */
  repOf(id) {
    const rows = [];
    for (let r = 0; r < this.n; r++) if (this.meta[r].person === Number(id)) rows.push(r);
    return this._bestOf(rows);
  }

  /** People with at least `minSize` faces, largest first: { id, count, rep }. */
  ranked(minSize = 1) {
    const out = [];
    for (const [id, rows] of this.groups()) {
      if (rows.length < minSize) continue;
      out.push({ id, count: rows.length, rep: this._bestOf(rows) });
    }
    return out.sort((a, b) => b.count - a.count);
  }

  /** The person a face belongs to, or null. */
  personOf(hash, faceIdx) {
    const row = this.row(anchorOf(hash, faceIdx));
    return row == null ? null : this.meta[row].person;
  }

  /**
   * A person's faces, least typical first — each one's similarity to the group's
   * average, ascending. This is the order that matters for reviewing a group:
   * if a face doesn't belong, it is by definition the one least like the rest, so
   * it surfaces at the top instead of being buried among hundreds of correct
   * ones. `sim` comes back with each face so the caller can show how sure it is.
   */
  facesOf(id) {
    const pid = Number(id);
    const rows = [];
    for (let r = 0; r < this.n; r++) if (this.meta[r].person === pid) rows.push(r);
    if (!rows.length) return [];
    const mean = new Float64Array(DIM);
    for (const r of rows) for (let i = 0; i < DIM; i++) mean[i] += this._vec[r * DIM + i];
    const centre = normalize(Float32Array.from(mean));
    return rows
      .map((r) => {
        const m = this.meta[r];
        return { hash: m.hash, faceIdx: m.faceIdx, score: m.score, sim: Math.round(this._sim(r, centre) * 1000) / 1000 };
      })
      .sort((a, b) => a.sim - b.sim);
  }

  /** Drop every face of a deleted photo, along with corrections that named it. */
  forget(hash) {
    const rows = [];
    for (let r = 0; r < this.n; r++) if (this.meta[r].hash === hash) rows.push(r);
    if (!rows.length) return false;
    // Compact the flat array by moving the tail rows down over the removed ones.
    const keep = [];
    for (let r = 0; r < this.n; r++) if (this.meta[r].hash !== hash) keep.push(r);
    const vec = new Float32Array(this._cap * DIM);
    const meta = [];
    this._rowByAnchor.clear();
    keep.forEach((src, dst) => {
      vec.set(this._vec.subarray(src * DIM, src * DIM + DIM), dst * DIM);
      meta[dst] = this.meta[src];
      this._rowByAnchor.set(anchorOf(meta[dst].hash, meta[dst].faceIdx), dst);
    });
    this._vec = vec;
    this.meta = meta;
    this.n = keep.length;
    this.merges = this.merges.filter(([a, b]) => this.row(a) != null && this.row(b) != null);
    for (const anchor of [...this.detached]) if (this.row(anchor) == null) this.detached.delete(anchor);
    return true;
  }

  // ---- persistence ---------------------------------------------------------
  // Only the bookkeeping and the user's corrections are persisted: which person
  // each face belongs to already lives in faces.json, and the embeddings are
  // re-loaded from there too, so there is no second copy to drift.

  toJSON() {
    return {
      version: 2,
      nextId: this.nextId,
      match: this.match,
      minFaces: this.minFaces,
      merges: this.merges,
      detached: [...this.detached],
    };
  }

  static fromJSON(obj, opts = {}) {
    // `undefined` (not null) so the constructor defaults apply when neither the
    // caller nor the file supplies a threshold.
    const idx = new PeopleIndex({
      match: opts.match != null ? opts.match : ((obj && obj.match) || undefined),
      minFaces: opts.minFaces != null ? opts.minFaces : ((obj && obj.minFaces) || undefined),
    });
    if (obj) {
      idx.nextId = obj.nextId || 1;
      if (Array.isArray(obj.merges)) idx.merges = obj.merges.filter((p) => Array.isArray(p) && p.length === 2);
      if (Array.isArray(obj.detached)) idx.detached = new Set(obj.detached);
    }
    return idx;
  }
}

module.exports = { PeopleIndex, normalize, dot, DIM, T_MATCH, MIN_FACES, anchorOf };
