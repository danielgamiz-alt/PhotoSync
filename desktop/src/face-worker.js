'use strict';

// Worker thread: detects faces in one thumbnail and returns their bounding
// boxes + 128-d descriptors. Runs off the main thread because each inference
// saturates a CPU core for ~0.7s — the same reason the HEIC decoder is pooled
// in gallery-store.js.
//
// The whole ML stack is pure-JS/WASM on purpose: @tensorflow/tfjs-node needs a
// native build that doesn't compile in this environment, so we use the WASM
// backend and decode pixels with `sharp` (which we already ship) instead of
// face-api's tfjs-node-only image decoder.

const path = require('path');
const { parentPort } = require('worker_threads');

let ready = null; // Promise resolving once tfjs + models are loaded (once per worker)
let tf = null;
let faceapi = null;
let sharp = null;

// The model weights (~12MB) ship inside the face-api package, so we load them
// straight from there rather than vendoring a copy into the repo. The portable
// build bundles node_modules, so this resolves in production too.
const MODELS_DIR = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');

// Detector confidence floor. High enough to keep stray textures out of the
// face set, low enough not to miss real (smaller/side) faces in group shots.
const MIN_CONFIDENCE = 0.5;

async function init() {
  tf = require('@tensorflow/tfjs');
  const wasm = require('@tensorflow/tfjs-backend-wasm');
  faceapi = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
  sharp = require('sharp');

  // Point the WASM backend at the .wasm binaries inside the installed package.
  const wasmDist = path.join(path.dirname(require.resolve('@tensorflow/tfjs-backend-wasm/package.json')), 'dist/');
  wasm.setWasmPaths(wasmDist);
  await tf.setBackend('wasm');
  await tf.ready();

  await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODELS_DIR);
  await faceapi.nets.faceLandmark68Net.loadFromDisk(MODELS_DIR);
  await faceapi.nets.faceRecognitionNet.loadFromDisk(MODELS_DIR);
}

/**
 * Decode a thumbnail into an RGB tensor via sharp, run detection + landmark
 * alignment + descriptor extraction, and return plain face records.
 * Coordinates are in the thumbnail's own pixel space (which is what we crop
 * avatars from), so no mapping back to the original is needed.
 */
async function detect(thumbPath) {
  const { data, info } = await sharp(thumbPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const full = tf.tensor3d(new Uint8Array(data), [info.height, info.width, info.channels]);
  // face-api wants a 3-channel image; drop the alpha we forced on for a
  // predictable channel count.
  const rgb = info.channels === 4 ? full.slice([0, 0, 0], [-1, -1, 3]) : full;
  try {
    const results = await faceapi
      .detectAllFaces(rgb, new faceapi.SsdMobilenetv1Options({ minConfidence: MIN_CONFIDENCE }))
      .withFaceLandmarks()
      .withFaceDescriptors();

    return results.map((r) => {
      const b = r.detection.box;
      return {
        // Rounded ints — sub-pixel precision is meaningless for a crop box.
        box: [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)],
        score: Math.round(r.detection.score * 1000) / 1000,
        // Round descriptors to 4 dp: keeps clustering accuracy while roughly
        // halving faces.json vs full float64 JSON.
        desc: Array.from(r.descriptor, (v) => Math.round(v * 10000) / 10000),
        imgW: info.width,
        imgH: info.height,
      };
    });
  } finally {
    tf.dispose([full, rgb]);
  }
}

parentPort.on('message', async (msg) => {
  try {
    if (!ready) ready = init();
    await ready;
    const faces = await detect(msg.thumbPath);
    parentPort.postMessage({ id: msg.id, ok: true, faces });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, ok: false, error: String((err && err.message) || err) });
  }
});
