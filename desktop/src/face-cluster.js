'use strict';

// Clustering of ArcFace face embeddings into people.
//
// ArcFace embeddings are L2-normalized 512-d vectors; the same person's faces
// have high cosine similarity and different people have low similarity. We
// don't know how many people a library holds, so we cluster in two passes:
//   1. leader pass  — each face joins the nearest cluster centroid if it's
//      similar enough, else seeds a new cluster (centroid = running mean);
//   2. merge pass    — clusters whose centroids are close are merged, which
//      repairs the split a pure leader pass makes when someone's first few
//      faces happen to be varied (profile, sunglasses, bad light).
//
// Seeding the leader pass from the highest-detection-score faces first makes
// the initial centroids cleaner, so a from-scratch `rebuild` groups better than
// the arrival order the live scan produces. Re-clustering only touches cached
// vectors (no image decoding / model inference), so it's cheap to run often.

const DIM = 512;
// Fallback cosine thresholds. In practice the active model pack supplies its
// own (see face-models.js) because the two packs' similarity distributions
// differ — reusing one pack's numbers on the other merges different people.
// JOIN is used in the leader pass; MERGE (slightly looser) in the merge pass.
const T_JOIN = 0.62;
const T_MERGE = 0.58;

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

class Clusterer {
  constructor({ join = T_JOIN, merge = T_MERGE } = {}) {
    this.join = join;
    this.merge = merge;
    // { id, count, sum:Float32(512), c:Float32(512) normalized centroid,
    //   rep:{hash,faceIdx,score}, members:[{hash,faceIdx}] (transient) }
    this.clusters = [];
    this.nextId = 1;
  }

  /** Nearest cluster to `emb` (assumed L2-normalized): { cluster, sim } or null. */
  _nearest(emb) {
    let best = null;
    let bestSim = -2;
    for (const c of this.clusters) {
      const s = dot(emb, c.c);
      if (s > bestSim) { bestSim = s; best = c; }
    }
    return best ? { cluster: best, sim: bestSim } : null;
  }

  /** Just the id of the nearest cluster within the join threshold, or null. */
  nearest(emb) {
    const n = this._nearest(emb);
    return n && n.sim >= this.join ? n.cluster.id : null;
  }

  _absorb(cluster, emb, ref) {
    cluster.count++;
    for (let i = 0; i < DIM; i++) cluster.sum[i] += emb[i];
    cluster.c = normalize(cluster.sum);
    if (ref) {
      cluster.members.push({ hash: ref.hash, faceIdx: ref.faceIdx });
      if (!cluster.rep || (ref.score || 0) > cluster.rep.score) {
        cluster.rep = { hash: ref.hash, faceIdx: ref.faceIdx, score: ref.score || 0 };
      }
    }
    return cluster.id;
  }

  /**
   * Assign one embedding (L2-normalized) to a cluster — joining the nearest
   * within the join threshold, else starting a new one. `ref` =
   * {hash,faceIdx,score}. Returns the cluster id it joined.
   */
  add(emb, ref) {
    const n = this._nearest(emb);
    if (n && n.sim >= this.join) return this._absorb(n.cluster, emb, ref);
    const cluster = {
      id: this.nextId++,
      count: 1,
      sum: Float32Array.from(emb),
      c: Float32Array.from(emb),
      rep: ref ? { hash: ref.hash, faceIdx: ref.faceIdx, score: ref.score || 0 } : null,
      members: ref ? [{ hash: ref.hash, faceIdx: ref.faceIdx }] : [],
    };
    this.clusters.push(cluster);
    return cluster.id;
  }

  /** Merge clusters whose centroids are within the merge threshold. */
  mergePass() {
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = 0; i < this.clusters.length && !merged; i++) {
        for (let j = i + 1; j < this.clusters.length; j++) {
          if (dot(this.clusters[i].c, this.clusters[j].c) >= this.merge) {
            const a = this.clusters[i], b = this.clusters[j];
            for (let k = 0; k < DIM; k++) a.sum[k] += b.sum[k];
            a.count += b.count;
            a.c = normalize(a.sum);
            a.members.push(...b.members);
            if (b.rep && (!a.rep || b.rep.score > a.rep.score)) a.rep = b.rep;
            this.clusters.splice(j, 1);
            merged = true;
            break;
          }
        }
      }
    }
  }

  /** Clusters ranked by size (largest first), at least `minSize` members. */
  ranked(minSize = 1) {
    return this.clusters.filter((c) => c.count >= minSize).sort((a, b) => b.count - a.count);
  }

  toJSON() {
    return {
      version: 1,
      nextId: this.nextId,
      join: this.join,
      merge: this.merge,
      // Persist the running sum (centroid derives from it) + rep. Members are
      // transient (faces.json already records each face's person id).
      clusters: this.clusters.map((c) => ({ id: c.id, count: c.count, sum: Array.from(c.sum), rep: c.rep })),
    };
  }

  static fromJSON(obj) {
    const c = new Clusterer({ join: obj && obj.join, merge: obj && obj.merge });
    if (obj && Array.isArray(obj.clusters)) {
      c.clusters = obj.clusters.map((x) => {
        const sum = Float32Array.from(x.sum);
        return { id: x.id, count: x.count, sum, c: normalize(sum), rep: x.rep || null, members: [] };
      });
      c.nextId = obj.nextId || (c.clusters.reduce((m, x) => Math.max(m, x.id), 0) + 1);
    }
    return c;
  }

  /**
   * Build clusters from scratch over every face, then merge. `faces` =
   * [{hash, faceIdx, score, emb:Float32(512) normalized}]. Returns the
   * clusterer; each cluster's `members` lists the faces it owns, so the caller
   * can stamp person ids back onto faces.json.
   */
  static rebuild(faces, opts) {
    const c = new Clusterer(opts);
    const ordered = faces.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
    for (const f of ordered) c.add(f.emb, { hash: f.hash, faceIdx: f.faceIdx, score: f.score || 0 });
    c.mergePass();
    return c;
  }
}

module.exports = { Clusterer, normalize, dot, DIM, T_JOIN, T_MERGE };
