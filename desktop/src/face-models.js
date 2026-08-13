'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const https = require('https');
const crypto = require('crypto');
const { execFile } = require('child_process');

// Face-recognition model packs (InsightFace). Two are supported:
//
//   buffalo_s  "Standard"      — bundled with the app (~16 MB). Fast and light.
//   buffalo_l  "High accuracy" — downloaded on demand (~275 MB zip). Much better
//                                at telling similar-looking people apart, which
//                                is what stops one person's photos being mixed
//                                with another's.
//
// buffalo_l CANNOT be committed to the repo: w600k_r50.onnx is ~166 MiB and
// GitHub's hard per-file limit is 100 MiB. So it's fetched from the official
// InsightFace release on request, checksum-verified, and cached per user
// outside the app folder (so it never bloats the portable build either).
//
// Each pack carries its own clustering/detection thresholds because they are
// NOT interchangeable: the two models produce differently-scaled similarity
// distributions, and reusing one pack's numbers on the other is exactly how
// different people end up merged into one.
//
// The `match` thresholds below were calibrated by measuring, on real family
// libraries, the highest cosine similarity between faces of two DIFFERENT people
// and setting the threshold above it. That gap is the whole story of why the two
// packs differ in quality: buffalo_l keeps different people at most ~0.40 apart
// while its same-person pairs sit around 0.53, whereas buffalo_s pushed two
// different people as close as 0.487 — overlapping its same-person range, so no
// threshold can separate them reliably. High accuracy isn't a nicety here.

const BUNDLED_DIR = path.join(__dirname, '..', 'models');

// Per-user cache for downloaded packs. Kept out of the app directory so
// packaging and updates never carry a 190 MB model around.
function downloadRoot() {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir();
  return path.join(base, 'PhotoSyncServer', 'models');
}

const PACKS = {
  buffalo_s: {
    id: 'buffalo_s',
    label: 'Standard',
    // Bump when anything affecting embeddings changes; a mismatch re-scans.
    engine: 'buffalo_s.v3',
    det: 'det_500m.onnx',
    rec: 'w600k_mbf.onnx',
    bundled: true,
    // Detection quality gates: below these a "face" is usually a logo, a
    // pattern, or too small to embed reliably.
    detThreshold: 0.7,
    minFace: 32,
    // Clustering (see face-cluster.js). Set just above the 0.487 that two
    // different people reached with this model, so a merge is impossible; the
    // cost is that one person is more often split across groups, which the merge
    // UI fixes and which is much preferable to the reverse.
    match: 0.5,
    minFaces: 3,
    approxBytes: 16 * 1024 * 1024,
  },
  buffalo_l: {
    id: 'buffalo_l',
    label: 'High accuracy',
    engine: 'buffalo_l.v2',
    det: 'det_10g.onnx',
    rec: 'w600k_r50.onnx',
    bundled: false,
    detThreshold: 0.7,
    minFace: 32,
    // Comfortably above the 0.404 that two different people reached with this
    // model, and low enough that on a real 700-photo library every person came
    // out as exactly one group with no cross-person mixing.
    match: 0.45,
    minFaces: 3,
    approxBytes: 275 * 1024 * 1024,
    download: {
      url: 'https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip',
      zipSha256: '80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f',
      // Only these two files are kept; the pack's other models (landmarks,
      // age/gender) are not used and are discarded after extraction.
      files: {
        'det_10g.onnx': { size: 16923827, sha256: '5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91' },
        'w600k_r50.onnx': { size: 174383860, sha256: '4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43' },
      },
    },
  },
};

// High accuracy is the default because the Standard pack cannot reliably tell
// similar-looking family members apart (see the calibration note above), and
// getting that wrong is the difference between a useful feature and a confusing
// one. It is downloaded on the first face scan; until then, and whenever the
// download can't happen, everything degrades to the bundled pack rather than
// switching face search off.
const DEFAULT_PACK = 'buffalo_l';
const BUNDLED_PACK = 'buffalo_s';

function get(packId) {
  return PACKS[packId] || PACKS[DEFAULT_PACK];
}

/** Directory holding this pack's files, or null if it isn't installed. */
function locate(packId) {
  const pack = get(packId);
  for (const dir of [path.join(BUNDLED_DIR, pack.id), path.join(downloadRoot(), pack.id)]) {
    if (fs.existsSync(path.join(dir, pack.det)) && fs.existsSync(path.join(dir, pack.rec))) return dir;
  }
  return null;
}

function isInstalled(packId) {
  return locate(packId) !== null;
}

/**
 * The pack we can actually run: the requested one when installed, otherwise the
 * bundled one. Callers use this so a missing download degrades to Standard
 * rather than switching face search off. Note the fallback is the BUNDLED pack,
 * not the default one — the default is itself a download.
 */
function resolve(packId) {
  const dir = locate(packId);
  if (dir) return { pack: get(packId), dir };
  const fallbackDir = locate(BUNDLED_PACK);
  return fallbackDir ? { pack: get(BUNDLED_PACK), dir: fallbackDir } : null;
}

function listPacks() {
  return Object.values(PACKS).map((p) => ({
    id: p.id,
    label: p.label,
    bundled: p.bundled,
    installed: isInstalled(p.id),
    approxBytes: p.approxBytes,
  }));
}

// ---- download ------------------------------------------------------------

function httpGet(url, onResponse, onError, redirects = 0) {
  if (redirects > 5) return onError(new Error('too many redirects'));
  https
    .get(url, { headers: { 'user-agent': 'PhotoSyncServer' } }, (res) => {
      // GitHub release downloads redirect to a storage host.
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return httpGet(new URL(res.headers.location, url).toString(), onResponse, onError, redirects + 1);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return onError(new Error(`download failed: HTTP ${res.statusCode}`));
      }
      onResponse(res);
    })
    .on('error', onError);
}

function sha256File(file) {
  return new Promise((resolve2, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve2(h.digest('hex'))).on('error', reject);
  });
}

// The desktop app is Windows-only and already shells out to PowerShell (see
// folder-dialog.js), so we use Expand-Archive rather than pulling in a zip
// dependency for this one job.
function unzip(zipPath, destDir) {
  return new Promise((resolve2, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`],
      (err) => (err ? reject(err) : resolve2()),
    );
  });
}

/**
 * Ensure a pack is installed, downloading it if needed. The archive is
 * checksum-verified before extraction and each kept model is verified again by
 * size + SHA-256, so a truncated or tampered download is never used.
 * `onProgress({ received, total, percent })` is called while downloading.
 */
async function ensure(packId, onProgress = () => {}) {
  const pack = get(packId);
  if (isInstalled(pack.id)) return { ok: true, alreadyInstalled: true };
  if (!pack.download) return { ok: false, error: `${pack.id} is not downloadable` };

  const destDir = path.join(downloadRoot(), pack.id);
  const tmpDir = path.join(downloadRoot(), `.tmp-${pack.id}`);
  await fsp.mkdir(tmpDir, { recursive: true });
  const zipPath = path.join(tmpDir, `${pack.id}.zip`);

  try {
    await new Promise((resolve2, reject) => {
      httpGet(
        pack.download.url,
        (res) => {
          const total = parseInt(res.headers['content-length'] || '0', 10);
          let received = 0;
          let lastTick = 0;
          const out = fs.createWriteStream(zipPath);
          res.on('data', (c) => {
            received += c.length;
            const now = Date.now();
            if (now - lastTick > 500) {
              lastTick = now;
              onProgress({ received, total, percent: total ? Math.round((received / total) * 100) : 0 });
            }
          });
          res.pipe(out);
          out.on('finish', () => resolve2());
          out.on('error', reject);
          res.on('error', reject);
        },
        reject,
      );
    });

    const zipHash = await sha256File(zipPath);
    if (zipHash !== pack.download.zipSha256) {
      throw new Error('downloaded model archive failed its integrity check');
    }

    const extractDir = path.join(tmpDir, 'x');
    await unzip(zipPath, extractDir);

    // The archive may contain the files at the root or inside a folder.
    const findFile = async (name) => {
      for (const candidate of [path.join(extractDir, name), path.join(extractDir, pack.id, name)]) {
        if (fs.existsSync(candidate)) return candidate;
      }
      return null;
    };

    await fsp.mkdir(destDir, { recursive: true });
    for (const [name, expect] of Object.entries(pack.download.files)) {
      const src = await findFile(name);
      if (!src) throw new Error(`model file ${name} missing from archive`);
      const stat = await fsp.stat(src);
      if (stat.size !== expect.size) throw new Error(`model file ${name} has unexpected size`);
      if ((await sha256File(src)) !== expect.sha256) throw new Error(`model file ${name} failed its integrity check`);
      await fsp.copyFile(src, path.join(destDir, name));
    }
    return { ok: true };
  } catch (err) {
    // Don't leave a half-installed pack behind.
    await fsp.rm(destDir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: String((err && err.message) || err) };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { PACKS, DEFAULT_PACK, BUNDLED_PACK, get, locate, isInstalled, resolve, listPacks, ensure, downloadRoot };
