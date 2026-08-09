'use strict';

// Greedy online clustering of face embeddings into "people".
//
// face-api's face-recognition net outputs a 128-d descriptor per face; the
// same person's faces sit close together in that space and different people
// sit far apart. We don't know how many people are in a library ahead of time,
// so we cluster incrementally: each new descriptor joins the nearest existing
// cluster if it's within a distance threshold, otherwise it seeds a new one.
// Clusters ranked by member count are the "most common faces".
//
// This is deliberately simple (and order-dependent) rather than a full
// offline DBSCAN/agglomerative pass — it streams cheaply as the background
// face scan produces descriptors, and a whole-library `rebuild` is available
// when we want a cleaner, order-independent grouping.

// The canonical face-api threshold for "same person" on these descriptors is a
// Euclidean distance of 0.6. We use a slightly tighter default so we err
// toward splitting one person into two clusters (fixable later by a merge UI)
// rather than merging two different people into one (confusing and hard to
// undo from the UI).
const DEFAULT_THRESHOLD = 0.55;

/** Euclidean distance between two equal-length numeric vectors. */
function distance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

class Clusterer {
  constructor({ threshold = DEFAULT_THRESHOLD } = {}) {
    this.threshold = threshold;
    // { id, count, centroid:[128], rep:{ hash, faceIdx, score } }
    this.clusters = [];
    this.nextId = 1;
  }

  /**
   * Assign one face descriptor to a cluster (joining the nearest within the
   * threshold, else starting a new cluster). `ref` = { hash, faceIdx, score }
   * identifies the source face so a cluster can point at a representative crop.
   * Returns the cluster id the face joined.
   */
  add(desc, ref) {
    let best = null;
    let bestD = Infinity;
    for (const c of this.clusters) {
      const d = distance(desc, c.centroid);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }

    if (best && bestD <= this.threshold) {
      // Running mean keeps the centroid representative without storing every
      // member vector on the cluster.
      const n = best.count;
      for (let i = 0; i < desc.length; i++) {
        best.centroid[i] = (best.centroid[i] * n + desc[i]) / (n + 1);
      }
      best.count = n + 1;
      // Prefer the most confidently-detected face as the cluster's avatar — it
      // tends to be the sharpest, most front-facing crop.
      if (ref && (!best.rep || ref.score > best.rep.score)) best.rep = ref;
      return best.id;
    }

    const cluster = { id: this.nextId++, count: 1, centroid: desc.slice(), rep: ref || null };
    this.clusters.push(cluster);
    return cluster.id;
  }

  /** The id of the cluster whose centroid is nearest `desc`, or null if none. */
  nearest(desc) {
    let best = null;
    let bestD = Infinity;
    for (const c of this.clusters) {
      const d = distance(desc, c.centroid);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best ? best.id : null;
  }

  /** Clusters ranked by size (largest first) with at least `minSize` members. */
  ranked(minSize = 1) {
    return this.clusters
      .filter((c) => c.count >= minSize)
      .sort((a, b) => b.count - a.count);
  }

  toJSON() {
    return { version: 1, nextId: this.nextId, threshold: this.threshold, clusters: this.clusters };
  }

  static fromJSON(obj) {
    const c = new Clusterer({ threshold: obj && obj.threshold });
    if (obj && Array.isArray(obj.clusters)) {
      c.clusters = obj.clusters;
      c.nextId = obj.nextId || (c.clusters.reduce((m, x) => Math.max(m, x.id), 0) + 1);
    }
    return c;
  }

  /**
   * Rebuild clusters from scratch over every known face. Seeding from the
   * highest-scoring faces first makes the initial centroids cleaner, so the
   * grouping is better than the streaming order the live scan produces.
   * `faces` = [{ hash, faceIdx, score, desc:[128] }].
   */
  static rebuild(faces, opts) {
    const c = new Clusterer(opts);
    const ordered = faces.slice().sort((a, b) => (b.score || 0) - (a.score || 0));
    for (const f of ordered) {
      c.add(f.desc, { hash: f.hash, faceIdx: f.faceIdx, score: f.score || 0 });
    }
    return c;
  }
}

module.exports = { Clusterer, distance, DEFAULT_THRESHOLD };
