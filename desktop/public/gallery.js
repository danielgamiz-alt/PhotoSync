'use strict';

(function () {
  const $ = (id) => document.getElementById(id);
  const PLAY_SVG =
    '<svg viewBox="0 0 24 24" fill="white"><circle cx="12" cy="12" r="11" fill="rgba(0,0,0,.45)"/><path d="M9 7.5v9l8-4.5z"/></svg>';

  let media = []; // newest first; index === flat order
  const ACCOUNT_KEY = 'photoserver.galleryAccount.v2';
  let accounts = []; // [{name, count}] across the whole library
  let currentAccount = localStorage.getItem(ACCOUNT_KEY); // null until chosen; 'all' = everyone
  let currentPerson = null; // { id, count } when filtering the grid by a face, else null
  let renderedSig = '';
  let thumbsAvailable = false;
  const selected = new Set();
  let lastClickedIndex = null;
  let lightboxIndex = -1;
  let activeTab = 'photos';
  let lastRev = -1; // library revision last rendered; poll re-fetches only on change
  let groups = []; // date sections: { key, label, items:[global media index...] }
  let cols = 1; // tiles per row at the current width (recomputed on render/resize)
  let tileH = 0; // square tile height in px, used to reserve section heights

  // 'default' is the no-account folder (e.g. older uploads) — show it as "Me".
  const accountLabel = (name) => (name === 'default' ? 'Me' : name);

  // ---- tabs ----------------------------------------------------------------
  function showTab(tab) {
    activeTab = tab;
    $('tabPhotos').classList.toggle('active', tab === 'photos');
    $('tabTrash').classList.toggle('active', tab === 'trash');
    $('tabSettings').classList.toggle('active', tab === 'settings');
    $('tabAbout').classList.toggle('active', tab === 'about');
    $('galleryView').classList.toggle('hidden', tab !== 'photos');
    $('trashView').classList.toggle('hidden', tab !== 'trash');
    $('settingsView').classList.toggle('hidden', tab !== 'settings');
    $('aboutView').classList.toggle('hidden', tab !== 'about');
    // The photo selection bar belongs to the Photos tab only.
    if (tab !== 'photos') $('selectionBar').classList.add('hidden');
    else if (selected.size > 0) $('selectionBar').classList.remove('hidden');
    if (tab === 'trash') loadTrash();
    if (typeof refreshScrubber === 'function') refreshScrubber();
  }
  $('tabPhotos').onclick = () => showTab('photos');
  $('tabTrash').onclick = () => showTab('trash');
  $('tabSettings').onclick = () => showTab('settings');
  $('tabAbout').onclick = () => showTab('about');

  // ---- date helpers --------------------------------------------------------
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  }
  function dayLabel(ts) {
    const d = new Date(ts);
    const now = new Date();
    const diff = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff > 1 && diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
    const sameYear = d.getFullYear() === now.getFullYear();
    return d.toLocaleDateString(
      undefined,
      sameYear
        ? { weekday: 'short', day: 'numeric', month: 'short' }
        : { day: 'numeric', month: 'short', year: 'numeric' }
    );
  }
  // Section grouping respects how confident we are about a photo's date:
  //   exact → its own day        ("Yesterday", "4 Mar")
  //   year  → one section per year, dateless ("2025 · Undated") — for photos
  //           the owner filed under a bare YYYY/ folder with no real metadata
  //   none  → a single "Undated" section at the bottom
  function groupKey(m) {
    const p = m.datePrecision || 'exact';
    if (p === 'exact' && m.takenAt) return 'd-' + dayKey(m.takenAt);
    if (p === 'year' && m.takenAt) return 'y-' + new Date(m.takenAt).getFullYear();
    return 'undated';
  }
  function groupLabel(m) {
    const p = m.datePrecision || 'exact';
    if (p === 'exact' && m.takenAt) return dayLabel(m.takenAt);
    if (p === 'year' && m.takenAt) return new Date(m.takenAt).getFullYear() + ' · Undated';
    return 'Undated';
  }
  const escapeHtml = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---- fetch + render ------------------------------------------------------
  let mediaLoading = false;
  async function loadMedia() {
    if (mediaLoading) return;
    mediaLoading = true;
    $('galleryError').classList.add('hidden');
    // Show spinner only on the very first load (gallery is empty).
    const firstLoad = $('gallery').children.length === 0 && media.length === 0;
    if (firstLoad) $('galleryLoading').classList.remove('hidden');

    let data;
    const params = new URLSearchParams();
    if (currentAccount != null) params.set('account', currentAccount);
    if (currentPerson != null) params.set('person', currentPerson.id);
    const q = params.toString() ? '?' + params.toString() : '';
    try {
      data = await fetch('/api/media' + q).then((r) => r.json());
    } catch {
      $('galleryLoading').classList.add('hidden');
      if (firstLoad) $('galleryError').classList.remove('hidden');
      mediaLoading = false;
      return; // disconnected — app.js shows the banner
    }
    $('galleryLoading').classList.add('hidden');
    mediaLoading = false;
    accounts = data.accounts || [];

    // First visit (no saved choice): default to YOUR account — the owner of the
    // most recent upload (this fetch is unfiltered, so items[0] is the newest).
    // Then re-fetch filtered to that account. Falls back to "everyone".
    if (currentAccount == null) {
      const newestUser = data.items && data.items[0] && data.items[0].user;
      currentAccount = newestUser || (accounts[0] && accounts[0].name) || 'all';
      localStorage.setItem(ACCOUNT_KEY, currentAccount);
      if (currentAccount !== 'all') return loadMedia();
    }
    // A saved account that no longer exists → fall back to everyone.
    if (currentAccount !== 'all' && accounts.length && !accounts.some((a) => a.name === currentAccount)) {
      currentAccount = 'all';
      localStorage.setItem(ACCOUNT_KEY, currentAccount);
      return loadMedia();
    }

    thumbsAvailable = data.thumbnails;
    media = data.items || [];
    for (const h of [...selected]) {
      if (!media.some((m) => m.hash === h)) selected.delete(h);
    }
    if (typeof data.rev === 'number') lastRev = data.rev;
    // Now that we've reached the app, reveal the bar so "Scan for new files"
    // is always available (the account dropdown inside it is shown separately).
    $('galleryBar').classList.remove('hidden');
    renderAccountSelector();
    renderGallery();
    updateSelBar();
    refreshPeople(); // keep the face-search bar's visibility current (throttled)
  }

  function renderAccountSelector() {
    const sel = $('accountSelect');
    // The account dropdown is only worth showing once there's more than one
    // account to choose between. The bar itself (and its "Scan for new files"
    // button) stays visible regardless — see loadMedia — so you can always
    // import folders even when the library still has a single account.
    const multi = accounts.length > 1;
    $('acctPicker').classList.toggle('hidden', !multi);
    if (!multi) return;

    const total = accounts.reduce((n, a) => n + a.count, 0);
    const opts = accounts
      .map((a) => `<option value="${escapeHtml(a.name)}">${escapeHtml(accountLabel(a.name))} (${a.count})</option>`)
      .join('');
    sel.innerHTML = opts + `<option value="all">Everyone (${total})</option>`;
    sel.value = currentAccount;
  }

  $('accountSelect').onchange = (e) => {
    currentAccount = e.target.value;
    localStorage.setItem(ACCOUNT_KEY, currentAccount);
    selected.clear();
    renderedSig = ''; // force re-render for the new account
    loadMedia();
  };

  // ---- face search ---------------------------------------------------------
  // The search bar filters the most common faces the server found. Typing a
  // name narrows to people you've named; picking a face filters the grid to
  // that person — and lets you give them a name. The whole feature stays hidden
  // unless the server reports faces are available.
  const DEFAULT_FACE_LIMIT = 12;
  let peopleTotal = 0; // people matching the current view (all, or a name query)
  let lastPeopleFetch = 0;
  let panelExpanded = false; // "See all" toggled
  let lastRendered = []; // people currently shown in the row (for Enter / lookup)
  let panelReq = 0; // monotonic token so out-of-order fetches can't render stale rows

  async function fetchPeople(limit, q) {
    try {
      const qs = `limit=${limit}` + (q ? `&q=${encodeURIComponent(q)}` : '');
      return await fetch(`/api/people?${qs}`).then((r) => r.json());
    } catch {
      return { available: false, people: [], total: 0 };
    }
  }

  const searchQuery = () => $('searchInput').value.trim();

  // Keep the search bar's visibility in sync with what the server has found so
  // far (the background scan discovers people over time). Throttled — this is
  // called from the media poll loop.
  async function refreshPeople(force) {
    const now = Date.now();
    if (!force && now - lastPeopleFetch < 10000) return;
    lastPeopleFetch = now;
    const data = await fetchPeople(DEFAULT_FACE_LIMIT);
    const show = data.available && data.people.length > 0;
    $('searchWrap').classList.toggle('hidden', !show);
    if (!show) closeFacePanel();
    else if (!$('facePanel').classList.contains('hidden')) loadPanel(); // token-guarded
  }

  const nameLabel = (p) =>
    p.name ? escapeHtml(p.name) : `${p.count} photo${p.count === 1 ? '' : 's'}`;

  function renderFaceRow(list) {
    lastRendered = list;
    const row = $('faceRow');
    row.innerHTML = list
      .map(
        (p) => `<button class="face-chip" data-person="${p.id}" title="${escapeHtml(p.name || '')}">
          <img src="/media/face?person=${p.id}" alt="" loading="lazy" />
          <span class="face-chip-label${p.name ? ' named' : ''}">${nameLabel(p)}</span>
        </button>`
      )
      .join('');
    const querying = !!searchQuery();
    $('faceNoMatch').classList.toggle('hidden', !(querying && list.length === 0));
    // "See all" only makes sense in the unfiltered view with more to show.
    $('faceSeeAll').classList.toggle('hidden', querying || panelExpanded || peopleTotal <= list.length);
    $('facePanelHead').textContent = querying ? 'Matching people' : 'People';
  }

  // Load the panel for the current search box contents (empty → common faces).
  // Token-guarded: if a newer load started while this fetch was in flight, drop
  // this (now-stale) result so fast typing can't leave the wrong row showing.
  async function loadPanel(limit) {
    const my = ++panelReq;
    const q = searchQuery();
    const data = await fetchPeople(limit || DEFAULT_FACE_LIMIT, q);
    if (my !== panelReq) return;
    peopleTotal = data.total || 0;
    renderFaceRow(data.people);
  }

  function openFacePanel() {
    $('facePanel').classList.remove('hidden');
    panelExpanded = false;
    $('facePanel').classList.remove('expanded');
    loadPanel();
  }

  function closeFacePanel() {
    $('facePanel').classList.add('hidden');
  }

  function selectPerson(p) {
    currentPerson = p;
    closeFacePanel();
    closePersonEdit(); // the previous person's faces don't belong to this one
    selected.clear();
    // Searching for a person means "find this human", not "find this human in
    // one account" — and the account picker defaults to a single account, so a
    // face that appears in both showed only part of its photos. Switch to
    // everyone, visibly, so the picker still says what is being shown.
    if (currentAccount !== 'all') {
      currentAccount = 'all';
      localStorage.setItem(ACCOUNT_KEY, currentAccount);
    }
    // Show the active-filter chip with this person's avatar + name field.
    $('faceFilter').classList.remove('hidden');
    $('faceFilterAvatar').src = `/media/face?person=${p.id}`;
    $('personNameInput').value = p.name || '';
    $('personNameHint').textContent = '';
    $('searchBar').classList.add('active');
    $('searchInput').value = '';
    renderedSig = ''; // force a re-render for the filtered set
    loadMedia();
  }

  function clearPerson() {
    if (!currentPerson) return;
    currentPerson = null;
    $('faceFilter').classList.add('hidden');
    closePersonEdit();
    $('searchBar').classList.remove('active');
    selected.clear();
    renderedSig = '';
    loadMedia();
  }

  // ---- fixing a group ------------------------------------------------------
  // Two corrections, mirroring the two mistakes grouping can make: a face that
  // isn't this person (remove it) and one person split across two groups (join
  // them). Both are remembered against the faces themselves, so they survive the
  // background re-grouping that runs as the library grows.

  function closePersonEdit() {
    $('personEdit').classList.add('hidden');
    $('personEditHint').textContent = '';
  }

  async function loadPersonEdit() {
    if (!currentPerson) return;
    const hint = $('personEditHint');
    hint.textContent = 'Loading…';
    try {
      const [mine, others] = await Promise.all([
        fetch(`/api/people/faces?person=${currentPerson.id}&limit=60`).then((r) => r.json()),
        fetch('/api/people?limit=60').then((r) => r.json()),
      ]);
      $('personFaces').innerHTML = (mine.faces || []).map((f) => `
        <button class="face-strip-item" data-hash="${escapeHtml(f.hash)}" data-face="${f.faceIdx}" title="Remove this face from the group">
          <img src="/media/face?hash=${encodeURIComponent(f.hash)}&faceIdx=${f.faceIdx}" alt="" loading="lazy" />
          <span class="face-strip-x" aria-hidden="true">✕</span>
        </button>`).join('');
      const candidates = (others.people || []).filter((p) => p.id !== currentPerson.id);
      $('personMergeRow').innerHTML = candidates.map((p) => `
        <button class="face-strip-item" data-merge="${p.id}" title="${escapeHtml(p.name || 'Unnamed')} — ${p.count} photos">
          <img src="/media/face?person=${p.id}" alt="" loading="lazy" />
          <span class="face-strip-label">${escapeHtml(p.name || `${p.count}`)}</span>
        </button>`).join('');
      $('personMergeEmpty').classList.toggle('hidden', candidates.length > 0);
      hint.textContent = `${mine.total} face${mine.total === 1 ? '' : 's'} in this group`;
    } catch {
      hint.textContent = "Couldn't load this group";
    }
  }

  $('personFixBtn').onclick = () => {
    const panel = $('personEdit');
    if (panel.classList.contains('hidden')) { panel.classList.remove('hidden'); loadPersonEdit(); }
    else closePersonEdit();
  };

  $('personFaces').onclick = async (e) => {
    const item = e.target.closest('.face-strip-item');
    if (!item || !currentPerson) return;
    item.disabled = true;
    try {
      await fetch('/api/people/remove-face', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hash: item.getAttribute('data-hash'), faceIdx: Number(item.getAttribute('data-face')) }),
      });
      lastPeopleFetch = 0;
      renderedSig = '';
      await Promise.all([loadPersonEdit(), loadMedia()]);
    } catch {
      item.disabled = false;
      $('personEditHint').textContent = "Couldn't remove that face";
    }
  };

  // Merging can't be undone, so the chip asks for a second click first.
  let pendingMerge = null;
  $('personMergeRow').onclick = async (e) => {
    const item = e.target.closest('.face-strip-item');
    if (!item || !currentPerson) return;
    const id = Number(item.getAttribute('data-merge'));
    if (pendingMerge !== id) {
      pendingMerge = id;
      $('personMergeRow').querySelectorAll('.face-strip-item').forEach((el) => el.classList.remove('confirming'));
      item.classList.add('confirming');
      $('personEditHint').textContent = 'Click again to join these two groups.';
      return;
    }
    pendingMerge = null;
    try {
      const r = await fetch('/api/people/merge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ person: id, into: currentPerson.id }),
      }).then((res) => res.json());
      if (r.person) currentPerson = { ...currentPerson, id: r.person };
      lastPeopleFetch = 0;
      renderedSig = '';
      $('faceFilterAvatar').src = `/media/face?person=${currentPerson.id}&t=${Date.now()}`;
      await Promise.all([loadPersonEdit(), loadMedia()]);
      $('personEditHint').textContent = 'Groups joined ✓';
    } catch {
      $('personEditHint').textContent = "Couldn't join those groups";
    }
  };

  async function savePersonName() {
    if (!currentPerson) return;
    const name = $('personNameInput').value.trim();
    $('personNameHint').textContent = 'Saving…';
    try {
      const r = await fetch('/api/people/name', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ person: currentPerson.id, name }),
      }).then((res) => res.json());
      currentPerson.name = r.name || null;
      $('personNameHint').textContent = r.name ? 'Saved ✓' : 'Name cleared';
      lastPeopleFetch = 0; // let the next poll refresh labels
    } catch {
      $('personNameHint').textContent = "Couldn't save";
    }
  }

  // Open + live-filter as the user types; debounced so we don't spam the server.
  let searchDebounce = null;
  $('searchInput').addEventListener('focus', () => {
    if ($('facePanel').classList.contains('hidden')) openFacePanel();
  });
  $('searchInput').addEventListener('input', () => {
    if ($('facePanel').classList.contains('hidden')) $('facePanel').classList.remove('hidden');
    panelExpanded = false;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => loadPanel(searchQuery() ? 100 : DEFAULT_FACE_LIMIT), 180);
  });
  $('searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && lastRendered.length) {
      e.preventDefault();
      selectPerson(lastRendered[0]); // top match
    } else if (e.key === 'Escape') {
      closeFacePanel();
      $('searchInput').blur();
    }
  });

  $('faceFilterClear').onclick = clearPerson;
  $('personNameSave').onclick = savePersonName;
  $('personNameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); savePersonName(); }
  });

  $('faceRow').onclick = (e) => {
    const chip = e.target.closest('.face-chip');
    if (!chip) return;
    const id = Number(chip.getAttribute('data-person'));
    const p = lastRendered.find((x) => x.id === id) || { id, count: 0, name: null };
    selectPerson(p);
  };

  $('faceSeeAll').onclick = async () => {
    panelExpanded = true;
    $('facePanel').classList.add('expanded');
    await loadPanel(200);
  };

  // Close the panel when clicking outside the search area.
  document.addEventListener('click', (e) => {
    if (!$('searchWrap').contains(e.target)) closeFacePanel();
  });

  function renderGallery() {
    const sig = media.map((m) => m.hash).join('|');
    if (sig === renderedSig) return; // nothing changed — avoid flicker/scroll reset
    renderedSig = sig;

    $('galleryEmpty').classList.toggle('hidden', media.length > 0);
    const root = $('gallery');
    if (media.length === 0) {
      root.innerHTML = '';
      groups = [];
      refreshScrubber(); // nothing to scrub → hides the rail
      return;
    }

    groups = [];
    let cur = null;
    media.forEach((m, i) => {
      const k = groupKey(m);
      if (!cur || cur.key !== k) {
        cur = { key: k, label: groupLabel(m), items: [] };
        groups.push(cur);
      }
      cur.items.push(i);
    });

    // Render only the section shells (header + an empty, height-reserved grid).
    // Each section's tiles are mounted on demand as it nears the viewport — with
    // tens of thousands of photos, keeping every tile in the DOM made scrolling
    // and jump-to-middle slow. Reserving the exact grid height up front keeps
    // the scrollbar and scroll position stable whether or not tiles are mounted.
    // See computeLayout / reserveHeights / observeSections.
    root.innerHTML = groups
      .map(
        (g, gi) => `<div class="day" data-gi="${gi}" data-daykey="${g.key}">
          <div class="day-header">
            <div class="day-check" role="button" title="Select all" aria-label="Select all photos from ${escapeHtml(g.label)}">✓</div>
            <span class="day-title">${escapeHtml(g.label)}</span>
            <span class="day-count">${g.items.length}</span>
          </div>
          <div class="day-grid" data-gi="${gi}"></div>
        </div>`
      )
      .join('');

    computeLayout();
    reserveHeights();
    observeSections();
    applySelectionClasses();
    refreshScrubber();
  }

  function renderTile(i) {
    const m = media[i];
    // Media carries `data-src`/`data-srcset` (and `data-blur`) only — nothing is
    // fetched until the tile nears the viewport (see the tileObserver). Combined
    // with section mounting, only the few tiles around the scroll position exist
    // and load at any time. On intersect the tiny blur loads first as an instant
    // placeholder, then the full responsive thumbnail sharpens in over it.
    if (m.type === 'video') {
      return `<div class="tile video-tile" data-index="${i}" data-hash="${m.hash}">
        <video muted data-src="/media/file?hash=${m.hash}#t=0.1"></video>
        <div class="play-badge">${PLAY_SVG}</div>
        <div class="tile-check">✓</div>
      </div>`;
    }
    // Instant placeholder. Prefer the ThumbHash (`m.th`) — a ~25-byte string,
    // already in the media list, that decodes to a recognisable blur ON THE
    // CLIENT with no request at all. Only fall back to the /media/blur endpoint
    // (an extra fetch per tile) for items whose ThumbHash hasn't been computed
    // yet. `th` is HTML-safe base64 (A–Z a–z 0–9 + / =).
    const thAttr = m.th ? ` data-th="${m.th}"` : '';
    const blurAttr = (!m.th && thumbsAvailable) ? ` data-blur="/media/blur?hash=${m.hash}"` : '';
    // Responsive grid thumbnail: the browser picks 256w (1×) or 512w (2×/retina)
    // from the tile's CSS width (`sizes`). Both srcset and src stay in data-*
    // attributes until the tile nears the viewport (see the lazy loader), so
    // idle tiles fetch nothing. `sizes` is a plain attribute and is kept in sync
    // with the measured tile width on resize (see the resize handler).
    // `v=2` busts caches poisoned during the era when HEIC thumbnails always
    // failed: the server then served the original HEIC bytes (unrenderable in a
    // browser) under this same URL with an immutable year-long cache header, so
    // without a new URL those tiles would stay broken even after thumbnails
    // started generating. The server ignores unknown params.
    const base = `/media/thumb?hash=${m.hash}&amp;v=2`;
    const srcset = `${base}&amp;w=256 256w, ${base}&amp;w=512 512w`;
    return `<div class="tile" data-index="${i}" data-hash="${m.hash}">
      <img${thAttr}${blurAttr} data-src="${base}&amp;w=256" data-srcset="${srcset}" sizes="${tileH || 256}px" alt="">
      <div class="tile-check">✓</div>
    </div>`;
  }

  // ---- lazy thumbnail loading ----------------------------------------------
  // Load each tile's image/video only as it approaches the viewport, and drop
  // the source again once it's scrolled well out of view, so memory and network
  // stay bounded no matter how large the library is. The generous rootMargin
  // preloads a screenful or two ahead so scrolling feels instant.
  //
  // A small concurrency queue (MAX_THUMB_INFLIGHT) prevents fast scrolling from
  // flooding the server — it serialises requests so Node's thumbnailer can keep
  // up and the tiles closest to the viewport load first.
  const MAX_THUMB_INFLIGHT = 6;
  let thumbInflight = 0;
  const thumbQueue = []; // images waiting for a slot (each carries _thumbSrc)
  function drainThumbQueue() {
    while (thumbInflight < MAX_THUMB_INFLIGHT && thumbQueue.length > 0) {
      const img = thumbQueue.shift();
      img._thumbQueued = false;
      if (img._releaseThumb) continue; // already loading (stale duplicate entry)
      // Skip if the tile was scrolled out of view before its turn came, or the
      // real thumb is already showing.
      if (img.dataset.src !== img._thumbSrc) continue;
      if (img.getAttribute('src') === img._thumbSrc) continue;
      startThumbLoad(img);
    }
  }
  // Load one image while holding a concurrency slot. The slot is released
  // exactly once — on load, on error, OR when the tile is unloaded mid-flight
  // (via _releaseThumb, see unloadTileMedia). That last case is essential:
  // clearing an <img>'s src to abort an in-flight request does NOT reliably
  // fire load/error, so without an explicit release a fast scroll would leak
  // slots until thumbInflight saturates and the queue jams for good.
  function startThumbLoad(img) {
    const src = img._thumbSrc;
    thumbInflight++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      img._releaseThumb = null;
      img.removeEventListener('load', onSettle);
      img.removeEventListener('error', onSettle);
      thumbInflight--;
      drainThumbQueue();
    };
    const onSettle = () => {
      const ok = img.getAttribute('src') === src && img.complete && img.naturalWidth > 0;
      release();
      if (ok) {
        img.classList.remove('thumb-blur');
        img.classList.add('thumb-loaded');
      }
    };
    img._releaseThumb = release;
    img.addEventListener('load', onSettle);
    img.addEventListener('error', onSettle);
    // Set srcset first so the browser resolves the responsive candidate against
    // `sizes` when src is assigned, then src as the no-srcset fallback.
    if (img.dataset.srcset) img.setAttribute('srcset', img.dataset.srcset);
    img.setAttribute('src', src);
  }
  function enqueueThumb(img, src, front) {
    if (img._thumbQueued || img._releaseThumb) return; // already waiting/loading
    img._thumbSrc = src;
    img._thumbQueued = true;
    // On-screen tiles jump the queue: after a jump/fling the observer batch
    // covers the whole preload band (~2.5 viewports), and FIFO order would
    // load the off-screen margin before what the user is actually looking at.
    if (front) thumbQueue.unshift(img);
    else thumbQueue.push(img);
    drainThumbQueue();
  }
  let tileObserver = null;
  let sectionObserver = null;
  // A tile's instant placeholder: the ThumbHash decoded to a data URL (no
  // request), memoised so re-scrolling the same tiles doesn't re-decode. Falls
  // back to the /media/blur URL for tiles whose ThumbHash isn't computed yet.
  const thumbHashCache = new Map();
  function placeholderFor(el) {
    const th = el.dataset.th;
    if (th) {
      let url = thumbHashCache.get(th);
      if (url === undefined) {
        url = typeof thumbHashToDataURL === 'function' ? thumbHashToDataURL(th) : null;
        thumbHashCache.set(th, url);
      }
      if (url) return url;
    }
    return el.dataset.blur || null;
  }
  function loadTileMedia(el) {
    const src = el.dataset.src;
    if (!src || el.getAttribute('src') === src) return;
    const tile = el.closest('.tile') || el;
    const r = tile.getBoundingClientRect();
    const nearViewport = r.bottom > -150 && r.top < window.innerHeight + 150;
    if (el.tagName === 'VIDEO') {
      el.preload = 'metadata';
      el.setAttribute('src', src);
      return;
    }
    // Paint the instant placeholder so the tile is never blank while the full
    // thumbnail loads via the queue — but only for tiles the user can (almost)
    // see. A ThumbHash placeholder is free (client-side decode); the /media/blur
    // fallback is a network fetch, so firing it for the whole preload band
    // (~100 tiles after a fling) would occupy every browser connection ahead of
    // the visible tiles' thumbnails.
    const placeholder = nearViewport ? placeholderFor(el) : null;
    if (placeholder && el.getAttribute('src') !== placeholder) {
      el.setAttribute('src', placeholder);
      el.classList.add('thumb-blur');
    }
    enqueueThumb(el, src, nearViewport);
  }
  function unloadTileMedia(el) {
    pendingTiles.delete(el); // a tile leaving the band must not load on settle
    const blurSrc = placeholderFor(el);
    if (el.tagName === 'VIDEO') {
      if (!el.hasAttribute('src')) return;
      el.removeAttribute('src');
      el.preload = 'none';
      el.load(); // abort any in-flight metadata fetch and free the decoded frame
      return;
    }
    // Give back the concurrency slot if this tile was still loading — the abort
    // below won't reliably fire load/error, so we must release it ourselves.
    el._thumbQueued = false;
    if (el._releaseThumb) el._releaseThumb();
    // Drop the responsive candidates too so the blur/empty state actually shows
    // (a lingering srcset would otherwise keep the real thumbnail painted).
    el.removeAttribute('srcset');
    // Restore blur placeholder if one exists, otherwise clear src.
    el.classList.remove('thumb-loaded');
    if (blurSrc) {
      el.setAttribute('src', blurSrc);
      el.classList.add('thumb-blur');
    } else {
      el.removeAttribute('src');
    }
  }
  // ---- settle-gated loading -------------------------------------------------
  // Nothing mounts or loads while the user is mid-fling. Observer events only
  // record what is currently in the preload band (cheap Set bookkeeping — no
  // layout reads, no timers per element); the actual work happens once, when
  // events go quiet for SETTLE_MS. Before this, a fast fling across the 25k
  // library queued hundreds of section mounts and media loads for content that
  // had already streaked past — the landing viewport sat blank for ~10s of
  // main-thread churn and its requests starved behind ~400 stale fetches.
  const SETTLE_MS = 120;
  const pendingSections = new Set();
  const pendingTiles = new Set();
  let settleTimer = null;
  function scheduleSettle() {
    clearTimeout(settleTimer);
    settleTimer = setTimeout(processPending, SETTLE_MS);
  }
  function processPending() {
    // Mount sections first: their tiles then get observed, land in
    // pendingTiles, and load on the next settle tick.
    for (const grid of pendingSections) {
      pendingSections.delete(grid);
      if (grid.isConnected) mountSection(grid);
    }
    for (const el of pendingTiles) {
      pendingTiles.delete(el);
      if (el.isConnected) loadTileMedia(el);
    }
  }
  function ensureTileObserver() {
    if (tileObserver) return;
    tileObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const el = e.target.querySelector('img, video');
          if (!el) continue;
          if (e.isIntersecting) {
            pendingTiles.add(el);
          } else {
            pendingTiles.delete(el);
            unloadTileMedia(el);
          }
        }
        scheduleSettle();
      },
      { rootMargin: '1000px 0px' }
    );
  }

  // ---- windowed section rendering ------------------------------------------
  // Tiles are uniform squares, so each section's pixel height is known from its
  // photo count without laying the tiles out. We reserve that height, then
  // mount/unmount each section's tiles as it enters/leaves an expanded viewport.
  const GRID_GAP = 8;   // must match .day-grid `gap` in gallery.css
  const MIN_TILE = 220; // must match .day-grid minmax(220px, …) in gallery.css

  function computeLayout() {
    const grid = $('gallery').querySelector('.day-grid');
    const w = (grid ? grid.clientWidth : $('gallery').clientWidth) || 0;
    if (w < MIN_TILE) { cols = 1; tileH = MIN_TILE; return; } // hidden/too-narrow fallback
    cols = Math.max(1, Math.floor((w + GRID_GAP) / (MIN_TILE + GRID_GAP)));
    tileH = Math.max(1, Math.round((w - (cols - 1) * GRID_GAP) / cols)); // square tiles
  }

  function sectionHeight(count) {
    const rows = Math.ceil(count / cols);
    return rows > 0 ? rows * tileH + (rows - 1) * GRID_GAP : 0;
  }

  function reserveHeights() {
    $('gallery').querySelectorAll('.day-grid').forEach((grid) => {
      const g = groups[+grid.dataset.gi];
      if (g) grid.style.minHeight = sectionHeight(g.items.length) + 'px';
    });
  }

  function mountSection(grid) {
    if (grid.dataset.mounted || !groups[+grid.dataset.gi]) return;
    const g = groups[+grid.dataset.gi];
    grid.innerHTML = g.items.map(renderTile).join('');
    grid.dataset.mounted = '1';
    ensureTileObserver();
    grid.querySelectorAll('.tile').forEach((t) => {
      t.classList.toggle('selected', selected.has(t.dataset.hash));
      tileObserver.observe(t);
    });
  }

  function unmountSection(grid) {
    if (!grid.dataset.mounted) return;
    grid.querySelectorAll('.tile').forEach((t) => {
      if (tileObserver) tileObserver.unobserve(t);
      const el = t.querySelector('img, video');
      if (el) unloadTileMedia(el);
    });
    grid.innerHTML = '';
    delete grid.dataset.mounted;
  }

  function observeSections() {
    ensureTileObserver();
    tileObserver.disconnect(); // drop any stale tile observations from a prior render
    if (sectionObserver) sectionObserver.disconnect();
    sectionObserver = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const grid = e.target;
          if (e.isIntersecting) {
            if (!grid.dataset.mounted) pendingSections.add(grid);
          } else {
            pendingSections.delete(grid);
            unmountSection(grid);
          }
        }
        scheduleSettle(); // mount only once the fling settles (see processPending)
      },
      { rootMargin: '1400px 0px' }
    );
    $('gallery').querySelectorAll('.day-grid').forEach((grid) => sectionObserver.observe(grid));
  }

  // Re-measure on width changes: recompute geometry, re-reserve heights (mounted
  // sections' real tiles reflow via CSS grid to match).
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (groups.length === 0) return;
      computeLayout();
      reserveHeights();
      // Tiles stay mounted across a resize, so update their `sizes` to the new
      // tile width — the browser then re-picks the right srcset candidate.
      if (tileH > 0) {
        document
          .querySelectorAll('#gallery .tile img[data-srcset]')
          .forEach((img) => { img.sizes = tileH + 'px'; });
      }
      refreshScrubber();
    }, 150);
  });

  // ---- date scrubber (Google Photos-style timeline rail) -------------------
  // A fixed rail on the right edge that maps scroll position <-> capture date.
  // Drag it (or hover) to jump to a month/year; it also tracks normal scrolling.
  // Built from `groups` (each a dated section) and their reserved heights, so it
  // needs no extra data and stays correct however sections mount/unmount.
  const scroller = document.querySelector('main');
  let scrubberEl = null, scrubHit, scrubYears, scrubThumb, scrubBubble;
  let scrubMarks = [];     // [{ top, ms }] per day-section (top = its scroll offset)
  let scrubMax = 1;        // maxScroll = scrollHeight - clientHeight
  let scrubDragging = false, scrubHideTimer = null;

  function buildScrubber() {
    scrubberEl = document.createElement('div');
    scrubberEl.className = 'scrubber hidden';
    scrubberEl.innerHTML =
      '<div class="scrub-years"></div><div class="scrub-thumb"></div>' +
      '<div class="scrub-bubble"></div><div class="scrub-hit"></div>';
    document.body.appendChild(scrubberEl);
    scrubYears = scrubberEl.querySelector('.scrub-years');
    scrubThumb = scrubberEl.querySelector('.scrub-thumb');
    scrubBubble = scrubberEl.querySelector('.scrub-bubble');
    scrubHit = scrubberEl.querySelector('.scrub-hit');
    scrubHit.addEventListener('pointerdown', (e) => {
      scrubDragging = true;
      try { scrubHit.setPointerCapture(e.pointerId); } catch { /* keep going even if capture is unavailable */ }
      clearTimeout(scrubHideTimer);
      scrubTo(e.clientY);
      e.preventDefault();
    });
    scrubHit.addEventListener('pointermove', (e) => {
      if (scrubDragging) { scrubTo(e.clientY); return; }
      const rect = scrubberEl.getBoundingClientRect();
      const y = e.clientY - rect.top;
      revealScrub();
      showScrubBubble(y, dateAtScroll((y / rect.height) * scrubMax));
    });
    scrubHit.addEventListener('pointerup', () => { scrubDragging = false; hideScrubSoon(700); });
    scrubHit.addEventListener('pointerleave', () => { if (!scrubDragging) hideScrubSoon(400); });
    // Track normal scrolling: move the thumb and flash the current date.
    scroller.addEventListener('scroll', () => {
      if (!scrubberEl || scrubberEl.classList.contains('hidden')) return;
      updateScrubThumb();
      if (!scrubDragging) {
        revealScrub();
        showScrubBubble((scroller.scrollTop / scrubMax) * scrubberEl.clientHeight, dateAtScroll(scroller.scrollTop));
        hideScrubSoon(900);
      }
    }, { passive: true });
  }

  function fmtScrubDate(ms) {
    return ms ? new Date(ms).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : '';
  }
  function dateAtScroll(st) {
    let ms = scrubMarks.length ? scrubMarks[0].ms : 0;
    for (const mk of scrubMarks) { if (mk.top <= st + 4) ms = mk.ms; else break; }
    return ms;
  }
  function updateScrubThumb() {
    scrubThumb.style.top = (Math.min(1, scroller.scrollTop / scrubMax) * scrubberEl.clientHeight) + 'px';
  }
  function showScrubBubble(railY, ms) {
    const railH = scrubberEl.clientHeight;
    scrubBubble.style.top = Math.max(16, Math.min(railH - 16, railY)) + 'px';
    scrubBubble.textContent = fmtScrubDate(ms);
  }
  function revealScrub() { clearTimeout(scrubHideTimer); scrubberEl.classList.add('scrubbing'); }
  function hideScrubSoon(delay) {
    clearTimeout(scrubHideTimer);
    scrubHideTimer = setTimeout(() => scrubberEl.classList.remove('scrubbing'), delay);
  }
  function scrubTo(clientY) {
    const rect = scrubberEl.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    scroller.scrollTop = f * scrubMax;
    updateScrubThumb();
    revealScrub();
    showScrubBubble(f * rect.height, dateAtScroll(f * scrubMax));
  }

  // Rebuild the rail's markers from the current sections. Cheap: one layout pass
  // for all the section rects, then string-built labels. Call after a render,
  // resize, or tab switch.
  function refreshScrubber() {
    if (!scrubberEl) buildScrubber();
    const days = activeTab === 'photos' ? Array.from($('gallery').querySelectorAll('.day')) : [];
    scrubMax = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
    if (days.length < 2 || scrubMax < 400) {
      scrubberEl.classList.add('hidden');
      document.body.classList.remove('has-scrubber');
      return;
    }
    const sr = scroller.getBoundingClientRect();
    scrubberEl.style.top = sr.top + 'px';
    scrubberEl.style.height = sr.height + 'px';
    const sTop = sr.top, sScroll = scroller.scrollTop;
    scrubMarks = days.map((d) => {
      const g = groups[+d.dataset.gi];
      return {
        top: d.getBoundingClientRect().top - sTop + sScroll,
        ms: g && g.items.length ? media[g.items[0]].takenAt : 0,
      };
    });
    const railH = sr.height;
    let yHtml = '', tHtml = '', lastYear = null, lastMonth = null;
    for (const mk of scrubMarks) {
      if (!mk.ms) continue;
      const d = new Date(mk.ms);
      const y = Math.min(1, mk.top / scrubMax) * railH;
      const ym = d.getFullYear() * 12 + d.getMonth();
      if (ym !== lastMonth) { lastMonth = ym; tHtml += `<div class="scrub-tick" style="top:${y}px"></div>`; }
      if (d.getFullYear() !== lastYear) {
        lastYear = d.getFullYear();
        yHtml += `<div class="scrub-year" style="top:${y}px">${lastYear}</div>`;
      }
    }
    scrubYears.innerHTML = tHtml + yHtml;
    updateScrubThumb();
    scrubberEl.classList.remove('hidden');
    document.body.classList.add('has-scrubber');
  }

  // ---- selection -----------------------------------------------------------
  function toggleOne(hash) {
    if (selected.has(hash)) selected.delete(hash);
    else selected.add(hash);
  }
  function selectRange(a, b) {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    for (let i = lo; i <= hi; i++) selected.add(media[i].hash);
  }
  // Works off the group's item list, not the DOM, so "select all" is correct
  // even when the section's tiles aren't currently mounted.
  function toggleDay(dayEl) {
    const g = groups[+dayEl.dataset.gi];
    if (!g) return;
    const hashes = g.items.map((i) => media[i].hash);
    const allSelected = hashes.length > 0 && hashes.every((h) => selected.has(h));
    hashes.forEach((h) => (allSelected ? selected.delete(h) : selected.add(h)));
  }

  function applySelectionClasses() {
    document.querySelectorAll('#gallery .tile').forEach((t) => {
      t.classList.toggle('selected', selected.has(t.dataset.hash));
    });
    document.querySelectorAll('#gallery .day').forEach((day) => {
      const g = groups[+day.dataset.gi];
      const all = g && g.items.length > 0 && g.items.every((i) => selected.has(media[i].hash));
      day.classList.toggle('day-selected', all);
    });
  }
  function updateSelBar() {
    const n = selected.size;
    $('selectionBar').classList.toggle('hidden', n === 0);
    $('selCount').textContent = n;
    applySelectionClasses();
  }

  $('gallery').addEventListener('click', (e) => {
    const dayCheck = e.target.closest('.day-check');
    if (dayCheck) {
      toggleDay(dayCheck.closest('.day'));
      updateSelBar();
      return;
    }
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const index = +tile.dataset.index;
    const onCheck = !!e.target.closest('.tile-check');
    const selecting = onCheck || selected.size > 0 || e.shiftKey;

    if (selecting) {
      if (e.shiftKey && lastClickedIndex !== null) selectRange(lastClickedIndex, index);
      else toggleOne(tile.dataset.hash);
      lastClickedIndex = index;
      updateSelBar();
    } else {
      openLightbox(index);
    }
  });

  $('selCancel').onclick = () => {
    selected.clear();
    updateSelBar();
  };
  function deleteSelected() {
    const n = selected.size;
    if (!n) return;
    if (!confirm(
      `Permanently delete ${n} item${n > 1 ? 's' : ''} from this computer's backup?\n\n` +
      `This frees space here and does NOT delete anything from your phone.`
    )) return;
    deleteHashes([...selected]);
  }
  $('selDelete').onclick = deleteSelected;

  async function deleteHashes(hashes) {
    try {
      await fetch('/api/media/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hashes }),
      });
    } catch {
      alert('Delete failed — is the app still running?');
      return;
    }
    selected.clear();
    await loadMedia();
  }

  // ---- lightbox ------------------------------------------------------------
  function openLightbox(index) {
    lightboxIndex = index;
    renderLightbox();
    $('lightbox').classList.remove('hidden');
  }
  function closeLightbox() {
    $('lightbox').classList.add('hidden');
    $('lbStage').innerHTML = ''; // stop video playback
    hideProperties();
    lightboxIndex = -1;
  }
  // Longest screen edge × DPR, so the viewer fetches a copy sized to this
  // display rather than the full-resolution original. The server snaps this to
  // the nearest allowlisted variant (1024 for laptops, 2048 for 4K/retina).
  function viewWidth() {
    const edge = Math.max(window.innerWidth, window.innerHeight);
    return Math.ceil(edge * (window.devicePixelRatio || 1));
  }
  function renderLightbox() {
    const m = media[lightboxIndex];
    if (!m) return;
    $('lbStage').innerHTML =
      m.type === 'video'
        ? `<video src="/media/file?hash=${m.hash}" controls autoplay></video>`
        : `<img src="/media/view?hash=${m.hash}&w=${viewWidth()}&v=2" alt="">`; // v=2: see renderTile
  }
  function navLightbox(delta) {
    const n = media.length;
    if (n === 0) return;
    lightboxIndex = (lightboxIndex + delta + n) % n;
    renderLightbox();
    if (!$('lbInfoPanel').classList.contains('hidden')) showProperties(); // keep panel in sync
  }
  async function deleteCurrent() {
    const m = media[lightboxIndex];
    if (!m) return;
    if (!confirm("Delete this item from this computer's backup?")) return;
    closeLightbox();
    await deleteHashes([m.hash]);
  }

  // ---- properties panel ----------------------------------------------------
  function fmtBytes(n) {
    if (!n) return '—';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${i === 0 ? n : n.toFixed(1)} ${u[i]}`;
  }
  function showProperties() {
    const m = media[lightboxIndex];
    if (!m) return;
    $('lbiName').textContent = m.name || '—';
    $('lbiDate').textContent = m.takenAt ? new Date(m.takenAt).toLocaleString() : 'Unknown';
    $('lbiSize').textContent = fmtBytes(m.size);
    $('lbiType').textContent = m.type === 'video' ? 'Video' : 'Photo';
    $('lbiAccount').textContent = m.user || '—';
    $('lbiDims').textContent = '…';
    $('lbiFolder').textContent = '…';
    $('lbInfoPanel').classList.remove('hidden');
    $('lbInfo').classList.add('active');
    // Dimensions + on-disk folder aren't in the media list — fetch on demand.
    // Guard against a race with fast ←/→ nav by pinning the hash we asked for.
    const forHash = m.hash;
    fetch(`/api/media/meta?hash=${m.hash}`)
      .then((r) => r.json())
      .then((d) => {
        if (media[lightboxIndex] && media[lightboxIndex].hash !== forHash) return; // navigated away
        $('lbiDims').textContent = d.width && d.height ? `${d.width} × ${d.height}` : '—';
        $('lbiFolder').textContent = d.folder || '—';
      })
      .catch(() => {
        $('lbiDims').textContent = '—';
        $('lbiFolder').textContent = '—';
      });
  }
  function hideProperties() {
    $('lbInfoPanel').classList.add('hidden');
    $('lbInfo').classList.remove('active');
  }
  function toggleProperties() {
    if ($('lbInfoPanel').classList.contains('hidden')) showProperties();
    else hideProperties();
  }

  $('lbClose').onclick = closeLightbox;
  $('lbPrev').onclick = () => navLightbox(-1);
  $('lbNext').onclick = () => navLightbox(1);
  $('lbInfo').onclick = toggleProperties;
  $('lbFolder').onclick = async () => {
    const m = media[lightboxIndex];
    if (!m) return;
    // Opens the containing folder in Explorer with this file selected, so the
    // user can drag it into an email / share it.
    await fetch('/api/media/reveal', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: m.hash }),
    }).catch(() => {});
  };
  $('lbDelete').onclick = deleteCurrent;
  $('lightbox').addEventListener('click', (e) => {
    if (e.target.id === 'lightbox') closeLightbox();
  });
  document.addEventListener('keydown', (e) => {
    if ($('lightbox').classList.contains('hidden')) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') navLightbox(-1);
    else if (e.key === 'ArrowRight') navLightbox(1);
    else if (e.key === 'Delete') deleteCurrent();
    else if (e.key === 'i' || e.key === 'I') toggleProperties();
  });
  // Grid: Delete removes the current selection (viewer closed, Photos tab).
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Delete') return;
    if (activeTab !== 'photos') return;
    if (!$('lightbox').classList.contains('hidden')) return; // viewer handles its own Delete
    if (selected.size === 0) return;
    e.preventDefault();
    deleteSelected();
  });

  // ---- trash (recycle bin) -------------------------------------------------
  let trashItems = [];
  const trashSelected = new Set();

  async function loadTrash() {
    let data;
    try {
      data = await fetch('/api/trash').then((r) => r.json());
    } catch {
      return;
    }
    trashItems = data.items || [];
    for (const id of [...trashSelected]) {
      if (!trashItems.some((t) => t.id === id)) trashSelected.delete(id);
    }
    renderTrash();
  }

  function renderTrash() {
    $('trashEmptyMsg').classList.toggle('hidden', trashItems.length > 0);
    $('trashGrid').innerHTML = trashItems
      .map((t) => {
        if (t.type === 'video') {
          return `<div class="tile video-tile" data-id="${t.id}">
            <video preload="metadata" muted src="/media/trash-file?id=${t.id}#t=0.1"></video>
            <div class="play-badge">${PLAY_SVG}</div>
            <div class="tile-check">✓</div>
          </div>`;
        }
        return `<div class="tile" data-id="${t.id}">
          <img loading="lazy" src="/media/trash-thumb?id=${t.id}" alt="">
          <div class="tile-check">✓</div>
        </div>`;
      })
      .join('');
    applyTrashSelection();
  }

  function applyTrashSelection() {
    document.querySelectorAll('#trashGrid .tile').forEach((el) => {
      el.classList.toggle('selected', trashSelected.has(el.dataset.id));
    });
    const n = trashSelected.size;
    $('trashSelCount').textContent = n > 0
      ? `${n} selected`
      : 'Deleted photos stay here 30 days, then are removed automatically.';
    $('trashRestore').disabled = n === 0;
    $('trashDeleteForever').disabled = n === 0;
  }

  $('trashGrid').addEventListener('click', (e) => {
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const id = tile.dataset.id;
    if (trashSelected.has(id)) trashSelected.delete(id);
    else trashSelected.add(id);
    applyTrashSelection();
  });

  $('trashRestore').onclick = async () => {
    const ids = [...trashSelected];
    if (!ids.length) return;
    await fetch('/api/trash/restore', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    }).catch(() => {});
    trashSelected.clear();
    renderedSig = ''; // force the Photos grid to rebuild with restored items
    await loadTrash();
    await loadMedia();
  };

  $('trashDeleteForever').onclick = async () => {
    const ids = [...trashSelected];
    if (!ids.length) return;
    if (!confirm(`Permanently delete ${ids.length} item${ids.length > 1 ? 's' : ''}? This cannot be undone.`)) return;
    await fetch('/api/trash/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids }),
    }).catch(() => {});
    trashSelected.clear();
    await loadTrash();
  };

  $('trashEmpty').onclick = async () => {
    if (trashItems.length === 0) return;
    if (!confirm('Empty the trash? Everything in it will be permanently deleted.')) return;
    await fetch('/api/trash/empty', { method: 'POST' }).catch(() => {});
    trashSelected.clear();
    await loadTrash();
  };

  $('retryLoad').onclick = () => loadMedia();
  window.reloadGallery = () => loadMedia();

  // ---- polling -------------------------------------------------------------
  // Poll a tiny version counter, not the whole media list. With tens of
  // thousands of photos the list is multiple MB; re-fetching and re-parsing it
  // every few seconds was pure waste when nothing had changed. Only pull the
  // full list when the library's revision actually moved (upload, scan, delete).
  loadMedia();
  setInterval(async () => {
    if (activeTab !== 'photos' || selected.size > 0 || !$('lightbox').classList.contains('hidden')) return;
    try {
      const { rev } = await fetch('/api/media/version').then((r) => r.json());
      if (typeof rev === 'number' && rev !== lastRev) loadMedia();
    } catch {
      /* disconnected — app.js shows the banner; nothing to refresh */
    }
  }, 8000);
})();
