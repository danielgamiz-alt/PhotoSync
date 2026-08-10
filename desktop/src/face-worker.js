'use strict';

// Worker thread: detects faces in one image and returns each face's box, 5
// landmarks, and a 512-d ArcFace embedding. Runs off the main thread because
// each image is a few hundred ms of CPU.
//
// Stack (InsightFace, via onnxruntime-node — pure prebuilt binary, no native
// build): SCRFD detects faces + 5 landmarks on the FULL frame; each face is
// aligned to a 112x112 canonical crop with a non-reflective similarity
// transform; ArcFace turns that into a 512-d embedding. This replaced the old
// face-api/tfjs stack, which detected on a cropped thumbnail with a much weaker
// model and grouped the same person poorly.

const { parentPort, workerData } = require('worker_threads');

let ready = null;
let ort = null;
let sharp = null;
let det = null; // SCRFD detector session
let rec = null; // ArcFace recognizer session

const DET_SIZE = 640;       // SCRFD square input (image is letterboxed into it)
const NMS_THRESH = 0.4;
const STRIDES = [8, 16, 32];
const NUM_ANCHORS = 2;
// Quality gates, supplied per model pack (see face-models.js). Below these a
// detection is usually a logo/pattern rather than a face, or is too small to
// embed reliably — both of which pollute a person's group with the wrong faces.
const DET_THRESH = typeof workerData.detThreshold === 'number' ? workerData.detThreshold : 0.7;
const MIN_FACE = typeof workerData.minFace === 'number' ? workerData.minFace : 32;

// ArcFace's canonical 5-point template at 112x112 (eyes, nose, mouth corners).
const TEMPLATE = [
  [38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041],
];

async function init() {
  ort = require('onnxruntime-node');
  sharp = require('sharp');
  // Keep ORT's own intra-op pool modest; the gentle-background pacing lives in
  // face-store, and a small pool leaves cores for the rest of the app.
  const opt = { intraOpNumThreads: workerData.intraOp || 2, graphOptimizationLevel: 'all' };
  det = await ort.InferenceSession.create(workerData.detPath, opt);
  rec = await ort.InferenceSession.create(workerData.recPath, opt);
}

// ---- alignment: non-reflective similarity transform -----------------------
function solve4(A, b) {
  const M = A.map((r) => r.slice());
  const x = b.slice();
  for (let c = 0; c < 4; c++) {
    let piv = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    [M[c], M[piv]] = [M[piv], M[c]]; [x[c], x[piv]] = [x[piv], x[c]];
    const d = M[c][c] || 1e-9;
    for (let r = 0; r < 4; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k < 4; k++) M[r][k] -= f * M[c][k];
      x[r] -= f * x[c];
    }
  }
  return [x[0] / M[0][0], x[1] / M[1][1], x[2] / M[2][2], x[3] / M[3][3]];
}
// Least-squares similarity (rotation + uniform scale + translation) mapping
// src -> dst. 2x2 part is [[a,-b],[b,a]] (det = a^2+b^2 > 0), so it rotates but
// never flips.
function similarityTransform(src, dst) {
  const ATA = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  const ATb = [0, 0, 0, 0];
  for (let i = 0; i < src.length; i++) {
    const x = src[i][0], y = src[i][1], u = dst[i][0], v = dst[i][1];
    const rows = [[[x, -y, 1, 0], u], [[y, x, 0, 1], v]];
    for (const [r, val] of rows) {
      for (let p = 0; p < 4; p++) { ATb[p] += r[p] * val; for (let q = 0; q < 4; q++) ATA[p][q] += r[p] * r[q]; }
    }
  }
  const [a, b, tx, ty] = solve4(ATA, ATb);
  return [[a, -b, tx], [b, a, ty]];
}

// ---- SCRFD detection ------------------------------------------------------
function nms(dets) {
  dets.sort((a, b) => b.score - a.score);
  const keep = [];
  const dead = new Array(dets.length).fill(false);
  for (let i = 0; i < dets.length; i++) {
    if (dead[i]) continue;
    keep.push(dets[i]);
    const [ax1, ay1, ax2, ay2] = dets[i].box;
    const areaA = (ax2 - ax1) * (ay2 - ay1);
    for (let j = i + 1; j < dets.length; j++) {
      if (dead[j]) continue;
      const [bx1, by1, bx2, by2] = dets[j].box;
      const xx1 = Math.max(ax1, bx1), yy1 = Math.max(ay1, by1);
      const xx2 = Math.min(ax2, bx2), yy2 = Math.min(ay2, by2);
      const w = Math.max(0, xx2 - xx1), h = Math.max(0, yy2 - yy1);
      const inter = w * h;
      const areaB = (bx2 - bx1) * (by2 - by1);
      if (inter / (areaA + areaB - inter) > NMS_THRESH) dead[j] = true;
    }
  }
  return keep;
}

async function detect(rgb, W, H) {
  // Letterbox the image into a DET_SIZE square at the top-left, zero-padded.
  const blob = new Float32Array(3 * DET_SIZE * DET_SIZE);
  const plane = DET_SIZE * DET_SIZE;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const si = (y * W + x) * 3;
      const di = y * DET_SIZE + x;
      blob[di] = (rgb[si] - 127.5) / 128;
      blob[plane + di] = (rgb[si + 1] - 127.5) / 128;
      blob[2 * plane + di] = (rgb[si + 2] - 127.5) / 128;
    }
  }
  const input = new ort.Tensor('float32', blob, [1, 3, DET_SIZE, DET_SIZE]);
  const out = await det.run({ [det.inputNames[0]]: input });
  const on = det.outputNames; // [score8,16,32, bbox8,16,32, kps8,16,32]
  const dets = [];
  for (let s = 0; s < STRIDES.length; s++) {
    const stride = STRIDES[s];
    const scores = out[on[s]].data;
    const bbox = out[on[s + 3]].data;
    const kps = out[on[s + 6]].data;
    const fh = DET_SIZE / stride, fw = DET_SIZE / stride;
    let idx = 0;
    for (let i = 0; i < fh; i++) {
      for (let j = 0; j < fw; j++) {
        for (let a = 0; a < NUM_ANCHORS; a++, idx++) {
          const score = scores[idx];
          if (score < DET_THRESH) continue;
          const cx = j * stride, cy = i * stride;
          const bo = idx * 4;
          const box = [cx - bbox[bo] * stride, cy - bbox[bo + 1] * stride, cx + bbox[bo + 2] * stride, cy + bbox[bo + 3] * stride];
          const ko = idx * 10;
          const pts = [];
          for (let k = 0; k < 5; k++) pts.push([cx + kps[ko + k * 2] * stride, cy + kps[ko + k * 2 + 1] * stride]);
          dets.push({ box, score, kps: pts });
        }
      }
    }
  }
  return nms(dets);
}

// Align a face to a 112x112 blob using its 5 landmarks, then ArcFace-embed it.
async function embed(rgb, W, H, kps) {
  const M = similarityTransform(kps, TEMPLATE); // image coords -> template
  const a = M[0][0], b = M[0][1], c = M[1][0], d = M[1][1];
  const det2 = a * d - b * c;
  const ia = d / det2, ib = -b / det2, ic = -c / det2, id = a / det2;
  const tx = M[0][2], ty = M[1][2];
  const outF = new Float32Array(3 * 112 * 112);
  const plane = 112 * 112;
  for (let oy = 0; oy < 112; oy++) {
    for (let ox = 0; ox < 112; ox++) {
      const px = ox - tx, py = oy - ty;
      const sx = ia * px + ib * py;
      const sy = ic * px + id * py;
      let r = 0, g = 0, bl = 0;
      if (sx >= 0 && sy >= 0 && sx < W - 1 && sy < H - 1) {
        const x0 = Math.floor(sx), y0 = Math.floor(sy);
        const fx = sx - x0, fy = sy - y0;
        const i00 = (y0 * W + x0) * 3, i10 = i00 + 3, i01 = i00 + W * 3, i11 = i01 + 3;
        const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
        r = rgb[i00] * w00 + rgb[i10] * w10 + rgb[i01] * w01 + rgb[i11] * w11;
        g = rgb[i00 + 1] * w00 + rgb[i10 + 1] * w10 + rgb[i01 + 1] * w01 + rgb[i11 + 1] * w11;
        bl = rgb[i00 + 2] * w00 + rgb[i10 + 2] * w10 + rgb[i01 + 2] * w01 + rgb[i11 + 2] * w11;
      }
      const di = oy * 112 + ox;
      outF[di] = (r - 127.5) / 127.5;
      outF[plane + di] = (g - 127.5) / 127.5;
      outF[2 * plane + di] = (bl - 127.5) / 127.5;
    }
  }
  const input = new ort.Tensor('float32', outF, [1, 3, 112, 112]);
  const out = await rec.run({ [rec.inputNames[0]]: input });
  const v = out[rec.outputNames[0]].data;
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  const e = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) e[i] = v[i] / norm;
  return e;
}

async function process(imgPath) {
  const { data, info } = await sharp(imgPath).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const dets = await detect(data, W, H);
  const faces = [];
  for (const face of dets) {
    const w = face.box[2] - face.box[0], h = face.box[3] - face.box[1];
    if (Math.min(w, h) < MIN_FACE) continue;
    const desc = await embed(data, W, H, face.kps);
    faces.push({
      box: [Math.round(face.box[0]), Math.round(face.box[1]), Math.round(w), Math.round(h)],
      score: Math.round(face.score * 1000) / 1000,
      desc, // Float32Array(512), L2-normalized
    });
  }
  return faces;
}

parentPort.on('message', async (msg) => {
  try {
    if (!ready) ready = init();
    await ready;
    const faces = await process(msg.imgPath);
    parentPort.postMessage({ id: msg.id, ok: true, faces });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String((err && err.message) || err) });
  }
});
