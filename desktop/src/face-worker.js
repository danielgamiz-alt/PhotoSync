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
//
// The detector runs on a 640px letterboxed copy — its native input size — but
// the coordinates it returns are scaled back to the source image, so the 112x112
// crop handed to ArcFace is cut from the FULL-resolution frame. This matters more
// than it sounds: on a phone photo a face is often only 50-70px across once the
// frame has been squeezed into 640, and upscaling that to 112 feeds the
// recognizer mostly blur. Measured on a real library, 77% of faces were under
// 112px in the old 640px input. Immich does the same thing (`letterbox` returns a
// scale factor and `align_face` warps out of the full-size array).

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
// Average each embedding with the one from the mirrored crop. A standard, cheap
// bit of test-time augmentation: it cancels some of the left/right asymmetry that
// lighting and pose introduce. Costs a second recognizer pass per face.
const FLIP_TTA = workerData.flipTta !== false;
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
  // libvips keeps recently-read files open in its operation cache, which on
  // Windows makes the input file un-deletable (EBUSY) — and the caller deletes
  // each face-detection input right after we read it. Nothing here is ever read
  // twice, so the cache only costs us memory in a background worker anyway.
  sharp.cache(false);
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

/**
 * Detect faces on a DET_SIZE letterbox of the image. `rgb`/`W`/`H` describe the
 * already-downscaled copy and `scale` is how much smaller it is than the source,
 * so every returned box and landmark is divided back into source coordinates.
 */
async function detect(rgb, W, H, scale) {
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
          // Straight back out of the letterbox into source-image coordinates.
          const box = [
            (cx - bbox[bo] * stride) / scale, (cy - bbox[bo + 1] * stride) / scale,
            (cx + bbox[bo + 2] * stride) / scale, (cy + bbox[bo + 3] * stride) / scale,
          ];
          const ko = idx * 10;
          const pts = [];
          for (let k = 0; k < 5; k++) {
            pts.push([(cx + kps[ko + k * 2] * stride) / scale, (cy + kps[ko + k * 2 + 1] * stride) / scale]);
          }
          dets.push({ box, score, kps: pts });
        }
      }
    }
  }
  return nms(dets);
}

// Warp a face to the canonical 112x112 ArcFace crop using its 5 landmarks,
// sampling bilinearly from the full-resolution frame. `mirror` flips the output
// horizontally, which is how the flip-TTA pass gets its second view.
function alignCrop(rgb, W, H, kps, mirror) {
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
      const di = oy * 112 + (mirror ? 111 - ox : ox);
      outF[di] = (r - 127.5) / 127.5;
      outF[plane + di] = (g - 127.5) / 127.5;
      outF[2 * plane + di] = (bl - 127.5) / 127.5;
    }
  }
  return outF;
}

function l2normalize(v, out = new Float32Array(v.length)) {
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i] / norm;
  return out;
}

async function runRecognizer(blob) {
  const input = new ort.Tensor('float32', blob, [1, 3, 112, 112]);
  const out = await rec.run({ [rec.inputNames[0]]: input });
  return out[rec.outputNames[0]].data;
}

/** 512-d L2-normalized embedding for one face. */
async function embed(rgb, W, H, kps) {
  const v = await runRecognizer(alignCrop(rgb, W, H, kps, false));
  if (!FLIP_TTA) return l2normalize(v);
  // Average the two views in normalized space, then renormalize, so neither view
  // dominates because the model happened to give it a longer vector.
  const a = l2normalize(v);
  const b = l2normalize(await runRecognizer(alignCrop(rgb, W, H, kps, true)));
  const sum = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) sum[i] = a[i] + b[i];
  return l2normalize(sum);
}

async function process(imgPath) {
  // Full-resolution frame, used for the recognizer crops.
  const { data, info } = await sharp(imgPath).removeAlpha().toColourspace('srgb')
    .raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;

  // Detector copy: scaled so the long edge is DET_SIZE. Resizing the raw buffer
  // avoids decoding the file a second time. Note this UPSCALES a small image to
  // fill the canvas, which the old code did not do — a photo under 640px used to
  // sit in the corner of a mostly-black square at reduced effective scale.
  const small = await sharp(data, { raw: { width: W, height: H, channels: 3 } })
    .resize(DET_SIZE, DET_SIZE, { fit: 'inside' })
    .raw().toBuffer({ resolveWithObject: true });
  const scale = small.info.width / W;
  const dets = await detect(small.data, small.info.width, small.info.height, scale);

  const faces = [];
  for (const face of dets) {
    const w = face.box[2] - face.box[0], h = face.box[3] - face.box[1];
    // Size gate in detector-canvas pixels, so the threshold means the same thing
    // whatever resolution the source frame happens to be.
    if (Math.min(w, h) * scale < MIN_FACE) continue;
    const desc = await embed(data, W, H, face.kps);
    faces.push({
      // Fractions of the frame, not pixels: an avatar crop can then come from any
      // derivative of the photo, and the numbers survive a change of input size.
      box: [face.box[0] / W, face.box[1] / H, w / W, h / H].map((v) => Math.round(v * 1e5) / 1e5),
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
