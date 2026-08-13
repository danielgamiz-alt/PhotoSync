'use strict';

const $ = (id) => document.getElementById(id);

let lastStatus = null;
let connected = false;

async function api(path, method = 'GET', body) {
  const opts = { method };
  if (body !== undefined) {
    opts.headers = { 'content-type': 'application/json' };
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function fmtBytes(n) {
  if (!n && n !== 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function fmtAgo(ts) {
  if (!ts) return 'never';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.floor(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}

// Don't overwrite a field the user is currently editing.
function setInput(el, value) {
  if (document.activeElement !== el) el.value = value;
}

function setConnected(isConnected) {
  connected = isConnected;
  $('offlineBanner').classList.toggle('hidden', isConnected);
  // Disable controls when we can't reach the app. The Trash action buttons are
  // managed by gallery.js (enabled only when items are selected), so skip them.
  const managed = new Set(['quit', 'trashRestore', 'trashDeleteForever']);
  document.querySelectorAll('main button, main input').forEach((el) => {
    if (managed.has(el.id)) return;
    el.disabled = !isConnected;
  });
  if (!isConnected) {
    const pill = $('statusPill');
    pill.textContent = '⚠ App not running';
    pill.className = 'pill pill-gray';
    // Keep the reassurance line visible — an empty/hidden strip is itself
    // ambiguous. Tell the user plainly that we can't reach the app.
    const strip = $('statusStrip');
    strip.textContent = "⚠ Can't reach PhotoSync Server — it may not be running.";
    strip.className = 'status-strip warn';
  }
}

function render(s) {
  lastStatus = s;
  setConnected(true);

  // Pill: always a worded state paired with an icon, so it doesn't rely on
  // colour alone (fails for colour-blind users) and "grey" actually says why.
  const pill = $('statusPill');
  let pillCls, pillText;
  if (!s.running) {
    pillCls = 'pill-gray';
    pillText = '⏸ Server stopped';
  } else if (!s.driveConnected) {
    pillCls = 'pill-warn';
    pillText = '⚠ Drive disconnected';
  } else {
    pillCls = 'pill-green';
    pillText = '✓ Running';
  }
  pill.textContent = pillText;
  pill.className = 'pill ' + pillCls;

  $('phoneUrl').textContent = s.phoneUrl;
  setInput($('storageInput'), s.storagePath);
  $('storagePathDisplay').textContent = s.storagePath || '—';
  $('photoCount').textContent = s.fileCount.toLocaleString();
  $('serverState').textContent = s.running ? 'Running' : 'Stopped';
  $('toggleServer').textContent = s.running ? 'Stop server' : 'Start server';

  $('driveWarning').classList.toggle('hidden', s.driveConnected);

  if (s.disk) {
    const used = s.disk.totalBytes - s.disk.freeBytes;
    const pct = s.disk.totalBytes ? (used / s.disk.totalBytes) * 100 : 0;
    $('diskUsed').style.width = pct.toFixed(1) + '%';
    $('diskText').textContent = `${fmtBytes(s.disk.freeBytes)} free of ${fmtBytes(s.disk.totalBytes)}`;
  } else {
    $('diskUsed').style.width = '0%';
    $('diskText').textContent = s.driveConnected ? '—' : 'Drive not connected';
  }

  setInput($('serverName'), s.name);
  setInput($('port'), s.port);
  $('apiKey').placeholder = s.requiresApiKey ? '•••••• (set — type to change)' : 'leave blank for none';

  $('autostart').checked = s.autostart;
  $('notifications').checked = s.notificationsEnabled;
  $('notifications').disabled = !s.notificationsAvailable;
  $('notifyUnavailable').classList.toggle('hidden', s.notificationsAvailable);

  // Face-search settings appear only when the feature is available on this PC.
  $('faceCard').classList.toggle('hidden', !s.faceSearch);
  if (s.faceSearch && s.facePace) setInput($('facePace'), s.facePace);
  renderFaceModel(s.faceModel);
  renderFaceScan(s.faceScan);

  if (s.version) {
    $('appVersion').textContent = 'v' + s.version;
    $('aboutVersion').textContent = 'v' + s.version;
  }

  renderStatusStrip(s);
  renderMirror(s);
}

// Always-visible reassurance line under the header.
// Face-recognition model picker: reflects the selected pack, download progress
// for the on-demand high-accuracy pack, and whether a re-scan is under way.
function renderFaceModel(fm) {
  if (!fm) return;
  setInput($('faceModel'), fm.selected || 'buffalo_s');
  const hint = $('faceModelHint');
  const d = fm.download;
  if (d && d.state === 'downloading') {
    hint.textContent = `Downloading the high-accuracy model… ${d.percent || 0}%`;
  } else if (d && d.state === 'error') {
    hint.textContent = `Download failed: ${d.error}. Still using ${fm.active === 'buffalo_l' ? 'High accuracy' : 'Standard'}.`;
  } else if (fm.selected !== fm.active) {
    hint.textContent = 'Selected model is not installed yet — using Standard for now.';
  } else if (fm.active === 'buffalo_l') {
    hint.textContent = 'Using the high-accuracy model.';
  } else {
    hint.textContent = 'Switching models re-scans your photos in the background (each photo is processed once).';
  }
}

// Progress of the background face scan, with a way to hurry it along. Only shown
// while a scan is actually running — a re-scan of a big library takes a long time
// at the gentle default, and it helps to know it's working and how far it's got.
function renderFaceScan(scan) {
  const note = $('faceRescanNote');
  if (!scan || !scan.scanning || !scan.total) {
    note.classList.add('hidden');
    return;
  }
  note.classList.remove('hidden');
  const pct = Math.floor((scan.done / scan.total) * 100);
  $('faceRescanCount').textContent = `Scanning faces: ${scan.done.toLocaleString()} of ${scan.total.toLocaleString()} photos (${pct}%).`;
  $('faceRescanFast').classList.toggle('hidden', scan.boosted);
  $('faceRescanHint').textContent = scan.boosted ? 'Running at full speed until it catches up.' : '';
}

function renderStatusStrip(s) {
  const strip = $('statusStrip');
  let warn = false;
  let text;
  if (!s.driveConnected) {
    strip.textContent = "⚠ Backup drive disconnected — photos can't be saved until it's plugged back in.";
    strip.className = 'status-strip warn';
    return;
  }
  if (s.fileCount === 0) {
    text = "No photos backed up yet — once your phone uploads, they'll appear here.";
  } else {
    const stale = s.lastUploadAt && Date.now() - s.lastUploadAt > 3 * 86400000;
    const sizeStr = s.storedBytes ? ` (${fmtBytes(s.storedBytes)})` : '';
    if (stale) {
      warn = true;
      text = `⚠ ${s.fileCount.toLocaleString()} photos backed up${sizeStr} — but nothing new in ${fmtAgo(s.lastUploadAt)}.`;
    } else {
      text = `✓ ${s.fileCount.toLocaleString()} photos backed up${sizeStr} · last received ${fmtAgo(s.lastUploadAt)}`;
    }
  }
  if (s.mirror && s.mirror.enabled && !s.mirror.connected) {
    warn = true;
    text += ' · ⚠ second-copy drive disconnected';
  }
  strip.textContent = text;
  strip.className = 'status-strip' + (warn ? ' warn' : '');
}

function renderMirror(s) {
  const m = s.mirror || { enabled: false };
  setInput($('mirrorInput'), m.enabled ? m.path : '');
  $('mirrorSync').disabled = !m.enabled;
  // "Copy now" / "Turn off" only make sense once a second copy is set.
  $('mirrorOff').classList.toggle('hidden', !m.enabled);
  if (m.enabled) {
    let t = m.connected ? 'On — every photo is copied here too' : '⚠ Drive not connected';
    if (m.lastAt) t += ` · last copied ${fmtAgo(m.lastAt)}`;
    $('mirrorStatusText').textContent = t;
  } else {
    $('mirrorStatusText').textContent = 'Off';
  }
}

function renderActivity(entries) {
  const ul = $('activity');
  if (!entries.length) {
    ul.innerHTML = '<li class="muted small">No activity yet.</li>';
    return;
  }
  ul.innerHTML = entries
    .map((e) => `<li class="lvl-${e.level}"><span class="t">${fmtTime(e.time)}</span><span class="m"></span></li>`)
    .join('');
  ul.querySelectorAll('li').forEach((li, i) => {
    li.querySelector('.m').textContent = entries[i].message; // avoid HTML injection
  });
}

async function refresh() {
  try {
    render(await api('/api/status'));
  } catch {
    setConnected(false);
  }
}

async function refreshActivity() {
  try {
    const { entries } = await api('/api/activity?limit=60');
    renderActivity(entries);
  } catch {
    /* handled by refresh() */
  }
}

function flash(msg) {
  const hint = $('saveHint');
  hint.textContent = msg;
  setTimeout(() => { hint.textContent = ''; }, 2500);
}

// Wrap a click handler so failures are shown, not swallowed.
function action(fn) {
  return async (ev) => {
    try {
      await fn(ev);
    } catch (e) {
      flash(e.message || 'Something went wrong');
    }
  };
}

// ---- actions ---------------------------------------------------------------
$('reindexBtn').onclick = async () => {
  $('reindexBtn').disabled = true;
  $('reindexBtn').textContent = 'Scanning…';
  try {
    const res = await api('/api/reindex', 'POST');
    // Mention skipped files so a scan that finds nothing usable is never silent
    // about why (e.g. a folder of PDFs or other non-photo files).
    const skipNote = res.skipped > 0 ? ` (${res.skipped} unsupported skipped)` : '';
    if (res.added > 0) {
      const n = res.added;
      showScanNotice(`${n} new ${n === 1 ? 'item' : 'items'} found and synced${skipNote}`);
      render(await api('/api/status'));
      if (window.reloadGallery) window.reloadGallery();
    } else {
      showScanNotice('No new files found' + skipNote, true);
    }
  } catch (e) {
    showScanNotice(e.message || 'Scan failed', true);
  }
  $('reindexBtn').disabled = false;
  $('reindexBtn').textContent = 'Scan for new files';
};

function showScanNotice(msg, muted = false) {
  const el = $('scanNotice');
  el.textContent = msg;
  el.className = 'scan-notice' + (muted ? ' scan-notice-muted' : '');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.classList.add('hidden'); }, 6000);
}

$('toggleServer').onclick = action(async () => {
  const running = lastStatus && lastStatus.running;
  render(await api('/api/server', 'POST', { action: running ? 'stop' : 'start' }));
  refreshActivity();
});

// Primary path: native folder picker. The manual text field below is optional.
$('chooseFolder').onclick = async () => {
  $('storageHint').textContent = 'Opening folder picker…';
  try {
    const res = await api('/api/pick-folder', 'POST');
    if (res.cancelled) { $('storageHint').textContent = ''; return; }
    render(res);
    $('storageHint').textContent = 'Saved ✓';
  } catch (e) {
    $('storageHint').textContent = e.message || 'Could not set folder';
  }
  setTimeout(() => { $('storageHint').textContent = ''; }, 4000);
  refreshActivity();
};

$('saveStorage').onclick = async () => {
  const path = $('storageInput').value.trim();
  if (!path) { $('storageHint').textContent = 'Enter a folder path'; return; }
  $('storageHint').textContent = 'Saving…';
  try {
    render(await api('/api/storage', 'POST', { path }));
    $('storageHint').textContent = 'Saved ✓';
  } catch (e) {
    $('storageHint').textContent = e.message || 'Could not save';
  }
  setTimeout(() => { $('storageHint').textContent = ''; }, 4000);
  refreshActivity();
};

$('saveSettings').onclick = action(async () => {
  const patch = { serverName: $('serverName').value, port: $('port').value };
  const apiKey = $('apiKey').value;
  if (apiKey !== '') patch.apiKey = apiKey;
  render(await api('/api/settings', 'POST', patch));
  $('apiKey').value = '';
  flash('Saved');
});

$('autostart').onchange = action(async (e) => {
  render(await api('/api/autostart', 'POST', { enabled: e.target.checked }));
});

$('notifications').onchange = action(async (e) => {
  render(await api('/api/notifications', 'POST', { enabled: e.target.checked }));
});

$('facePace').onchange = action(async (e) => {
  render(await api('/api/face-pace', 'POST', { pace: e.target.value }));
});

$('faceModel').onchange = action(async (e) => {
  render(await api('/api/face-model', 'POST', { pack: e.target.value }));
});

$('faceRescanFast').onclick = action(async () => {
  render(await api('/api/face-boost', 'POST', {}));
});

$('copyUrl').onclick = () => {
  if (lastStatus) navigator.clipboard?.writeText(lastStatus.phoneUrl).then(() => flash('Copied'));
};

// ---- second copy (mirror) --------------------------------------------------
// Primary path: native folder picker (sets the folder + catches up in the
// background). The manual text field below is optional.
$('chooseMirror').onclick = async () => {
  $('mirrorHint').textContent = 'Opening folder picker…';
  try {
    const res = await api('/api/mirror/pick', 'POST');
    render(res);
    $('mirrorHint').textContent = res.cancelled ? '' : 'Saved ✓ — copying in the background';
  } catch (e) {
    $('mirrorHint').textContent = e.message || 'Could not set folder';
  }
  setTimeout(() => { $('mirrorHint').textContent = ''; }, 4000);
  refreshActivity();
};
$('mirrorOff').onclick = async () => {
  $('mirrorHint').textContent = 'Turning off…';
  try {
    render(await api('/api/mirror/clear', 'POST'));
    $('mirrorHint').textContent = 'Turned off';
  } catch (e) {
    $('mirrorHint').textContent = e.message || 'Could not turn off';
  }
  setTimeout(() => { $('mirrorHint').textContent = ''; }, 4000);
  refreshActivity();
};

$('saveMirror').onclick = async () => {
  const path = $('mirrorInput').value.trim(); // blank = turn off
  $('mirrorHint').textContent = 'Saving…';
  try {
    render(await api('/api/mirror/set', 'POST', { path }));
    $('mirrorHint').textContent = path ? 'Saved ✓' : 'Turned off';
  } catch (e) {
    $('mirrorHint').textContent = e.message || 'Could not save';
  }
  setTimeout(() => { $('mirrorHint').textContent = ''; }, 4000);
};
$('mirrorSync').onclick = async () => {
  $('mirrorHint').textContent = 'Copying…';
  try {
    const s = await api('/api/mirror/sync', 'POST');
    render(s);
    $('mirrorHint').textContent = `Copied ${s.copied || 0} new file${(s.copied || 0) === 1 ? '' : 's'}`;
  } catch (e) {
    $('mirrorHint').textContent = e.message || 'Could not copy';
  }
  setTimeout(() => { $('mirrorHint').textContent = ''; }, 4000);
};

$('quit').onclick = action(async () => {
  if (!confirm('Quit PhotoSync Server? Backups will stop until you start it again.')) return;
  await api('/api/quit', 'POST').catch(() => {});
  document.body.innerHTML = '<main><section class="card"><h2>PhotoSync Server has quit</h2>' +
    '<p class="muted">You can close this tab. Start the app again to resume backups.</p></section></main>';
});

// ---- FAQ collapse ----------------------------------------------------------
document.querySelectorAll('.faq-item').forEach((item) => {
  const q = item.querySelector('.faq-q');
  const a = item.querySelector('.faq-a');
  if (!q || !a) return;
  a.style.display = 'none';
  const base = q.textContent;
  q.textContent = '▸  ' + base;
  q.style.cursor = 'pointer';
  q.onclick = () => {
    const open = a.style.display !== 'none';
    a.style.display = open ? 'none' : '';
    q.textContent = (open ? '▸  ' : '▾  ') + base;
  };
});

// ---- polling ---------------------------------------------------------------
refresh();
refreshActivity();
setInterval(refresh, 2000);
setInterval(refreshActivity, 3000);
