const state = {
  activeInfoHash: null,
  activeFileIndex: null,
  streamMode: 'auto', // 'auto' (Direct for MP4/WebM, HLS for MKV/AVI), 'hls', or 'direct'
  hlsInstance: null,
  engine: localStorage.getItem('pinkstream_engine') || 'fastwater',
  fastwaterKey: localStorage.getItem('fastwater_key') || '',
  colabWorkerUrl: localStorage.getItem('pinkstream_colab_url') || '',
  colabTimer: null,
  fastwaterTransferId: null,
  fastwaterTimer: null,
  torrents: [],
  addons: [],
  discoverType: 'movie',
  discoverCatalogId: 'top',
  discoverAddonId: '',
  pollTimer: null
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

function showToast(msg) {
  const toast = $('#toast');
  toast.textContent = msg;
  toast.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toast.classList.add('hidden'), 3000);
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
}

function formatSpeed(bytesPerSec) {
  return `${((bytesPerSec || 0) / (1024 * 1024)).toFixed(2)} MB/s`;
}

function detectQualityLabel(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('2160p') || n.includes('4k') || n.includes('uhd')) return '4K UHD';
  if (n.includes('1080p')) return '1080p';
  if (n.includes('720p')) return '720p';
  return 'HD';
}

// -------------------- TABS --------------------
function switchTab(tabName) {
  $$('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  $$('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tabName}`);
  });
  if (tabName === 'discover') {
    loadDiscoverCatalog();
  } else if (tabName === 'addons') {
    loadAddons();
  }
}

$$('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});
$('#brandHome').addEventListener('click', () => switchTab('stream'));

// -------------------- STREAM / TORRENT --------------------
async function addMagnet(magnetOrPayload) {
  if (state.engine === 'drive' && await findStoredMagnet(magnetOrPayload)) return;
  if (state.engine === 'fastwater') {
    const magnet = typeof magnetOrPayload === 'string'
      ? magnetOrPayload
      : `magnet:?xt=urn:btih:${magnetOrPayload.infoHash || ''}`;
    return addFastwaterMagnet(magnet);
  }

  const payload = typeof magnetOrPayload === 'string'
    ? { magnet: magnetOrPayload }
    : magnetOrPayload;

  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = 'Resolving magnet metadata & finding peers...';

  try {
    const resp = await fetch('/api/torrents/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to add magnet');

    selectTorrent(data.torrent);
    refreshTorrents();
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(err.message);
  }
}

async function uploadTorrentFile(file) {
  if (!file) return;
  if (state.engine === 'fastwater') {
    return uploadFastwaterTorrent(file);
  }

  const form = new FormData();
  form.append('torrent', file);

  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = 'Parsing .torrent & connecting to swarm...';

  try {
    const resp = await fetch('/api/torrents/upload', {
      method: 'POST',
      body: form
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Upload failed');

    selectTorrent(data.torrent);
    refreshTorrents();
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(err.message);
  }
}

function selectTorrent(torrent) {
  state.activeInfoHash = torrent.infoHash;
  renderTorrentWorkspace(torrent);

  // Auto-play largest video file if nothing is playing for this hash
  const videoFiles = (torrent.files || []).filter((f) => f.kind === 'video');
  if (videoFiles.length > 0 && state.activeFileIndex === null) {
    const best = [...videoFiles].sort((a, b) => b.length - a.length)[0];
    playFile(torrent, best.index);
  } else if (torrent.files.length > 0 && state.activeFileIndex === null) {
    playFile(torrent, 0);
  }
}

function playFile(torrent, fileIndex) {
  const file = torrent.files[fileIndex];
  if (!file) return;

  state.activeInfoHash = torrent.infoHash;
  state.activeFileIndex = fileIndex;

  const video = $('#videoPlayer');
  const fullStreamUrl = `${window.location.origin}${file.streamUrl}`;

  // Clear old tracks
  Array.from(video.querySelectorAll('track')).forEach((t) => t.remove());

  const hlsUrl = `/api/hls/${torrent.infoHash}/${fileIndex}/index.m3u8`;
  if (state.hlsInstance) {
    state.hlsInstance.destroy();
    state.hlsInstance = null;
  }

  const useDirect = () => {
    if (state.hlsInstance) {
      state.hlsInstance.destroy();
      state.hlsInstance = null;
    }
    video.src = file.streamUrl;
    video.play().catch(() => {});
  };

  const isNativeMp4 = /\.(mp4|m4v|webm|mov)$/i.test(file.name);
  const useHls = state.streamMode === 'hls' || (state.streamMode === 'auto' && !isNativeMp4);

  if (!useHls) {
    useDirect();
  } else if (window.Hls && Hls.isSupported()) {
    const hls = new Hls({
      manifestLoadingTimeOut: 15000,
      fragLoadingTimeOut: 20000,
      levelLoadingTimeOut: 15000,
      maxBufferLength: 16,
      maxMaxBufferLength: 40,
      startFragPrefetch: true
    });
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (data.fatal) {
        showToast('HLS unavailable, switching to Direct stream...');
        useDirect();
      }
    });
    hls.loadSource(hlsUrl);
    hls.attachMedia(video);
    state.hlsInstance = hls;
  } else {
    video.src = hlsUrl;
    video.onerror = () => {
      showToast('HLS unavailable in Safari, switching to Direct stream...');
      video.onerror = () => { $('#playerOverlay').classList.add('hidden'); };
      useDirect();
    };
  }


  // Attach subtitle tracks from same torrent
  const subs = torrent.files.filter((f) => f.kind === 'subtitle');
  subs.forEach((sub, idx) => {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = sub.name;
    track.src = `/api/subtitles/${torrent.infoHash}/${sub.index}.vtt`;
    if (idx === 0) track.default = true;
    video.appendChild(track);
  });

  $('#nowPlayingTitle').textContent = file.name;
  const qBadge = $('#qualityBadge');
  qBadge.textContent = detectQualityLabel(file.name);
  qBadge.classList.remove('hidden');

  $('#copyStreamBtn').onclick = () => {
    navigator.clipboard.writeText(fullStreamUrl);
    showToast('Direct stream URL copied!');
  };
  $('#openIinaBtn').href = `iina://weblink?url=${encodeURIComponent(fullStreamUrl)}`;
  $('#openVlcBtn').href = `vlc://${fullStreamUrl}`;
  $('#downloadFileBtn').href = file.downloadUrl;

  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = `Buffering stream (${torrent.numPeers || 0} peers • ${formatSpeed(torrent.downloadSpeed)})...`;

  video.oncanplay = () => {
    $('#playerOverlay').classList.add('hidden');
  };

  video.play().catch(() => {});
  renderFileList(torrent);
}

function renderFileList(torrent) {
  const list = $('#fileList');
  list.innerHTML = '';

  if (!torrent.files || torrent.files.length === 0) {
    list.innerHTML = '<li class="file-item"><div class="file-item-name">Waiting for torrent metadata...</div></li>';
    return;
  }

  torrent.files.forEach((f) => {
    const li = document.createElement('li');
    li.className = `file-item ${f.index === state.activeFileIndex ? 'active' : ''}`;
    li.innerHTML = `
      <div class="file-item-name">${f.name}</div>
      <div class="file-item-meta">
        <span>${f.kind.toUpperCase()}</span>
        <span>${formatBytes(f.length)}</span>
      </div>
    `;
    addDriveSaveButton(li, torrent, f);
    li.addEventListener('click', () => playFile(torrent, f.index));
    list.appendChild(li);
  });
}

function renderTorrentWorkspace(torrent) {
  $('#playerWorkspace').classList.remove('hidden');
  $('#statDown').textContent = formatSpeed(torrent.downloadSpeed);
  $('#statUp').textContent = formatSpeed(torrent.uploadSpeed);
  $('#statPeers').textContent = torrent.numPeers;
  $('#statProgress').textContent = `${(torrent.progress * 100).toFixed(1)}%`;
  $('#statSize').textContent = formatBytes(torrent.length);
  renderFileList(torrent);
}

async function refreshTorrents() {
  try {
    const resp = await fetch('/api/torrents');
    const data = await resp.json();
    state.torrents = data.torrents || [];

    $('#globalTorrents').textContent = state.torrents.length;
    const totalDown = state.torrents.reduce((acc, t) => acc + (t.downloadSpeed || 0), 0);
    $('#globalSpeed').textContent = formatSpeed(totalDown);

    if (state.activeInfoHash) {
      const current = state.torrents.find((t) => t.infoHash === state.activeInfoHash);
      if (current) {
        if (current.ready && state.activeFileIndex === null && current.files.length > 0) {
          selectTorrent(current);
        } else {
          renderTorrentWorkspace(current);
        }
      }
    }

    const activeSection = $('#activeTorrentsSection');
    const grid = $('#activeTorrentsGrid');
    if (state.torrents.length > 0) {
      activeSection.classList.remove('hidden');
      grid.innerHTML = '';
      state.torrents.forEach((t) => {
        const card = document.createElement('div');
        card.className = 'session-card';
        card.innerHTML = `
          <div class="file-item-name">${t.name}</div>
          <div class="file-item-meta">
            <span>${t.numPeers} peers • ${formatSpeed(t.downloadSpeed)}</span>
            <span>${(t.progress * 100).toFixed(1)}%</span>
          </div>
        `;
        card.addEventListener('click', () => {
          state.activeFileIndex = null;
          selectTorrent(t);
        });
        grid.appendChild(card);
      });
    } else {
      activeSection.classList.add('hidden');
    }
  } catch {
    // ignore transient poll errors
  }
}

$('#streamBtn').addEventListener('click', () => {
  const val = $('#magnetInput').value.trim();
  if (!val) return showToast('Paste a magnet link first.');
  state.activeFileIndex = null;
  addMagnet(val);
});

$('#magnetInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('#streamBtn').click();
});

$('#torrentFileInput').addEventListener('change', (e) => {
  state.activeFileIndex = null;
  uploadTorrentFile(e.target.files[0]);
});

const dropZone = $('#dropZone');
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer.files?.[0];
  if (file) {
    state.activeFileIndex = null;
    uploadTorrentFile(file);
  }
});

$('#removeTorrentBtn').addEventListener('click', async () => {
  if (!state.activeInfoHash) return;
  await fetch(`/api/torrents/${state.activeInfoHash}`, { method: 'DELETE' });
  state.activeInfoHash = null;
  state.activeFileIndex = null;
  $('#videoPlayer').removeAttribute('src');
  $('#videoPlayer').load();
  $('#playerWorkspace').classList.add('hidden');
  refreshTorrents();
  showToast('Torrent session removed.');
});

// -------------------- ADD-ONS --------------------
async function loadAddons() {
  const resp = await fetch('/api/addons');
  const data = await resp.json();
  state.addons = data.addons || [];
  renderAddons();
  populateCatalogSelect();
}

function renderAddons() {
  const list = $('#addonsList');
  list.innerHTML = '';

  state.addons.forEach((addon) => {
    const card = document.createElement('div');
    card.className = 'addon-card';
    card.innerHTML = `
      <div class="addon-card-head">
        <div>
          <h3>${addon.name} <span class="muted">v${addon.version}</span></h3>
        </div>
        <button class="btn-danger-sm" data-remove="${addon.id}">Remove</button>
      </div>
      <p class="muted">${addon.description || addon.manifestUrl}</p>
      <div class="addon-tags">
        ${(addon.resources || []).map((r) => `<span class="addon-tag">${r}</span>`).join('')}
      </div>
      <div class="player-actions" style="margin-top:8px;">
        <button class="btn-ghost" data-toggle="${addon.id}">
          ${addon.enabled ? 'Enabled (Click to Disable)' : 'Disabled (Click to Enable)'}
        </button>
      </div>
    `;
    list.appendChild(card);
  });

  list.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await fetch(`/api/addons/${encodeURIComponent(btn.dataset.remove)}`, { method: 'DELETE' });
      loadAddons();
      showToast('Add-on removed.');
    });
  });

  list.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const addon = state.addons.find((a) => a.id === btn.dataset.toggle);
      await fetch(`/api/addons/${encodeURIComponent(addon.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !addon.enabled })
      });
      loadAddons();
    });
  });
}

$('#installAddonBtn').addEventListener('click', async () => {
  const url = $('#addonUrlInput').value.trim();
  if (!url) return showToast('Enter a Stremio addon manifest URL.');
  try {
    const resp = await fetch('/api/addons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ manifestUrl: url })
    });
    const data = await resp.json();
    if (!resp.ok) throw new Error(data.error || 'Failed to install add-on');
    $('#addonUrlInput').value = '';
    showToast(`Installed ${data.addon.name}!`);
    loadAddons();
  } catch (err) {
    showToast(err.message);
  }
});

$('#createCustomAddonBtn')?.addEventListener('click', async () => {
  const name = ($('#customAddonName')?.value || '').trim();
  const feedUrl = ($('#customAddonFeedUrl')?.value || '').trim();
  const type = $('#customAddonType')?.value || 'movie';
  if (!name || !feedUrl) return showToast('Enter both an Add-on Name and a Feed URL.');
  try {
    const resp = await fetch('/api/custom-addons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, feedUrl, type })
    });
    const text = await resp.text();
    let data = {};
    try { data = JSON.parse(text); } catch {
      throw new Error('Server needs a restart (run npm start in pinkstream) to enable Custom Feed Add-ons.');
    }
    if (!resp.ok) throw new Error(data.error || 'Failed to create add-on');
    $('#customAddonName').value = '';
    $('#customAddonFeedUrl').value = '';
    showToast(`Created ${data.addon.name} (${data.itemCount} items) — ${data.manifestUrl}`);
    loadAddons();
  } catch (err) {
    showToast(err.message);
  }
});

// -------------------- DISCOVER (PREMIUM HERO, ROWS & MODAL) --------------------
state.discoverType = 'all';
state.heroItems = [];
state.heroIndex = 0;
state.heroTimer = null;
state.myList = JSON.parse(localStorage.getItem('pinkstream_mylist') || '[]');

function isInMyList(id) {
  return state.myList.some((x) => x.id === id);
}

function toggleMyList(item) {
  if (!item?.id) return;
  if (isInMyList(item.id)) {
    state.myList = state.myList.filter((x) => x.id !== item.id);
    showToast('Removed from My List');
  } else {
    state.myList.unshift({
      id: item.id,
      type: item.type || 'movie',
      name: item.name,
      poster: item.poster,
      background: item.background,
      releaseInfo: item.releaseInfo || item.year || '',
      imdbRating: item.imdbRating || ''
    });
    showToast('Added to My List');
  }
  localStorage.setItem('pinkstream_mylist', JSON.stringify(state.myList));
}

function populateCatalogSelect() {
  const sel = $('#catalogSelect');
  const prevVal = sel.value;
  sel.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = '';
  allOpt.textContent = 'All Catalogs (Home)';
  sel.appendChild(allOpt);

  const options = [];
  const targetType = state.discoverType === 'all' ? null : state.discoverType;
  state.addons
    .filter((a) => a.enabled)
    .forEach((a) => {
      (a.catalogs || [])
        .filter((c) => !targetType || c.type === targetType)
        .forEach((c) => {
          options.push({
            addonId: a.id,
            catalogId: c.id,
            type: c.type,
            label: `${c.name || c.id} (${a.name})`
          });
        });
    });

  options.forEach((o) => {
    const opt = document.createElement('option');
    opt.value = `${o.addonId}::${o.catalogId}::${o.type}`;
    opt.textContent = o.label;
    sel.appendChild(opt);
  });

  if (prevVal && Array.from(sel.options).some((o) => o.value === prevVal)) {
    sel.value = prevVal;
  } else {
    sel.value = '';
    state.discoverAddonId = '';
    state.discoverCatalogId = '';
    state.discoverCatalogType = '';
  }
}

function renderHero(index) {
  if (!state.heroItems.length) return;
  state.heroIndex = ((index % state.heroItems.length) + state.heroItems.length) % state.heroItems.length;
  const item = state.heroItems[state.heroIndex];

  const bg = item.background || item.poster || '';
  $('#heroBg').style.backgroundImage = bg ? `url("${bg}")` : 'none';
  $('#heroTrendBadge').innerHTML = `<span class="dot"></span> #${state.heroIndex + 1} Trending`;

  const kindLabel = item.type === 'series' ? 'TV Show' : (item.type === 'movie' ? 'Movie' : (item.type || 'Title'));
  const year = item.releaseInfo || item.year || '';
  const runtime = item.runtime ? ` · ${item.runtime}` : '';
  $('#heroMetaLine').textContent = `${kindLabel}${year ? ' · ' + year : ''}${runtime}`;

  const titleWrap = $('#heroTitleWrap');
  if (item.logo) {
    titleWrap.innerHTML = `<img class="hero-logo" src="${item.logo}" alt="${item.name || ''}" />`;
  } else {
    titleWrap.innerHTML = `<h1 class="hero-title">${item.name || 'Discover'}</h1>`;
  }

  $('#heroDesc').textContent = item.description || 'Stream directly via Fastwater Cloud or local P2P.';

  const ratings = $('#heroRatings');
  ratings.innerHTML = '';
  if (item.imdbRating) {
    ratings.innerHTML += `<span class="rating-chip"><span class="imdb-badge">IMDb</span> ${item.imdbRating}/10</span>`;
  }
  (item.genres || []).slice(0, 3).forEach((g) => {
    ratings.innerHTML += `<span class="rating-chip">${g}</span>`;
  });

  $('#heroWatchBtn').onclick = () => openMetaModal(item.type || 'movie', item.id, item);
  const listBtn = $('#heroListBtn');
  listBtn.textContent = isInMyList(item.id) ? '✓ In My List' : '+ My List';
  listBtn.onclick = () => {
    toggleMyList(item);
    listBtn.textContent = isInMyList(item.id) ? '✓ In My List' : '+ My List';
  };

  const dots = $('#heroDots');
  dots.innerHTML = '';
  state.heroItems.forEach((_, idx) => {
    const b = document.createElement('button');
    b.className = `hero-dot ${idx === state.heroIndex ? 'active' : ''}`;
    b.addEventListener('click', () => renderHero(idx));
    dots.appendChild(b);
  });
}

function createPosterCard(m) {
  const card = document.createElement('div');
  card.className = 'poster-card';
  card.innerHTML = `
    <img src="${m.poster || ''}" alt="${m.name || ''}" loading="lazy" />
    <div class="poster-info">
      <div class="poster-title">${m.name || 'Untitled'}</div>
      <div class="poster-sub">${m.releaseInfo || m.year || (m.type === 'series' ? 'TV Show' : (m.type || 'Movie'))}</div>
    </div>
  `;
  card.addEventListener('click', () => openMetaModal(m.type || 'movie', m.id, m));
  return card;
}

function renderRowSection(title, items) {
  if (!items || !items.length) return null;
  const sec = document.createElement('div');
  sec.className = 'row-section';
  sec.innerHTML = `<div class="row-section-head"><h2>${title}</h2></div>`;
  const track = document.createElement('div');
  track.className = 'carousel-track';
  items.forEach((m) => track.appendChild(createPosterCard(m)));
  sec.appendChild(track);
  return sec;
}

function updateGenreOptions(items) {
  const sel = $('#genreSelect');
  const current = sel.value;
  const genres = new Set();
  items.forEach((m) => (m.genres || []).forEach((g) => genres.add(g)));
  sel.innerHTML = '<option value="">All genres</option>';
  Array.from(genres).sort().forEach((g) => {
    const opt = document.createElement('option');
    opt.value = g;
    opt.textContent = g;
    sel.appendChild(opt);
  });
  if (genres.has(current)) sel.value = current;
}

async function fetchCatalogItems(type, catalogId = 'top', search = '', addonId = '') {
  const params = new URLSearchParams({ type, catalogId });
  if (addonId) params.set('addonId', addonId);
  if (search) params.set('search', search);
  const resp = await fetch(`/api/discover/catalog?${params.toString()}`);
  const data = await resp.json();
  return (data.metas || []).map((m) => ({ ...m, type: m.type || type }));
}

async function searchAllAddonCatalogs(search) {
  const targetType = state.discoverType === 'all' ? null : state.discoverType;
  const catalogs = [];
  state.addons
    .filter((a) => a.enabled && a.resources.includes('catalog'))
    .forEach((a) => {
      (a.catalogs || [])
        .filter((c) => !targetType || c.type === targetType)
        .forEach((c) => {
          const supportsSearch = !Array.isArray(c.extra) || c.extra.length === 0 || c.extra.some((e) => e.name === 'search');
          if (supportsSearch) catalogs.push({ addonId: a.id, catalogId: c.id, type: c.type });
        });
    });

  const settled = await Promise.allSettled(
    catalogs.slice(0, 12).map((c) => fetchCatalogItems(c.type, c.catalogId, search, c.addonId))
  );
  const seen = new Set();
  const merged = [];
  for (const res of settled) {
    if (res.status !== 'fulfilled') continue;
    for (const m of res.value) {
      const key = `${m.type}:${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(m);
    }
  }
  return merged;
}

async function loadDiscoverCatalog() {
  if (state.addons.length === 0) await loadAddons();

  const status = $('#discoverStatus');
  const rowsEl = $('#discoverRows');
  const gridEl = $('#discoverGrid');
  const search = $('#discoverSearch').value.trim();
  const genre = $('#genreSelect').value;

  status.textContent = 'Loading catalog...';
  status.classList.remove('hidden');

  try {
    // 1. Specific add-on catalog selected in dropdown
    if (state.discoverAddonId && state.discoverCatalogId) {
      const items = await fetchCatalogItems(
        state.discoverCatalogType || 'movie',
        state.discoverCatalogId,
        search,
        state.discoverAddonId
      );
      state.catalogCache = items;
      updateGenreOptions(items);
      const filtered = items.filter((m) => !genre || (m.genres || []).includes(genre));

      if (!search && !genre && filtered.length > 0) {
        state.heroItems = filtered.slice(0, 5);
        renderHero(0);
        clearInterval(state.heroTimer);
        state.heroTimer = setInterval(() => renderHero(state.heroIndex + 1), 8000);
      }

      if (filtered.length === 0) {
        status.textContent = 'No items found in this add-on catalog.';
        rowsEl.innerHTML = '';
        gridEl.innerHTML = '';
        return;
      }

      status.classList.add('hidden');
      rowsEl.classList.add('hidden');
      gridEl.classList.remove('hidden');
      gridEl.innerHTML = '';
      filtered.forEach((m) => gridEl.appendChild(createPosterCard(m)));
      return;
    }

    // 2. Global search across ALL installed add-on catalogs (all types)
    if (search) {
      const results = await searchAllAddonCatalogs(search);
      state.catalogCache = results;
      updateGenreOptions(results);
      const filtered = results.filter((m) => !genre || (m.genres || []).includes(genre));
      if (filtered.length === 0) {
        status.textContent = 'No items found across installed add-ons.';
        rowsEl.innerHTML = '';
        gridEl.innerHTML = '';
        return;
      }
      status.classList.add('hidden');
      rowsEl.classList.add('hidden');
      gridEl.classList.remove('hidden');
      gridEl.innerHTML = '';
      filtered.forEach((m) => gridEl.appendChild(createPosterCard(m)));
      return;
    }

    // 3. Default Discover home: Movies, TV Shows, plus any custom add-on catalogs
    const [movies, series] = await Promise.all([
      state.discoverType === 'series' ? Promise.resolve([]) : fetchCatalogItems('movie', 'top', ''),
      state.discoverType === 'movie' ? Promise.resolve([]) : fetchCatalogItems('series', 'top', '')
    ]);

    const extraCatalogs = [];
    if (state.discoverType === 'all') {
      state.addons
        .filter((a) => a.enabled && a.id !== 'com.linvo.cinemeta' && a.resources.includes('catalog'))
        .forEach((a) => {
          (a.catalogs || []).slice(0, 2).forEach((c) => {
            extraCatalogs.push({ addonId: a.id, addonName: a.name, catalogId: c.id, type: c.type, title: `${c.name || c.id} (${a.name})` });
          });
        });
    }
    const extraResults = await Promise.allSettled(
      extraCatalogs.slice(0, 6).map((c) => fetchCatalogItems(c.type, c.catalogId, '', c.addonId))
    );
    const extraItems = [];
    const extraSections = [];
    extraResults.forEach((res, idx) => {
      if (res.status === 'fulfilled' && res.value.length > 0) {
        extraItems.push(...res.value);
        extraSections.push({ title: extraCatalogs[idx].title, items: res.value });
      }
    });

    const combined = [...movies, ...series, ...extraItems];
    state.catalogCache = combined;
    updateGenreOptions(combined);

    const filterFn = (m) => !genre || (m.genres || []).includes(genre);
    const filteredMovies = movies.filter(filterFn);
    const filteredSeries = series.filter(filterFn);
    const trending = [];
    const maxLen = Math.max(filteredMovies.length, filteredSeries.length);
    for (let i = 0; i < maxLen; i++) {
      if (filteredMovies[i]) trending.push(filteredMovies[i]);
      if (filteredSeries[i]) trending.push(filteredSeries[i]);
    }
    if (trending.length === 0) trending.push(...extraItems.filter(filterFn));

    if (!genre && trending.length > 0) {
      state.heroItems = trending.slice(0, 5);
      renderHero(0);
      clearInterval(state.heroTimer);
      state.heroTimer = setInterval(() => renderHero(state.heroIndex + 1), 8000);
    }

    if (trending.length === 0) {
      status.textContent = 'No items found. Try another search or genre.';
      rowsEl.innerHTML = '';
      gridEl.innerHTML = '';
      return;
    }

    status.classList.add('hidden');

    if (genre || state.discoverType !== 'all') {
      rowsEl.classList.add('hidden');
      gridEl.classList.remove('hidden');
      gridEl.innerHTML = '';
      trending.forEach((m) => gridEl.appendChild(createPosterCard(m)));
    } else {
      gridEl.classList.add('hidden');
      rowsEl.classList.remove('hidden');
      rowsEl.innerHTML = '';
      if (state.myList.length > 0) {
        const mySec = renderRowSection('My List', state.myList);
        if (mySec) rowsEl.appendChild(mySec);
      }
      const trendSec = renderRowSection('Trending Now', trending.slice(0, 20));
      if (trendSec) rowsEl.appendChild(trendSec);
      const movSec = renderRowSection('Popular Movies', filteredMovies.slice(0, 20));
      if (movSec) rowsEl.appendChild(movSec);
      const serSec = renderRowSection('Popular TV Shows', filteredSeries.slice(0, 20));
      if (serSec) rowsEl.appendChild(serSec);
      extraSections.forEach((secData) => {
        const sec = renderRowSection(secData.title, secData.items.filter(filterFn).slice(0, 20));
        if (sec) rowsEl.appendChild(sec);
      });
    }
  } catch (err) {
    status.textContent = `Error loading catalog: ${err.message}`;
  }
}

function parseStreamInfo(s, index) {
  const raw = `${s.name || ''} ${s.title || ''} ${s.description || ''}`;
  const lower = raw.toLowerCase();
  let quality = 'SD';
  if (lower.includes('2160p') || lower.includes('4k') || lower.includes('uhd')) quality = '4K';
  else if (lower.includes('1080p')) quality = '1080p';
  else if (lower.includes('720p')) quality = '720p';

  let codec = 'Other';
  if (lower.includes('265') || lower.includes('hevc')) codec = 'H.265';
  else if (lower.includes('264') || lower.includes('avc')) codec = 'H.264';
  else if (lower.includes('av1')) codec = 'AV1';

  let source = '';
  if (lower.includes('remux')) source = 'Remux';
  else if (lower.includes('blu-ray') || lower.includes('bluray') || lower.includes('bdrip') || lower.includes('brrip')) source = 'Blu-ray';
  else if (lower.includes('web-dl') || lower.includes('webdl')) source = 'WEB-DL';
  else if (lower.includes('webrip')) source = 'WEBRip';

  let audio = '';
  if (lower.includes('atmos')) audio = 'Atmos';
  else if (lower.includes('7.1')) audio = '7.1';
  else if (lower.includes('5.1')) audio = '5.1';

  const otherLang = /\b(ita|fre|french|ger|german|spa|spanish|rus|russian|hindi|tam|tel|kor|jpn|multi|dual)\b/i.test(raw) && !/\beng\b.*\b(only|sub)\b/i.test(raw);

  const sizeMatch = raw.match(/([\d.]+)\s*(GB|MB)/i);
  const sizeLabel = sizeMatch ? `${sizeMatch[1]} ${sizeMatch[2].toUpperCase()}` : '';
  const sizeBytes = sizeMatch
    ? parseFloat(sizeMatch[1]) * (sizeMatch[2].toUpperCase() === 'GB' ? 1024 : 1)
    : 0;

  const seedMatch = raw.match(/👤\s*(\d+)|seeders?[:\s]+(\d+)/i);
  const seeders = seedMatch ? Number(seedMatch[1] || seedMatch[2] || 0) : 0;

  const qScore = quality === '4K' ? 400 : quality === '1080p' ? 300 : quality === '720p' ? 200 : 100;
  const srcScore = source === 'Remux' ? 80 : source === 'Blu-ray' ? 60 : source === 'WEB-DL' ? 40 : 0;
  const audScore = audio ? 20 : 0;
  const seedScore = Math.min(seeders, 2500) / 10;

  return {
    ...s,
    _idx: index,
    _quality: quality,
    _codec: codec,
    _source: source,
    _audio: audio,
    _otherLang: otherLang,
    _hdr: lower.includes('hdr') || lower.includes('dv') || lower.includes('dolby vision'),
    _remux: source === 'Remux',
    _sizeLabel: sizeLabel,
    _sizeBytes: sizeBytes,
    _seeders: seeders,
    _fast: seeders >= 100,
    _cached: false,
    _baseScore: qScore + srcScore + audScore + seedScore
  };
}

async function openMetaModal(type, id, fallbackMeta) {
  const modal = $('#metaModal');
  const body = $('#modalBody');
  modal.classList.remove('hidden');
  body.innerHTML = '<div style="padding:40px;"><p class="muted">Loading title details & releases...</p></div>';

  let meta = fallbackMeta || { id, type, name: 'Loading...' };
  try {
    const metaResp = await fetch(`/api/discover/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}`);
    if (metaResp.ok) {
      const metaData = await metaResp.json();
      if (metaData.meta) meta = metaData.meta;
    }
  } catch {}

  const videos = Array.isArray(meta.videos) ? meta.videos : [];
  const seasons = Array.from(new Set(videos.map((v) => v.season).filter((s) => s > 0))).sort((a, b) => a - b);
  let selectedSeason = seasons[0] || 1;
  let selectedVideoId = type === 'series' && videos.length > 0
    ? (videos.find((v) => v.season === selectedSeason) || videos[0]).id
    : id;

  const bg = meta.background || meta.poster || '';
  const kindLabel = type === 'series' ? 'TV Show' : 'Movie';
  const year = meta.releaseInfo || meta.year || '';
  const runtime = meta.runtime ? ` · ${meta.runtime}` : '';
  const genresLine = (meta.genres || []).join(' · ');

  body.innerHTML = `
    <div class="modal-hero" style="background-image:url('${bg}')">
      <div class="modal-hero-fade"></div>
      <button id="modalQuickPlay" class="modal-hero-play" title="Play Best Release">▶</button>
    </div>
    <div class="modal-inner">
      <p class="hero-meta-line">${kindLabel}${year ? ' · ' + year : ''}${runtime}</p>
      ${meta.logo ? `<img class="modal-title-logo" src="${meta.logo}" alt="${meta.name || ''}" />` : `<h2 style="font-size:2rem;font-weight:900;margin:6px 0;">${meta.name || 'Title'}</h2>`}
      ${genresLine ? `<p class="muted" style="margin:2px 0 10px;">${genresLine}</p>` : ''}
      <p style="font-size:0.93rem;color:#d6d0df;margin-bottom:14px;">${meta.description || 'No description available.'}</p>

      <div class="hero-ratings" style="margin-bottom:14px;">
        ${meta.imdbRating ? `<span class="rating-chip"><span class="imdb-badge">IMDb</span> ${meta.imdbRating}/10</span>` : ''}
        <button id="modalMyListBtn" class="btn-ghost">${isInMyList(meta.id) ? '✓ In My List' : '+ Add to My List'}</button>
      </div>

      ${seasons.length > 0 ? `
        <div class="releases-toolbar" style="margin-top:14px;">
          <strong>Episodes</strong>
          <select id="seasonSelect" class="select-dark">
            ${seasons.map((s) => `<option value="${s}">Season ${s}</option>`).join('')}
          </select>
        </div>
        <div id="episodeGrid" class="episode-grid"></div>
      ` : ''}

      <div class="modal-tabs">
        <button class="modal-tab active" data-mtab="torrents">Torrents</button>
        <button class="modal-tab" data-mtab="similar">More Like This</button>
      </div>

      <div id="modalTorrentsTab">
        <div id="releasesToolbar" class="releases-toolbar">
          <div class="filter-chip-group" id="qualityFilterGroup"></div>
          <div class="filter-chip-group" id="codecFilterGroup"></div>
          <select id="releaseSortSelect" class="select-dark">
            <option value="best">Sort: Best / Seeders</option>
            <option value="size">Sort: Largest Size</option>
          </select>
        </div>

        <div id="modalStreams" class="streams-list">
          <p class="muted">Fetching streams from installed add-ons...</p>
        </div>
      </div>

      <div id="modalSimilarTab" class="hidden">
        <div id="moreLikeGrid" class="more-like-grid"></div>
      </div>
    </div>
  `;

  body.querySelectorAll('[data-mtab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      body.querySelectorAll('[data-mtab]').forEach((b) => b.classList.remove('active'));
      tabBtn.classList.add('active');
      const isSimilar = tabBtn.dataset.mtab === 'similar';
      $('#modalTorrentsTab').classList.toggle('hidden', isSimilar);
      $('#modalSimilarTab').classList.toggle('hidden', !isSimilar);
    });
  });

  const moreGrid = $('#moreLikeGrid');
  const pool = (state.catalogCache || []).filter((item) => item.id !== meta.id);
  const metaGenres = new Set(meta.genres || []);
  const similar = pool
    .map((item) => {
      const overlap = (item.genres || []).filter((g) => metaGenres.has(g)).length;
      return { item, score: overlap + (item.type === type ? 0.5 : 0) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((x) => x.item);
  if (similar.length === 0) {
    moreGrid.innerHTML = '<p class="muted">Browse Discover first to load related titles.</p>';
  } else {
    similar.forEach((m) => moreGrid.appendChild(createPosterCard(m)));
  }

  $('#modalMyListBtn').addEventListener('click', () => {
    toggleMyList(meta);
    $('#modalMyListBtn').textContent = isInMyList(meta.id) ? '✓ In My List' : '+ Add to My List';
  });

  let parsedStreams = [];
  let qualityFilter = 'All';
  let codecFilter = 'All';

  const launchStream = (s) => {
    modal.classList.add('hidden');
    switchTab('stream');
    state.activeFileIndex = null;
    if (s.infoHash) {
      const trackers = (s.sources || []).filter((x) => x.startsWith('tracker:')).map((x) => x.slice(8));
      const trQuery = trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
      addMagnet(`magnet:?xt=urn:btih:${s.infoHash}&dn=${encodeURIComponent(meta.name || '')}${trQuery}`);
    } else if (s.url && s.url.startsWith('magnet:')) {
      addMagnet(s.url);
    } else if (s.url) {
      $('#playerWorkspace').classList.remove('hidden');
      playUrlInPlayer(s.url, s.title || meta.name, []);
    } else {
      showToast('This release does not contain a playable link or infoHash.');
    }
  };

  function renderStreams() {
    const qGroup = $('#qualityFilterGroup');
    const cGroup = $('#codecFilterGroup');
    const listEl = $('#modalStreams');
    const sortBy = $('#releaseSortSelect').value;

    const qCounts = { All: parsedStreams.length, '4K': 0, '1080p': 0, '720p': 0 };
    const cCounts = { All: parsedStreams.length, 'H.264': 0, 'H.265': 0 };
    parsedStreams.forEach((s) => {
      if (qCounts[s._quality] !== undefined) qCounts[s._quality]++;
      if (cCounts[s._codec] !== undefined) cCounts[s._codec]++;
    });

    qGroup.innerHTML = ['All', '4K', '1080p', '720p'].map((q) =>
      `<button class="chip-btn ${qualityFilter === q ? 'active' : ''}" data-q="${q}">${q} ${qCounts[q]}</button>`
    ).join('');
    cGroup.innerHTML = ['All', 'H.264', 'H.265'].map((c) =>
      `<button class="chip-btn ${codecFilter === c ? 'active' : ''}" data-c="${c}">${c} ${cCounts[c]}</button>`
    ).join('');

    qGroup.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => {
      qualityFilter = b.dataset.q;
      renderStreams();
    }));
    cGroup.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => {
      codecFilter = b.dataset.c;
      renderStreams();
    }));

    let shown = parsedStreams.filter((s) =>
      (qualityFilter === 'All' || s._quality === qualityFilter) &&
      (codecFilter === 'All' || s._codec === codecFilter)
    );

    const scoreOf = (s) => s._baseScore + (s._cached ? 10000 : 0);

    shown.sort((a, b) => {
      if (sortBy === 'size') return b._sizeBytes - a._sizeBytes;
      return scoreOf(b) - scoreOf(a);
    });

    if (shown.length === 0) {
      const streamAddonCount = state.addons.filter((a) => a.enabled && a.resources.includes('stream')).length;
      listEl.innerHTML = streamAddonCount === 0
        ? '<p class="muted">No stream add-ons installed yet. Go to the <strong>Add-ons</strong> tab to install a Stremio stream add-on, or paste a magnet link in the <strong>Stream</strong> tab.</p>'
        : '<p class="muted">No releases match the current filter.</p>';
      return;
    }

    const bestIdx = shown.reduce((best, cur, idx) => (scoreOf(cur) > scoreOf(shown[best]) ? idx : best), 0);

    listEl.innerHTML = '';
    shown.forEach((s, idx) => {
      const isBest = idx === bestIdx;
      const row = document.createElement('div');
      row.className = 'release-row';
      row.innerHTML = `
        <div>
          <div class="release-badges">
            ${isBest ? '<span class="r-badge best">Best</span>' : ''}
            ${s._cached ? '<span class="r-badge instant">⚡ Instant</span>' : (s._fast ? '<span class="r-badge fast">⚡ Fast</span>' : '')}
            <span class="r-badge pink">${s._quality}</span>
            ${s._source ? `<span class="r-badge">${s._source}</span>` : ''}
            ${s._codec !== 'Other' ? `<span class="r-badge">${s._codec}</span>` : ''}
            ${s._audio ? `<span class="r-badge">${s._audio}</span>` : ''}
            ${s._hdr ? '<span class="r-badge">HDR</span>' : ''}
            ${s._otherLang ? '<span class="r-badge warn">Other language</span>' : ''}
          </div>
          <div class="release-title">${s.title || s.description || s.name || 'Release'}</div>
          <div class="release-sub">${s.addonName || 'Add-on'}</div>
        </div>
        <div class="release-right">
          <div class="release-stats">
            ${s._sizeLabel ? `<strong>${s._sizeLabel}</strong>` : ''}
            ${s._seeders ? `<span>📶 ${s._seeders.toLocaleString()} seeders</span>` : ''}
          </div>
          <button class="btn-primary">▶ Stream</button>
        </div>
      `;
      row.querySelector('button').addEventListener('click', () => launchStream(s));
      listEl.appendChild(row);
    });
  }

  async function loadStreamsForId(targetId) {
    $('#modalStreams').innerHTML = '<p class="muted">Fetching releases from add-ons...</p>';
    try {
      const resp = await fetch(`/api/discover/streams/${encodeURIComponent(type)}/${encodeURIComponent(targetId)}`);
      const data = await resp.json();
      parsedStreams = (data.streams || []).map(parseStreamInfo);

      // Check Fastwater or Google Drive instant cache
      const hashes = parsedStreams.map((s) => s.infoHash).filter(Boolean).slice(0, 100);
      if (state.engine === 'drive' && typeof ensureDriveLoaded === 'function') {
        await ensureDriveLoaded();
        parsedStreams.forEach((s) => {
          if (s.infoHash && isHashInDrive(s.infoHash)) s._cached = true;
        });
      } else if (state.fastwaterKey && hashes.length > 0) {
        try {
          const cacheResp = await fwFetch('/cache', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hashes })
          });
          parsedStreams.forEach((s) => {
            if (s.infoHash && cacheResp[s.infoHash]?.cached) s._cached = true;
          });
        } catch {}
      }

      renderStreams();
    } catch {
      $('#modalStreams').innerHTML = '<p class="muted">Could not load streams.</p>';
    }
  }

  function renderEpisodes(seasonNum) {
    const grid = $('#episodeGrid');
    if (!grid) return;
    const eps = videos.filter((v) => v.season === Number(seasonNum));
    grid.innerHTML = '';
    eps.forEach((ep) => {
      const btn = document.createElement('button');
      btn.className = `episode-card ${ep.id === selectedVideoId ? 'active' : ''}`;
      btn.innerHTML = `<div class="file-item-name">E${ep.episode} · ${ep.name || ep.title || 'Episode ' + ep.episode}</div>`;
      btn.addEventListener('click', () => {
        selectedVideoId = ep.id;
        renderEpisodes(seasonNum);
        loadStreamsForId(ep.id);
      });
      grid.appendChild(btn);
    });
  }

  if (seasons.length > 0) {
    renderEpisodes(selectedSeason);
    $('#seasonSelect').addEventListener('change', (e) => {
      selectedSeason = Number(e.target.value);
      const firstEp = videos.find((v) => v.season === selectedSeason);
      if (firstEp) selectedVideoId = firstEp.id;
      renderEpisodes(selectedSeason);
      loadStreamsForId(selectedVideoId);
    });
  }

  $('#releaseSortSelect').addEventListener('change', renderStreams);
  $('#modalQuickPlay').addEventListener('click', () => {
    if (parsedStreams.length > 0) launchStream(parsedStreams[0]);
    else showToast('No streams available yet — install a Stremio stream add-on first.');
  });

  await loadStreamsForId(selectedVideoId);
}

$('#closeModalBtn').addEventListener('click', () => $('#metaModal').classList.add('hidden'));
$('#closeModalBackdrop').addEventListener('click', () => $('#metaModal').classList.add('hidden'));

$$('.pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    $$('.pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    state.discoverType = pill.dataset.type;
    state.discoverAddonId = '';
    state.discoverCatalogId = '';
    state.discoverCatalogType = '';
    populateCatalogSelect();
    loadDiscoverCatalog();
  });
});

$('#genreSelect').addEventListener('change', loadDiscoverCatalog);

$('#catalogSelect').addEventListener('change', (e) => {
  const [addonId, catalogId, type] = (e.target.value || '').split('::');
  state.discoverAddonId = addonId || '';
  state.discoverCatalogId = catalogId || '';
  state.discoverCatalogType = type || '';
  loadDiscoverCatalog();
});

$('#discoverSearchBtn').addEventListener('click', loadDiscoverCatalog);
$('#discoverSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') loadDiscoverCatalog();
});

// -------------------- FASTWATER CLOUD ENGINE (1 Gbps + HLS) --------------------
const FASTWATER_API = 'https://fastwater.app/v1';

async function fwFetch(path, opts = {}) {
  if (!state.fastwaterKey) {
    throw new Error('Paste your Fastwater API key (ak_...) and click Save Key first.');
  }
  const headers = {
    Authorization: `Bearer ${state.fastwaterKey}`,
    ...(opts.headers || {})
  };
  const resp = await fetch(`${FASTWATER_API}${path}`, { ...opts, headers });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Fastwater HTTP ${resp.status}`);
  }
  return data;
}

async function addFastwaterMagnet(magnet) {
  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = 'Adding magnet to Fastwater Cloud...';

  try {
    const transfer = await fwFetch('/transfers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ magnet })
    });
    await trackFastwaterTransfer(transfer.id);
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(err.message);
  }
}

async function uploadFastwaterTorrent(file) {
  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = 'Uploading .torrent to Fastwater Cloud...';

  try {
    const form = new FormData();
    form.append('file', file);
    const transfer = await fwFetch('/transfers', { method: 'POST', body: form });
    await trackFastwaterTransfer(transfer.id);
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(err.message);
  }
}

async function trackFastwaterTransfer(transferId) {
  state.fastwaterTransferId = transferId;
  clearInterval(state.fastwaterTimer);
  let startedWatchStream = false;

  const poll = async () => {
    try {
      const t = await fwFetch(`/transfers/${encodeURIComponent(transferId)}`);
      if (state.fastwaterTransferId !== transferId) return;
      $('#statDown').textContent = formatSpeed(t.speedBps || 0);
      $('#statUp').textContent = 'Cloud';
      $('#statPeers').textContent = t.outcome === 'hit' ? 'Cached' : (t.status || 'Active');
      $('#statProgress').textContent = `${((t.progress || 0) * 100).toFixed(1)}%`;
      $('#statSize').textContent = formatBytes(t.totalBytes || 0);
      $('#globalSpeed').textContent = formatSpeed(t.speedBps || 0);
      $('#globalTorrents').textContent = '1';

      if (t.status === 'failed' || t.status === 'cancelled') {
        clearInterval(state.fastwaterTimer);
        $('#playerOverlay').classList.add('hidden');
        return showToast(t.error || `Transfer ${t.status}`);
      }

      if (t.status === 'completed' || (Array.isArray(t.fileIds) && t.fileIds.length > 0 && t.progress >= 1)) {
        clearInterval(state.fastwaterTimer);
        const filesResp = await fwFetch(`/files?transferId=${encodeURIComponent(transferId)}&limit=100`);
        if (state.fastwaterTransferId !== transferId) return;
        const files = filesResp.data || [];
        renderFastwaterFiles(files);
        const videoFile = files.find((f) => f.type === 'video') || files[0];
        if (videoFile) await playFastwaterFile(videoFile);
        return;
      }

      $('#overlayText').textContent = `Fastwater downloading (${((t.progress || 0) * 100).toFixed(1)}% • ${formatSpeed(t.speedBps || 0)})...`;

      if (!startedWatchStream) {
        try {
          const w = await fwFetch(`/transfers/${encodeURIComponent(transferId)}/watch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: 'pinkstream-web', hevc: 'main10' })
          });
          if (state.fastwaterTransferId === transferId && w?.hls?.url) {
            startedWatchStream = true;
            playUrlInPlayer(w.hls.url, t.name || 'Fastwater Live Stream', []);
          }
        } catch {}
      }
    } catch (err) {
      clearInterval(state.fastwaterTimer);
      $('#playerOverlay').classList.add('hidden');
      showToast(err.message);
    }
  };

  state.fastwaterTimer = setInterval(poll, 2000);
  await poll();
}

function renderFastwaterFiles(files) {
  const list = $('#fileList');
  list.innerHTML = '';
  if (!files || files.length === 0) {
    list.innerHTML = '<li class="file-item"><div class="file-item-name">No files found</div></li>';
    return;
  }
  files.forEach((f) => {
    const li = document.createElement('li');
    li.className = 'file-item';
    li.innerHTML = `
      <div class="file-item-name">${f.name}</div>
      <div class="file-item-meta">
        <span>${(f.type || 'file').toUpperCase()}</span>
        <span>${formatBytes(f.sizeBytes || 0)}</span>
      </div>
    `;
    li.addEventListener('click', () => playFastwaterFile(f));
    list.appendChild(li);
  });
}

async function playFastwaterFile(file) {
  $('#playerWorkspace').classList.remove('hidden');
  $('#playerOverlay').classList.remove('hidden');
  $('#overlayText').textContent = `Loading ${file.name} from Fastwater...`;

  try {
    const pb = await fwFetch(`/files/${encodeURIComponent(file.id)}/playback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: 'pinkstream-web', deviceLabel: 'PinkStream Web', hevc: 'main10' })
    });

    // Prefer direct signed CDN Range URL (pb.url) when playable for fastest buffering & seeking
    const streamUrl = (pb?.playable && pb?.url) ? pb.url : (pb?.hls?.url || pb?.url);
    playUrlInPlayer(streamUrl, file.name, pb?.subtitles || [], pb?.url);
  } catch (err) {
    $('#playerOverlay').classList.add('hidden');
    showToast(err.message);
  }
}

function playUrlInPlayer(streamUrl, title, subtitles = [], directUrl = null) {
  const video = $('#videoPlayer');
  Array.from(video.querySelectorAll('track')).forEach((t) => t.remove());

  if (state.hlsInstance) {
    state.hlsInstance.destroy();
    state.hlsInstance = null;
  }

  const isHls = streamUrl.includes('.m3u8');
  if (isHls && window.Hls && Hls.isSupported()) {
    const hls = new Hls({
      maxBufferLength: 45,
      maxMaxBufferLength: 120,
      backBufferLength: 30,
      startFragPrefetch: true,
      lowLatencyMode: false
    });
    hls.on(Hls.Events.ERROR, (_ev, data) => {
      if (data.fatal && directUrl) {
        hls.destroy();
        video.src = directUrl;
        video.play().catch(() => {});
      }
    });
    hls.loadSource(streamUrl);
    hls.attachMedia(video);
    state.hlsInstance = hls;
  } else {
    video.src = streamUrl;
  }

  (subtitles || []).forEach((sub, idx) => {
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = sub.label || sub.language || `Sub ${idx + 1}`;
    track.src = sub.url;
    if (sub.default || idx === 0) track.default = true;
    video.appendChild(track);
  });

  const bestLink = directUrl || streamUrl;
  $('#nowPlayingTitle').textContent = title;
  const qBadge = $('#qualityBadge');
  qBadge.textContent = detectQualityLabel(title);
  qBadge.classList.remove('hidden');

  $('#copyStreamBtn').onclick = () => {
    navigator.clipboard.writeText(bestLink);
    showToast('Stream URL copied!');
  };
  $('#openIinaBtn').href = `iina://weblink?url=${encodeURIComponent(bestLink)}`;
  $('#openVlcBtn').href = `vlc://${bestLink}`;
  $('#downloadFileBtn').href = bestLink;

  video.oncanplay = () => $('#playerOverlay').classList.add('hidden');
  video.play().catch(() => {});
}

async function loadFastwaterFiles() {
  try {
    const resp = await fwFetch('/files?limit=50&sort=newest');
    const files = (resp.data || []).filter((f) => f.type === 'video' || f.type === 'audio');
    $('#playerWorkspace').classList.remove('hidden');
    renderFastwaterFiles(files);
    if (files.length > 0) {
      await playFastwaterFile(files[0]);
    } else {
      showToast('No media files in your Fastwater library yet.');
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function saveSettingsToServer(patch) {
  try {
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
  } catch {}
}

async function loadSettingsFromServer() {
  try {
    const resp = await fetch('/api/settings');
    if (!resp.ok) return;
    const s = await resp.json();
    if (s.fastwaterKey && !state.fastwaterKey) {
      state.fastwaterKey = s.fastwaterKey;
      localStorage.setItem('pinkstream_key', s.fastwaterKey);
      $('#fastwaterKeyInput').value = s.fastwaterKey;
    }
    if (s.engine) {
      state.engine = s.engine;
      localStorage.setItem('pinkstream_engine', s.engine);
      $('#engineSelect').value = s.engine;
    }
    if (s.colabWorkerUrl && !state.colabWorkerUrl) {
      state.colabWorkerUrl = s.colabWorkerUrl;
      localStorage.setItem('pinkstream_colab_url', s.colabWorkerUrl);
      if ($('#colabWorkerInput')) $('#colabWorkerInput').value = s.colabWorkerUrl;
    }
  } catch {}
}

$('#engineSelect').value = state.engine;
$('#fastwaterKeyInput').value = state.fastwaterKey;
if ($('#colabWorkerInput')) $('#colabWorkerInput').value = state.colabWorkerUrl;

$('#saveColabWorkerBtn')?.addEventListener('click', async () => {
  const url = ($('#colabWorkerInput')?.value || '').trim().replace(/\/+$/, '');
  state.colabWorkerUrl = url;
  localStorage.setItem('pinkstream_colab_url', url);
  await saveSettingsToServer({ colabWorkerUrl: url });
  showToast(url ? 'Cloud Worker URL saved!' : 'Cloud Worker URL cleared.');
});

$('#engineSelect').addEventListener('change', (e) => {
  state.engine = e.target.value;
  localStorage.setItem('pinkstream_engine', state.engine);
  saveSettingsToServer({ engine: state.engine });
  clearInterval(state.fastwaterTimer);
  state.fastwaterTransferId = null;
  updateDrivePanel();
  showToast('Switched to ' + e.target.selectedOptions[0].textContent);
});

$('#fastwaterKeyInput').addEventListener('input', (e) => {
  const key = e.target.value.trim();
  state.fastwaterKey = key;
  localStorage.setItem('pinkstream_key', key);
  saveSettingsToServer({ fastwaterKey: key });
});

$('#saveFastwaterKeyBtn').addEventListener('click', async () => {
  const key = $('#fastwaterKeyInput').value.trim();
  state.fastwaterKey = key;
  localStorage.setItem('pinkstream_key', key);
  await saveSettingsToServer({ fastwaterKey: key });
  showToast(key ? 'Fastwater API key saved permanently!' : 'Fastwater API key cleared.');
});

$('#loadFastwaterFilesBtn').addEventListener('click', loadFastwaterFiles);

// Init
window.addEventListener('DOMContentLoaded', async () => { await loadSettingsFromServer(); updateDrivePanel(); });
loadAddons();
refreshTorrents();
state.pollTimer = setInterval(refreshTorrents, 1500);
