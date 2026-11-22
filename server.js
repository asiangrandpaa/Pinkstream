import express from 'express';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { registerDriveRoutes } from './drive.js';
import { registerHlsRoutes } from './hls.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3333;
const ARIA2_RPC_URL = process.env.ARIA2_RPC_URL || 'http://127.0.0.1:6800/jsonrpc';
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || path.join(os.tmpdir(), 'pinkstream-cache');
const DATA_DIR = path.join(__dirname, 'data');
const ADDONS_FILE = path.join(DATA_DIR, 'addons.json');

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const DEFAULT_ADDONS = [
  {
    id: 'com.linvo.cinemeta',
    name: 'Cinemeta',
    version: '3.0.13',
    description: 'Official Stremio catalog & metadata provider for movies and series.',
    manifestUrl: 'https://v3-cinemeta.strem.io/manifest.json',
    baseUrl: 'https://v3-cinemeta.strem.io',
    enabled: true,
    resources: ['catalog', 'meta'],
    types: ['movie', 'series'],
    catalogs: [
      { type: 'movie', id: 'top', name: 'Popular Movies' },
      { type: 'series', id: 'top', name: 'Popular Series' }
    ]
  }
];

function loadAddons() {
  try {
    if (!fs.existsSync(ADDONS_FILE)) {
      fs.writeFileSync(ADDONS_FILE, JSON.stringify(DEFAULT_ADDONS, null, 2));
      return DEFAULT_ADDONS;
    }
    const raw = fs.readFileSync(ADDONS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : DEFAULT_ADDONS;
  } catch {
    return DEFAULT_ADDONS;
  }
}

function saveAddons(addons) {
  fs.writeFileSync(ADDONS_FILE, JSON.stringify(addons, null, 2));
}

const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.moeking.me:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'http://tracker.opentrackr.org:1337/announce'
];

let rpcId = 1;
async function aria2Call(method, params = []) {
  const resp = await fetch(ARIA2_RPC_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: String(rpcId++), method, params })
  });
  const data = await resp.json();
  if (data.error) throw new Error(data.error.message || `aria2 error in ${method}`);
  return data.result;
}

const STATUS_KEYS = [
  'gid', 'status', 'totalLength', 'completedLength', 'uploadLength',
  'downloadSpeed', 'uploadSpeed', 'infoHash', 'connections', 'numSeeders',
  'bittorrent', 'files', 'followedBy', 'errorMessage'
];

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ts']);
const AUDIO_EXTS = new Set(['.mp3', '.flac', '.aac', '.ogg', '.wav', '.m4a']);
const SUB_EXTS = new Set(['.srt', '.vtt']);

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const map = {
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
    '.mkv': 'video/x-matroska', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
    '.ts': 'video/mp2t', '.mp3': 'audio/mpeg', '.flac': 'audio/flac',
    '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
    '.m4a': 'audio/mp4', '.vtt': 'text/vtt', '.srt': 'text/plain'
  };
  return map[ext] || 'application/octet-stream';
}

function classifyFile(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (SUB_EXTS.has(ext)) return 'subtitle';
  return 'other';
}

function formatAriaTorrent(item) {
  const hash = (item.infoHash || item.gid || '').toLowerCase();
  const rawFiles = Array.isArray(item.files) ? item.files : [];
  const isMetadata = rawFiles.length === 1 && String(rawFiles[0].path || '').startsWith('[METADATA]');
  const ready = !isMetadata && rawFiles.length > 0 && Number(item.totalLength || 0) > 0;

  const files = ready
    ? rawFiles.map((f, index) => {
        const name = path.basename(f.path || `file_${index}`);
        const length = Number(f.length || 0);
        const downloaded = Number(f.completedLength || 0);
        return {
          index, name, path: f.path, length, downloaded,
          progress: length > 0 ? Number((downloaded / length).toFixed(4)) : 0,
          kind: classifyFile(name), mime: getMimeType(name),
          streamUrl: `/api/stream/${hash}/${index}`,
          downloadUrl: `/api/stream/${hash}/${index}?download=1`
        };
      })
    : [];

  const totalLength = Number(item.totalLength || 0);
  const completedLength = Number(item.completedLength || 0);
  const name = item.bittorrent?.info?.name || (ready && files[0]?.name) || 'Resolving metadata...';

  return {
    gid: item.gid, infoHash: hash, name,
    magnetURI: `magnet:?xt=urn:btih:${hash}`, ready,
    progress: totalLength > 0 ? Number((completedLength / totalLength).toFixed(4)) : 0,
    downloadSpeed: Number(item.downloadSpeed || 0),
    uploadSpeed: Number(item.uploadSpeed || 0),
    numPeers: Number(item.connections || item.numSeeders || 0),
    downloaded: completedLength, uploaded: Number(item.uploadLength || 0),
    length: totalLength, timeRemaining: null, files
  };
}

let cachedTorrents = [];
async function listAriaTorrents() {
  try {
    const [active, waiting, stopped] = await Promise.all([
      aria2Call('aria2.tellActive', [STATUS_KEYS]),
      aria2Call('aria2.tellWaiting', [0, 50, STATUS_KEYS]),
      aria2Call('aria2.tellStopped', [0, 50, STATUS_KEYS])
    ]);
    const all = [...(active || []), ...(waiting || []), ...(stopped || [])];
    const filtered = all.filter((it) => !(Array.isArray(it.followedBy) && it.followedBy.length > 0));
    const seen = new Set();
    const formatted = [];
    for (const item of filtered) {
      const summary = formatAriaTorrent(item);
      if (!summary.infoHash || seen.has(summary.infoHash)) continue;
      seen.add(summary.infoHash);
      formatted.push(summary);
    }
    cachedTorrents = formatted;
    return formatted;
  } catch {
    return cachedTorrents;
  }
}

async function findAriaTorrentByHash(hash) {
  const list = await listAriaTorrents();
  return list.find((t) => t.infoHash.toLowerCase() === hash.toLowerCase()) || null;
}

const clientShim = { get torrents() { return cachedTorrents; } };

const app = express();
app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

function srtToVtt(srtText) {
  const normalized = srtText.replace(/\r+/g, '').trim();
  const vttBody = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${vttBody}\n`;
}

app.get('/api/health', async (_req, res) => {
  try {
    const stat = await aria2Call('aria2.getGlobalStat');
    res.json({
      ok: true, engine: 'aria2c',
      activeTorrents: Number(stat.numActive || 0),
      downloadSpeed: Number(stat.downloadSpeed || 0),
      uploadSpeed: Number(stat.uploadSpeed || 0)
    });
  } catch (err) {
    res.status(503).json({ ok: false, engine: 'aria2c', error: err.message });
  }
});

app.get('/api/torrents', async (_req, res) => {
  res.json({ torrents: await listAriaTorrents() });
});

app.post('/api/torrents/add', async (req, res) => {
  try {
    const { magnet, infoHash, trackers } = req.body || {};
    let source = (magnet || '').trim();
    if (!source && infoHash) {
      const cleanHash = String(infoHash).trim();
      const trParams = Array.isArray(trackers)
        ? trackers.filter((t) => typeof t === 'string' && (t.startsWith('http') || t.startsWith('udp') || t.startsWith('wss'))).map((t) => `&tr=${encodeURIComponent(t)}`).join('')
        : '';
      source = `magnet:?xt=urn:btih:${cleanHash}${trParams}`;
    }
    if (!source) return res.status(400).json({ error: 'Provide a magnet link or infoHash.' });

    const match = source.match(/btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/i);
    if (match) {
      const existing = await findAriaTorrentByHash(match[1]);
      if (existing) return res.json({ torrent: existing });
    }

    const gid = await aria2Call('aria2.addUri', [[source], {
      dir: DOWNLOAD_DIR, 'bt-prioritize-piece': 'head=10M,tail=2M',
      'bt-tracker': DEFAULT_TRACKERS.join(','), 'file-allocation': 'none'
    }]);

    const deadline = Date.now() + 4000;
    let found = null;
    while (Date.now() < deadline) {
      const list = await listAriaTorrents();
      found = list.find((t) => t.gid === gid || (match && t.infoHash === match[1].toLowerCase()));
      if (found && found.ready) break;
      await new Promise((r) => setTimeout(r, 350));
    }

    const torrents = await listAriaTorrents();
    res.json({
      torrent: found || torrents[0] || {
        gid, infoHash: match ? match[1].toLowerCase() : gid, name: 'Resolving metadata...',
        ready: false, progress: 0, downloadSpeed: 0, uploadSpeed: 0, numPeers: 0, length: 0, files: []
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to add magnet to aria2.' });
  }
});

app.post('/api/torrents/upload', upload.single('torrent'), async (req, res) => {
  try {
    if (!req.file?.buffer) return res.status(400).json({ error: 'Missing .torrent file upload.' });
    const gid = await aria2Call('aria2.addTorrent', [req.file.buffer.toString('base64'), [], {
      dir: DOWNLOAD_DIR, 'bt-prioritize-piece': 'head=10M,tail=2M',
      'bt-tracker': DEFAULT_TRACKERS.join(','), 'file-allocation': 'none'
    }]);
    await new Promise((r) => setTimeout(r, 600));
    const torrents = await listAriaTorrents();
    res.json({ torrent: torrents.find((t) => t.gid === gid) || torrents[0] });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to add .torrent to aria2.' });
  }
});

app.get('/api/torrents/:infoHash', async (req, res) => {
  const torrent = await findAriaTorrentByHash(req.params.infoHash);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found.' });
  res.json({ torrent });
});

app.delete('/api/torrents/:infoHash', async (req, res) => {
  const hash = req.params.infoHash.toLowerCase();
  const torrent = await findAriaTorrentByHash(hash);
  if (!torrent) return res.status(404).json({ error: 'Torrent not found.' });
  try {
    await aria2Call('aria2.forceRemove', [torrent.gid]).catch(() => {});
    await aria2Call('aria2.removeDownloadResult', [torrent.gid]).catch(() => {});
  } catch {}
  res.json({ removed: true, infoHash: hash });
});

app.get('/api/stream/:infoHash/:fileIndex', async (req, res) => {
  const torrent = await findAriaTorrentByHash(req.params.infoHash);
  const idx = Number(req.params.fileIndex);
  if (!torrent || !torrent.ready) return res.status(404).json({ error: 'Torrent not ready or not found.' });
  const file = torrent.files[idx];
  if (!file?.path) return res.status(404).json({ error: 'File index not found.' });

  const deadline = Date.now() + 8000;
  while (!fs.existsSync(file.path) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!fs.existsSync(file.path)) return res.status(503).json({ error: 'Buffering initial pieces, retry shortly.' });

  if (req.query.download === '1') {
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.name)}"`);
  }

  const fileSize = file.length;
  const mime = getMimeType(file.name);
  const range = req.headers.range;
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-store');

  if (!range) {
    res.writeHead(200, { 'Content-Length': fileSize, 'Content-Type': mime });
    const stream = fs.createReadStream(file.path);
    stream.on('error', () => { if (!res.headersSent) res.status(500).end(); });
    req.on('close', () => stream.destroy());
    return stream.pipe(res);
  }

  const parts = range.replace(/bytes=/, '').split('-');
  const start = parseInt(parts[0], 10);
  const end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : Math.min(fileSize - 1, start + 10 * 1024 * 1024 - 1);
  if (Number.isNaN(start) || start >= fileSize || end >= fileSize || start > end) {
    res.setHeader('Content-Range', `bytes */${fileSize}`);
    return res.status(416).end();
  }

  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${fileSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    'Content-Type': mime
  });
  const stream = fs.createReadStream(file.path, { start, end });
  stream.on('error', () => { if (!res.headersSent) res.status(500).end(); });
  req.on('close', () => stream.destroy());
  stream.pipe(res);
});

app.get('/api/subtitles/:infoHash/:fileIndex.vtt', async (req, res) => {
  const torrent = await findAriaTorrentByHash(req.params.infoHash);
  const file = torrent?.files?.[Number(req.params.fileIndex)];
  if (!file?.path || !fs.existsSync(file.path)) return res.status(404).end();
  const raw = fs.readFileSync(file.path, 'utf8');
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.send(file.name.toLowerCase().endsWith('.srt') ? srtToVtt(raw) : raw);
});

function normalizeManifestUrl(inputUrl) {
  let u = String(inputUrl || '').trim();
  if (!u) return '';
  if (u.startsWith('stremio://')) u = 'https://' + u.slice('stremio://'.length);
  if (!u.endsWith('/manifest.json')) u = u.replace(/\/+$/, '') + '/manifest.json';
  return u;
}

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'PinkStream/1.0' } });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
function loadSettings() {
  try {
    if (!fs.existsSync(SETTINGS_FILE)) return {};
    return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

app.get('/api/settings', (_req, res) => res.json(loadSettings()));

app.post('/api/settings', (req, res) => {
  const current = loadSettings();
  const next = { ...current, ...(req.body || {}) };
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2));
  res.json(next);
});

app.get('/api/addons', (_req, res) => res.json({ addons: loadAddons() }));

app.post('/api/addons', async (req, res) => {
  try {
    const rawInput = String(req.body?.manifestUrl || '').trim();
    if (!rawInput) return res.status(400).json({ error: 'Please provide a Stremio manifest.json or RSS/Atom/JSON feed URL.' });

    const manifestUrl = normalizeManifestUrl(rawInput);
    let manifest = null;
    try {
      const m = await fetchJson(manifestUrl, 8000);
      if (m?.id && m?.name) manifest = m;
    } catch {}

    if (manifest) {
      const baseUrl = manifestUrl.replace(/\/manifest\.json$/, '');
      const resources = (manifest.resources || []).map((r) => (typeof r === 'string' ? r : r.name));
      const entry = {
        id: manifest.id, name: manifest.name, version: manifest.version || '1.0.0',
        description: manifest.description || '', logo: manifest.logo || '', manifestUrl, baseUrl,
        enabled: true, resources, types: manifest.types || [],
        catalogs: Array.isArray(manifest.catalogs) ? manifest.catalogs : []
      };
      const addons = loadAddons();
      const existingIdx = addons.findIndex((a) => a.id === entry.id || a.manifestUrl === entry.manifestUrl);
      if (existingIdx >= 0) addons[existingIdx] = entry; else addons.push(entry);
      saveAddons(addons);
      return res.json({ addon: entry, addons });
    }

    // Auto-create JSON adapter if the URL is an RSS, Atom, or JSON feed
    if (!/^https?:\/\//i.test(rawInput)) {
      return res.status(400).json({ error: 'Invalid URL. Provide a manifest.json or http(s) RSS/Atom/JSON feed URL.' });
    }
    const raw = await fetchText(rawInput);
    const id = 'auto_' + Date.now().toString(36);
    let feedTitle = '';
    if (raw.trim().startsWith('{')) {
      try { feedTitle = JSON.parse(raw).title || ''; } catch {}
    } else {
      feedTitle = matchTag(raw, 'title');
    }
    const name = String(feedTitle || new URL(rawInput).hostname.replace(/^www\./, '')).slice(0, 60);
    const feed = { id, name, feedUrl: rawInput, type: 'movie' };
    const parsed = parseFeedItems(raw, feed);
    if (parsed.length === 0) {
      return res.status(400).json({ error: 'URL is neither a Stremio manifest.json nor a readable RSS/Atom/JSON feed.' });
    }

    const feeds = loadCustomFeeds();
    feeds.push(feed);
    saveCustomFeeds(feeds);

    const baseUrl = `http://127.0.0.1:${PORT}/custom-addon/${id}`;
    const autoManifestUrl = `${baseUrl}/manifest.json`;
    const entry = {
      id: `com.pinkstream.feed.${id}`,
      name,
      version: '1.0.0',
      description: `Auto JSON adapter for ${rawInput}`,
      logo: '',
      manifestUrl: autoManifestUrl,
      baseUrl,
      enabled: true,
      resources: ['catalog', 'meta', 'stream'],
      types: ['movie'],
      catalogs: [{ type: 'movie', id: 'feed', name, extra: [{ name: 'search' }] }]
    };
    const addons = loadAddons();
    addons.push(entry);
    saveAddons(addons);
    res.json({ addon: entry, addons, autoAdapted: true, itemCount: parsed.length });
  } catch (err) {
    res.status(502).json({ error: `Could not load add-on or feed: ${err.message}` });
  }
});

app.patch('/api/addons/:id', (req, res) => {
  const addons = loadAddons();
  const idx = addons.findIndex((a) => a.id === req.params.id);
  if (idx < 0) return res.status(404).json({ error: 'Addon not found.' });
  if (typeof req.body?.enabled === 'boolean') addons[idx].enabled = req.body.enabled;
  saveAddons(addons);
  res.json({ addon: addons[idx], addons });
});

app.delete('/api/addons/:id', (req, res) => {
  const addons = loadAddons().filter((a) => a.id !== req.params.id);
  saveAddons(addons);
  res.json({ addons });
});

app.get('/api/discover/catalog', async (req, res) => {
  try {
    const { addonId, type = 'movie', catalogId = 'top', search = '', genre = '', skip = '' } = req.query;
    const addons = loadAddons().filter((a) => a.enabled);
    const addon = addonId ? addons.find((a) => a.id === addonId) : addons.find((a) => a.resources.includes('catalog') && a.catalogs.some((c) => c.type === type));
    if (!addon) return res.json({ metas: [], addon: null });
    const extras = [];
    if (search) extras.push(`search=${encodeURIComponent(search)}`);
    if (genre) extras.push(`genre=${encodeURIComponent(genre)}`);
    if (skip) extras.push(`skip=${encodeURIComponent(skip)}`);
    const extraPath = extras.length > 0 ? `/${extras.join('&')}` : '';
    const data = await fetchJson(`${addon.baseUrl}/catalog/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}${extraPath}.json`);
    res.json({ metas: data.metas || [], addon: { id: addon.id, name: addon.name } });
  } catch (err) {
    res.status(502).json({ error: err.message, metas: [] });
  }
});

app.get('/api/discover/meta/:type/:id', async (req, res) => {
  const { type, id } = req.params;
  const addons = loadAddons().filter((a) => a.enabled && a.resources.includes('meta'));
  for (const addon of addons) {
    try {
      const data = await fetchJson(`${addon.baseUrl}/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`);
      if (data?.meta) return res.json({ meta: data.meta, addon: addon.name });
    } catch {}
  }
  res.status(404).json({ error: 'Metadata not found across enabled addons.' });
});

app.get('/api/discover/streams/:type/:id', async (req, res) => {
  const { type, id } = req.params;
  const addons = loadAddons().filter((a) => a.enabled && a.resources.includes('stream'));
  const results = await Promise.allSettled(
    addons.map(async (addon) => {
      const data = await fetchJson(`${addon.baseUrl}/stream/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`, 15000);
      return (Array.isArray(data?.streams) ? data.streams : []).map((s) => ({ ...s, addonId: addon.id, addonName: addon.name }));
    })
  );
  const aggregated = [];
  for (const r of results) if (r.status === 'fulfilled') aggregated.push(...r.value);
  res.json({ streams: aggregated });
});

const CUSTOM_FEEDS_FILE = path.join(DATA_DIR, 'custom-feeds.json');

function loadCustomFeeds() {
  try {
    if (!fs.existsSync(CUSTOM_FEEDS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(CUSTOM_FEEDS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCustomFeeds(feeds) {
  fs.writeFileSync(CUSTOM_FEEDS_FILE, JSON.stringify(feeds, null, 2));
}

function stripXml(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function matchTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? stripXml(m[1]) : '';
}

function parseFeedItems(rawText, feed) {
  const trimmed = String(rawText || '').trim();
  const items = [];

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const list = Array.isArray(parsed) ? parsed : (parsed.metas || parsed.items || parsed.entries || []);
    list.forEach((entry, idx) => {
      const title = entry.name || entry.title || `Item ${idx + 1}`;
      const streamUrl = entry.url || entry.enclosure?.url || entry.attachments?.[0]?.url || '';
      const infoHash = entry.infoHash || (streamUrl.match(/btih:([a-f0-9]{40})/i)?.[1] || '').toLowerCase();
      items.push({
        id: String(entry.id || `feed_${feed.id}_${idx}`),
        type: entry.type || feed.type || 'movie',
        name: title,
        poster: entry.poster || entry.image || entry.thumbnail || '',
        description: stripXml(entry.description || entry.content_text || entry.summary || ''),
        releaseInfo: entry.releaseInfo || entry.year || (entry.date_published ? String(entry.date_published).slice(0, 4) : ''),
        streamUrl,
        infoHash
      });
    });
    return items;
  }

  const blocks = trimmed.match(/<(?:[a-z0-9_-]+:)?(item|entry)\b[\s\S]*?<\/(?:[a-z0-9_-]+:)?\1>/gi) || [];
  blocks.forEach((block, idx) => {
    const title = matchTag(block, 'title') || `Item ${idx + 1}`;
    const desc = matchTag(block, 'description') || matchTag(block, 'summary') || matchTag(block, 'content');
    const pub = matchTag(block, 'pubDate') || matchTag(block, 'updated') || matchTag(block, 'published');
    const yearMatch = pub.match(/\b(19|20)\d{2}\b/);

    const encMatch = block.match(/<(?:enclosure|media:content)[^>]+url=["']([^"']+)["']/i);
    const linkAttr = block.match(/<link[^>]+href=["']([^"']+)["']/i);
    const linkTag = matchTag(block, 'link');
    const magnetMatch = block.match(/magnet:\?xt=urn:btih:[^"'<\s]+/i);
    const hashTag = matchTag(block, 'infoHash') || matchTag(block, 'torrent:infoHash');
    const streamUrl = magnetMatch?.[0] || encMatch?.[1] || linkAttr?.[1] || linkTag || '';
    const infoHash = (hashTag || streamUrl.match(/btih:([a-f0-9]{40})/i)?.[1] || '').toLowerCase();

    const thumbMatch = block.match(/<(?:media:thumbnail|itunes:image)[^>]+(?:url|href)=["']([^"']+)["']/i)
      || block.match(/<img[^>]+src=["']([^"']+)["']/i);

    items.push({
      id: `feed_${feed.id}_${idx}`,
      type: feed.type || 'movie',
      name: title,
      poster: thumbMatch?.[1] || '',
      description: desc,
      releaseInfo: yearMatch ? yearMatch[0] : '',
      streamUrl,
      infoHash
    });
  });

  return items;
}

async function fetchText(url, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, application/json, */*;q=0.8'
      }
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/custom-addons', async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const feedUrl = String(req.body?.feedUrl || '').trim();
    const type = String(req.body?.type || 'movie').trim() || 'movie';
    if (!name || !/^https?:\/\//i.test(feedUrl)) {
      return res.status(400).json({ error: 'Provide a valid name and http(s) RSS/Atom/JSON feed URL.' });
    }
    const raw = await fetchText(feedUrl);
    const id = 'custom_' + name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) + '_' + Date.now().toString(36);
    const feed = { id, name, feedUrl, type };
    const parsed = parseFeedItems(raw, feed);
    if (parsed.length === 0) {
      return res.status(400).json({ error: 'No items found in that RSS/Atom/JSON feed.' });
    }

    const feeds = loadCustomFeeds();
    feeds.push(feed);
    saveCustomFeeds(feeds);

    const baseUrl = `http://127.0.0.1:${PORT}/custom-addon/${id}`;
    const manifestUrl = `${baseUrl}/manifest.json`;
    const entry = {
      id: `com.pinkstream.feed.${id}`,
      name,
      version: '1.0.0',
      description: `Custom feed: ${feedUrl}`,
      logo: '',
      manifestUrl,
      baseUrl,
      enabled: true,
      resources: ['catalog', 'meta', 'stream'],
      types: [type],
      catalogs: [{ type, id: 'feed', name, extra: [{ name: 'search' }] }]
    };
    const addons = loadAddons();
    addons.push(entry);
    saveAddons(addons);
    res.json({ addon: entry, itemCount: parsed.length, manifestUrl });
  } catch (err) {
    res.status(502).json({ error: `Could not create add-on from feed: ${err.message}` });
  }
});

app.get('/custom-addon/:id/manifest.json', (req, res) => {
  const feed = loadCustomFeeds().find((f) => f.id === req.params.id);
  if (!feed) return res.status(404).json({ error: 'Feed not found.' });
  res.json({
    id: `com.pinkstream.feed.${feed.id}`,
    version: '1.0.0',
    name: feed.name,
    description: `Custom feed: ${feed.feedUrl}`,
    resources: ['catalog', 'meta', 'stream'],
    types: [feed.type],
    catalogs: [{ type: feed.type, id: 'feed', name: feed.name, extra: [{ name: 'search' }] }]
  });
});

async function loadFeedItems(feedId) {
  const feed = loadCustomFeeds().find((f) => f.id === feedId);
  if (!feed) return null;
  const raw = await fetchText(feed.feedUrl);
  return { feed, items: parseFeedItems(raw, feed) };
}

app.get('/custom-addon/:id/catalog/:type/:catalogId.json', async (req, res) => {
  try {
    const data = await loadFeedItems(req.params.id);
    if (!data) return res.status(404).json({ metas: [] });
    res.json({ metas: data.items });
  } catch {
    res.status(502).json({ metas: [] });
  }
});

app.get('/custom-addon/:id/catalog/:type/:catalogId/:extra.json', async (req, res) => {
  try {
    const data = await loadFeedItems(req.params.id);
    if (!data) return res.status(404).json({ metas: [] });
    const searchMatch = decodeURIComponent(req.params.extra || '').match(/search=([^&]+)/i);
    const q = searchMatch ? searchMatch[1].toLowerCase() : '';
    const metas = q ? data.items.filter((i) => `${i.name} ${i.description}`.toLowerCase().includes(q)) : data.items;
    res.json({ metas });
  } catch {
    res.status(502).json({ metas: [] });
  }
});

app.get('/custom-addon/:id/meta/:type/:itemId.json', async (req, res) => {
  try {
    const data = await loadFeedItems(req.params.id);
    const item = data?.items.find((i) => i.id === req.params.itemId);
    if (!item) return res.status(404).json({});
    res.json({ meta: item });
  } catch {
    res.status(502).json({});
  }
});

app.get('/custom-addon/:id/stream/:type/:itemId.json', async (req, res) => {
  try {
    const data = await loadFeedItems(req.params.id);
    const item = data?.items.find((i) => i.id === req.params.itemId);
    if (!item || (!item.streamUrl && !item.infoHash)) return res.json({ streams: [] });
    const stream = item.infoHash
      ? { name: data.feed.name, title: item.name, infoHash: item.infoHash }
      : { name: data.feed.name, title: item.name, url: item.streamUrl };
    res.json({ streams: [stream] });
  } catch {
    res.status(502).json({ streams: [] });
  }
});

registerDriveRoutes(app, { findTorrent: findAriaTorrentByHash, downloadDir: DOWNLOAD_DIR });
registerHlsRoutes(app, { client: clientShim, port: PORT, downloadDir: DOWNLOAD_DIR });

app.listen(PORT, () => {
  console.log(`PinkStream (aria2 C++ engine) running at http://localhost:${PORT}`);
});
