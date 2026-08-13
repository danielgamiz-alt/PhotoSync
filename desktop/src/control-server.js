'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const { mimeFor } = require('./gallery-store');

// The private dashboard. Bound to 127.0.0.1 ONLY — it can change the storage
// folder, API key, autostart, etc., so it must never be reachable from the LAN
// (only the photo-upload server on :8420 is exposed to phones).

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * deps = {
 *   host, port, publicDir,
 *   getStatus()        -> Promise<status>
 *   applySettings(p)   -> Promise<status>   // { serverName, apiKey, port }
 *   setStorage(path)   -> Promise<status>
 *   pickFolder()       -> Promise<string|null>
 *   setServerRunning(b)-> Promise<status>
 *   setAutostart(b)    -> Promise<status>
 *   setNotifications(b)-> Promise<status>
 *   openFolder()       -> void
 *   recentActivity(n)  -> array
 *   onQuit()           -> void
 * }
 */
function startControlServer(deps) {
  const server = http.createServer((req, res) => {
    route(req, res, deps).catch((err) => {
      sendJson(res, err.statusCode || 500, { error: err.message });
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, deps.host, () => {
      server.removeListener('error', reject);
      resolve(server);
    });
  });
}

async function route(req, res, deps) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // ---- API -----------------------------------------------------------------
  if (p === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, await deps.getStatus());
  }

  if (p === '/api/activity' && req.method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') || '100', 10);
    return sendJson(res, 200, { entries: deps.recentActivity(limit) });
  }

  // ---- gallery -------------------------------------------------------------
  if (p === '/api/media' && req.method === 'GET') {
    const storage = deps.getStorage();
    if (!storage) return sendJson(res, 200, { items: [], accounts: [], thumbnails: false });

    const all = storage.list(); // each item carries its `user`
    const counts = {};
    for (const m of all) counts[m.user] = (counts[m.user] || 0) + 1;
    const accounts = Object.entries(counts)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);

    // account=<name> → just that account; account=all → everyone (dupes kept);
    // omitted → everyone (the client then picks a default account).
    const account = url.searchParams.get('account') || '';
    let filtered = account && account !== 'all' ? all.filter((m) => m.user === account) : all;

    // person=<clusterId> → only photos containing that face. Applied on top of
    // the account filter so "Alex's photos of Grandma" works.
    const person = url.searchParams.get('person');
    if (person && deps.faceStore && deps.faceStore.available) {
      const hashes = deps.faceStore.hashesForPerson(person);
      filtered = filtered.filter((m) => hashes.has(m.hash));
    }

    // Attach each item's ThumbHash (when computed) so the client can paint an
    // instant placeholder with no extra request. `th` is omitted when absent so
    // the list stays lean until warmup fills them in.
    const hasTh = typeof deps.thumbnailer.thumbHashFor === 'function';
    const items = filtered.map((m) => {
      const th = hasTh ? deps.thumbnailer.thumbHashFor(m.hash) : null;
      return th ? { ...m, th } : m;
    });

    return sendJson(res, 200, { items, accounts, thumbnails: deps.thumbnailer.available, rev: storage.rev });
  }

  // A tiny liveness/version probe so the gallery can poll cheaply and only
  // re-fetch the (multi-MB) media list when the library actually changed.
  if (p === '/api/media/version' && req.method === 'GET') {
    const storage = deps.getStorage();
    return sendJson(res, 200, { rev: storage ? storage.rev : 0, count: storage ? storage.count() : 0 });
  }

  // The most common faces, for the search panel. Empty when face recognition
  // isn't available (deps missing) — the client hides the search UI in that
  // case. `total` lets the client show a "see all" affordance (Phase 2).
  if (p === '/api/people' && req.method === 'GET') {
    if (!deps.faceStore || !deps.faceStore.available) {
      return sendJson(res, 200, { available: false, people: [], total: 0 });
    }
    const limit = parseInt(url.searchParams.get('limit') || '12', 10) || 12;
    // q=<text> → named people matching the text (how a typed name finds a
    // person); omitted → the most common faces by photo count.
    const q = url.searchParams.get('q') || '';
    const { people, total } = deps.faceStore.people({ limit, q });
    return sendJson(res, 200, { available: true, people, total });
  }

  // Name (or, with an empty name, un-name) a person so they're searchable by
  // name and labelled in the gallery.
  if (p === '/api/people/name' && req.method === 'POST') {
    if (!deps.faceStore || !deps.faceStore.available) return sendJson(res, 404, { error: 'unavailable' });
    const body = await readJson(req);
    if (body.person === undefined || body.person === null) throw httpError(400, 'person required');
    const result = deps.faceStore.setName(body.person, typeof body.name === 'string' ? body.name : '');
    if (!result.ok) throw httpError(404, 'person not found');
    return sendJson(res, 200, result);
  }

  // Every face grouped under a person, so the UI can show what it decided and
  // let the user pull out the ones that aren't them.
  if (p === '/api/people/faces' && req.method === 'GET') {
    if (!deps.faceStore || !deps.faceStore.available) return sendJson(res, 404, { error: 'unavailable' });
    const person = url.searchParams.get('person');
    if (!person) throw httpError(400, 'person required');
    const limit = parseInt(url.searchParams.get('limit') || '60', 10) || 60;
    const faces = deps.faceStore.facesOfPerson(person);
    return sendJson(res, 200, { person: Number(person), total: faces.length, faces: faces.slice(0, limit) });
  }

  // Declare two people to be one. Grouping errs towards splitting someone rather
  // than mixing two people together, so this is how a split gets repaired.
  if (p === '/api/people/merge' && req.method === 'POST') {
    if (!deps.faceStore || !deps.faceStore.available) return sendJson(res, 404, { error: 'unavailable' });
    const body = await readJson(req);
    if (body.person == null || body.into == null) throw httpError(400, 'person and into required');
    const result = deps.faceStore.mergePeople(body.into, body.person);
    if (!result.ok) throw httpError(404, 'person not found');
    return sendJson(res, 200, result);
  }

  // "That isn't them" — drop one face from the person it was put in.
  if (p === '/api/people/remove-face' && req.method === 'POST') {
    if (!deps.faceStore || !deps.faceStore.available) return sendJson(res, 404, { error: 'unavailable' });
    const body = await readJson(req);
    if (!body.hash || body.faceIdx == null) throw httpError(400, 'hash and faceIdx required');
    const result = deps.faceStore.detachFace(body.hash, body.faceIdx);
    if (!result.ok) throw httpError(404, 'face not found');
    return sendJson(res, 200, result);
  }

  // A person's avatar crop (square WebP), generated on first request. With
  // hash+faceIdx instead of person, the crop of one specific face — that's what
  // the "is this them?" list shows.
  if (p === '/media/face' && req.method === 'GET') {
    if (!deps.faceStore || !deps.faceStore.available) return sendJson(res, 404, { error: 'unavailable' });
    const hash = url.searchParams.get('hash');
    const crop = hash
      ? await deps.faceStore.faceCrop(hash, parseInt(url.searchParams.get('faceIdx') || '0', 10) || 0)
      : await deps.faceStore.avatar(url.searchParams.get('person'));
    if (!crop) return sendJson(res, 404, { error: 'no avatar' });
    return serveFile(req, res, crop, mimeFor(crop));
  }

  if (p === '/media/thumb' && req.method === 'GET') {
    const entry = entryFor(deps, url.searchParams.get('hash'));
    if (!entry) return sendJson(res, 404, { error: 'not found' });
    const type = mimeFor(entry.path).startsWith('video') ? 'video' : 'image';
    // `w` picks the responsive variant (snapped to an allowlisted size); the
    // grid sends 256/512 for 1×/2× tiles. Omitted → the default baseline.
    const w = parseInt(url.searchParams.get('w') || '', 10) || undefined;
    const thumb = await deps.thumbnailer.thumb(entry.hash, entry.abs, type, w);
    if (thumb) return serveFile(req, res, thumb, mimeFor(thumb));
    // Fallback: original bytes. If a render SHOULD have worked (an image, with
    // sharp present) this is a transient failure — mark it no-store so the
    // browser doesn't cache the unrenderable original for a year and keep
    // showing a broken tile long after the thumbnail exists.
    const transient = type === 'image' && deps.thumbnailer.available;
    return serveFile(req, res, entry.abs, mimeFor(entry.path), transient ? 'no-store' : undefined);
  }

  if (p === '/media/blur' && req.method === 'GET') {
    const entry = entryFor(deps, url.searchParams.get('hash'));
    if (!entry) return sendJson(res, 404, { error: 'not found' });
    const type = mimeFor(entry.path).startsWith('video') ? 'video' : 'image';
    const blur = await deps.thumbnailer.blurFile(entry.hash, entry.abs, type);
    if (!blur) return sendJson(res, 404, { error: 'no blur' });
    return serveFile(req, res, blur, mimeFor(blur));
  }

  if (p === '/media/file' && req.method === 'GET') {
    const entry = entryFor(deps, url.searchParams.get('hash'));
    if (!entry) return sendJson(res, 404, { error: 'not found' });
    return serveFile(req, res, entry.abs, mimeFor(entry.path));
  }

  // Extra properties for the viewer's info panel that aren't in the media list:
  // pixel dimensions (read from the file header) and the on-disk folder. Kept
  // separate from /api/media so the big list stays small; fetched on demand.
  if (p === '/api/media/meta' && req.method === 'GET') {
    const entry = entryFor(deps, url.searchParams.get('hash'));
    if (!entry) return sendJson(res, 404, { error: 'not found' });
    const dims = await deps.thumbnailer.probe(entry.abs);
    return sendJson(res, 200, {
      width: dims ? dims.width : null,
      height: dims ? dims.height : null,
      folder: path.dirname(entry.abs),
    });
  }

  // Full-screen viewer source. Videos stream straight from disk. Images are
  // served as an inside-fit WebP sized to the viewport (`w` = longest screen
  // edge × DPR, snapped to an allowlisted size) — so a fit-to-window lightbox
  // no longer downloads a 40MP original, and formats the browser can't decode
  // (HEIC/TIFF/BMP…) still open because they're converted in the same step.
  // Falls back to the original bytes if resizing isn't possible (e.g. sharp
  // missing) so nothing ever fails to display.
  if (p === '/media/view' && req.method === 'GET') {
    const entry = entryFor(deps, url.searchParams.get('hash'));
    if (!entry) return sendJson(res, 404, { error: 'not found' });
    const mime = mimeFor(entry.path);
    if (mime.startsWith('video')) {
      return serveFile(req, res, entry.abs, mime);
    }
    const w = parseInt(url.searchParams.get('w') || '', 10) || undefined;
    const view = await deps.thumbnailer.view(entry.hash, entry.abs, 'image', w);
    if (view) return serveFile(req, res, view, mimeFor(view));
    // Same no-store rationale as /media/thumb: don't let a failed render pin the
    // (possibly unrenderable) original in the browser cache for a year.
    return serveFile(req, res, entry.abs, mime, deps.thumbnailer.available ? 'no-store' : undefined);
  }

  if (p === '/api/media/reveal' && req.method === 'POST') {
    const body = await readJson(req);
    if (typeof body.hash !== 'string' || body.hash === '') throw httpError(400, 'hash required');
    return sendJson(res, 200, deps.revealMedia(body.hash));
  }

  if (p === '/api/media/delete' && req.method === 'POST') {
    const body = await readJson(req);
    if (!Array.isArray(body.hashes) || body.hashes.length === 0) {
      throw httpError(400, 'hashes must be a non-empty array');
    }
    return sendJson(res, 200, await deps.deleteMedia(body.hashes));
  }

  // ---- recycle bin ---------------------------------------------------------
  if (p === '/api/trash' && req.method === 'GET') {
    return sendJson(res, 200, { items: deps.listTrash() });
  }

  if ((p === '/media/trash-thumb' || p === '/media/trash-file') && req.method === 'GET') {
    const t = deps.trashFile(url.searchParams.get('id'));
    if (!t) return sendJson(res, 404, { error: 'not found' });
    if (p === '/media/trash-thumb') {
      const thumb = await deps.thumbnailer.thumb(t.id, t.abs, t.type);
      if (thumb) return serveFile(req, res, thumb, 'image/jpeg');
    }
    return serveFile(req, res, t.abs, mimeFor(t.name));
  }

  if (p === '/api/trash/restore' && req.method === 'POST') {
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || body.ids.length === 0) throw httpError(400, 'ids required');
    return sendJson(res, 200, await deps.restoreMedia(body.ids));
  }

  if (p === '/api/trash/delete' && req.method === 'POST') {
    const body = await readJson(req);
    if (!Array.isArray(body.ids) || body.ids.length === 0) throw httpError(400, 'ids required');
    return sendJson(res, 200, await deps.deleteTrash(body.ids));
  }

  if (p === '/api/trash/empty' && req.method === 'POST') {
    return sendJson(res, 200, await deps.emptyTrash());
  }

  // ---- second-drive copy ---------------------------------------------------
  if (p === '/api/mirror/pick' && req.method === 'POST') {
    return sendJson(res, 200, await deps.pickMirror());
  }
  if (p === '/api/mirror/clear' && req.method === 'POST') {
    return sendJson(res, 200, await deps.clearMirror());
  }
  if (p === '/api/mirror/set' && req.method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await deps.setMirror(typeof body.path === 'string' ? body.path : ''));
  }
  if (p === '/api/mirror/sync' && req.method === 'POST') {
    return sendJson(res, 200, await deps.mirrorNow());
  }

  if (p === '/api/settings' && req.method === 'POST') {
    const body = await readJson(req);
    const patch = {};
    if (typeof body.serverName === 'string') patch.serverName = body.serverName.trim() || 'PhotoSync Server';
    if (typeof body.apiKey === 'string') patch.apiKey = body.apiKey;
    if (body.port !== undefined) {
      const port = parseInt(body.port, 10);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw httpError(400, 'port must be between 1 and 65535');
      }
      patch.port = port;
    }
    return sendJson(res, 200, await deps.applySettings(patch));
  }

  if (p === '/api/pick-folder' && req.method === 'POST') {
    const folder = await deps.pickFolder();
    if (!folder) return sendJson(res, 200, { cancelled: true });
    return sendJson(res, 200, await deps.setStorage(folder));
  }

  if (p === '/api/storage' && req.method === 'POST') {
    const body = await readJson(req);
    if (typeof body.path !== 'string' || body.path.trim() === '') {
      throw httpError(400, 'path is required');
    }
    return sendJson(res, 200, await deps.setStorage(body.path.trim()));
  }

  if (p === '/api/server' && req.method === 'POST') {
    const body = await readJson(req);
    if (body.action !== 'start' && body.action !== 'stop') {
      throw httpError(400, 'action must be "start" or "stop"');
    }
    return sendJson(res, 200, await deps.setServerRunning(body.action === 'start'));
  }

  if (p === '/api/autostart' && req.method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await deps.setAutostart(!!body.enabled));
  }

  if (p === '/api/notifications' && req.method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await deps.setNotifications(!!body.enabled));
  }

  if (p === '/api/face-model' && req.method === 'POST') {
    const body = await readJson(req);
    if (typeof body.pack !== 'string') throw httpError(400, 'pack required');
    return sendJson(res, 200, await deps.setFaceModel(body.pack));
  }

  if (p === '/api/face-pace' && req.method === 'POST') {
    const body = await readJson(req);
    return sendJson(res, 200, await deps.setFacePace(typeof body.pace === 'string' ? body.pace : 'gentle'));
  }

  // Temporarily run the in-progress face scan flat out, until it catches up.
  if (p === '/api/face-boost' && req.method === 'POST') {
    if (!deps.boostFaceScan) return sendJson(res, 404, { error: 'unavailable' });
    return sendJson(res, 200, await deps.boostFaceScan());
  }

  if (p === '/api/open-folder' && req.method === 'POST') {
    deps.openFolder();
    return sendJson(res, 200, { ok: true });
  }

  const fileDeleteMatch = /^\/api\/file\/([a-f0-9]{64})$/.exec(p);
  if (fileDeleteMatch && req.method === 'DELETE') {
    const hash = fileDeleteMatch[1];
    const removed = await deps.deleteMedia([hash]);
    if (!removed) throw httpError(404, 'file not found');
    return sendJson(res, 200, { removed: true });
  }

  if (p === '/api/reindex' && req.method === 'POST') {
    const storage = deps.getStorage();
    if (!storage) throw httpError(503, 'storage not initialised');
    const result = await storage.reindex();
    return sendJson(res, 200, result);
  }

  if (p === '/api/quit' && req.method === 'POST') {
    sendJson(res, 200, { ok: true });
    setTimeout(() => deps.onQuit(), 100);
    return;
  }

  // ---- static dashboard ----------------------------------------------------
  if (req.method === 'GET') {
    return serveStatic(res, deps.publicDir, p === '/' ? '/index.html' : p);
  }

  throw httpError(404, `no route for ${req.method} ${p}`);
}

// Resolve a media hash to its on-disk file via the shared storage.
function entryFor(deps, hash) {
  const storage = deps.getStorage();
  if (!storage || !hash) return null;
  const e = storage.get(hash);
  if (!e) return null;
  return { hash, path: e.path, abs: path.join(storage.root, e.path) };
}

// Streams a file, honouring HTTP Range requests so <video> can seek.
// `cacheControl` overrides the default immutable policy (e.g. 'no-store' for
// fallback responses that a later successful render should replace).
function serveFile(req, res, absPath, mime, cacheControl) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return sendJson(res, 404, { error: 'not found' });
  }
  const total = stat.size;
  const headers = {
    'content-type': mime,
    'accept-ranges': 'bytes',
    // Media URLs are addressed by content hash (or a stable trash id), so the
    // bytes never change — let the browser keep them for good and skip the
    // constant thumbnail re-downloads when scrolling back over the library.
    'cache-control': cacheControl || 'private, max-age=31536000, immutable',
  };

  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end = m && m[2] ? parseInt(m[2], 10) : total - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    headers['content-range'] = `bytes ${start}-${end}/${total}`;
    headers['content-length'] = end - start + 1;
    res.writeHead(206, headers);
    fs.createReadStream(absPath, { start, end }).pipe(res);
  } else {
    headers['content-length'] = total;
    res.writeHead(200, headers);
    fs.createReadStream(absPath).pipe(res);
  }
}

function serveStatic(res, publicDir, pathname) {
  // Prevent path traversal: resolve and ensure it stays under publicDir.
  const filePath = path.join(publicDir, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(publicDir)) {
    return sendJson(res, 403, { error: 'forbidden' });
  }
  fs.readFile(filePath, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    const type = STATIC_TYPES[path.extname(filePath)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    res.end(data);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) {
        reject(httpError(413, 'body too large'));
        req.destroy();
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw === '') return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(httpError(400, 'invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

module.exports = { startControlServer };
