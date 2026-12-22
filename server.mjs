#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setupProxy, resolveImportUrls, sanitizeResolvedGroups, downloadToFile, safeFilename, uniquePath, isSafeRemoteUrl } from './importers.mjs';
import { createAIService } from './ai.mjs';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
const DATA_DIR = process.env.HOLYPLAYER_DATA_DIR
  ? path.resolve(process.env.HOLYPLAYER_DATA_DIR)
  : path.join(APP_ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CACHE_FILE = path.join(DATA_DIR, 'library-cache.json');
const THUMB_DIR = path.join(os.tmpdir(), 'holyplayer-thumbs');
const EXTENSION_DIR = path.join(APP_ROOT, 'extension');
const VERSION = '1.1.7';
const TAG_COLORS = ['#7c9cff', '#f0b45a', '#6ee7b7', '#f472b6', '#c084fc', '#fb7185', '#60a5fa', '#facc15'];
const PORT = Number(process.env.HOLYPLAYER_PORT || 43110);
const NO_OPEN = process.argv.includes('--no-open') || process.env.HOLYPLAYER_NO_OPEN === '1';
const NO_IDLE = process.env.HOLYPLAYER_NO_IDLE === '1';
const HOST_PIPE = process.env.HOLYPLAYER_HOST_PIPE === '1';
const IDLE_TIMEOUT_MS = Math.max(1000, Number(process.env.HOLYPLAYER_IDLE_MS) || 15 * 60 * 1000);
const IDLE_CHECK_MS = Math.max(250, Number(process.env.HOLYPLAYER_IDLE_CHECK_MS) || 60000);
const URL_BASE = 'http://127.0.0.1:' + PORT;
const MAX_DEPTH = 24;
const MAX_JSON_BODY = 2 * 1024 * 1024;
const MAX_THUMB_BODY = 2 * 1024 * 1024;
const MAX_FULL_FINGERPRINT_BYTES = 64 * 1024 * 1024;
const FINGERPRINT_SAMPLE_BYTES = 1024 * 1024;
const THUMB_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const META_VERSION = 4;

setupProxy();

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.avif', '.bmp', '.svg']);
// Formats whose dimensions we can verify cheaply from the file header. A
// failed probe on these almost always means the file is truncated or corrupt.
const IMAGE_PROBE_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.ogg', '.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts']);
const PLAYABLE_VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.ogg']);
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv',
  '$recycle.bin', 'system volume information', 'lost+found', '.cache',
  'appdata', 'windows', 'program files', 'program files (x86)',
  '$windows.~bt', '$windows.~ws', 'recovery', 'perflogs'
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t'
};

const DEFAULT_RANDOM = {
  type: 'all',
  duration: 'any',
  recency: 'random',
  affinity: 'random',
  strength: 0.55,
  likedOnly: false,
  stackMode: 'group'
};

const DEFAULT_SETTINGS = {
  imageDuration: 5,
  hoverDelay: 260,
  autoplay: true,
  muted: false,
  volume: 0.75,
  gridSize: 'medium',
  gridLayout: 'grid',
  theme: 'dark',
  watchFolder: true,
  showBlocked: false,
  privacyMode: false,
  backgroundMode: true,
  dedupeOnImport: true,
  random: { ...DEFAULT_RANDOM },
  ai: {
    enabled: false,
    model: 'siglip2-so400m-patch14-224',
    indexImages: true,
    indexVideos: true
  }
};

function sourceIdFor(p) {
  return 'src_' + shortHash(String(p).toLowerCase());
}

function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || !raw.path.trim()) return null;
  let resolved;
  try { resolved = path.resolve(raw.path.trim()); }
  catch (err) { return null; }
  return {
    id: String(raw.id || sourceIdFor(resolved)),
    path: resolved,
    name: (typeof raw.name === 'string' && raw.name.trim()) ? raw.name.trim().slice(0, 120) : (path.basename(resolved) || resolved),
    enabled: raw.enabled !== false,
    addedAt: Math.max(0, Number(raw.addedAt) || 0),
    lastScanAt: Math.max(0, Number(raw.lastScanAt) || 0),
    itemCount: Math.max(0, Math.floor(Number(raw.itemCount) || 0))
  };
}

function normalizeSources(merged) {
  const raw = Array.isArray(merged.sources) ? merged.sources : [];
  const list = [];
  const seen = new Set();
  for (const value of raw) {
    const source = normalizeSource(value);
    if (!source) continue;
    const key = source.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(source);
  }
  if (!list.length && typeof merged.currentRoot === 'string' && merged.currentRoot.trim()) {
    const legacy = normalizeSource({ path: merged.currentRoot, enabled: true, addedAt: nowMs() });
    if (legacy) list.push(legacy);
  }
  return list;
}

function syncCurrentRoot() {
  const active = state.sources.filter((source) => source.enabled);
  state.currentRoot = active[0] ? active[0].path : null;
}

function sourceByPath(p) {
  const key = String(p || '').toLowerCase();
  return state.sources.find((source) => source.path.toLowerCase() === key) || null;
}

function sourceById(id) {
  return state.sources.find((source) => source.id === id) || null;
}

function sourceSummary(source) {
  const cached = sourceLibraries.get(source.id);
  return {
    ...source,
    itemCount: cached ? cached.items.length : (source.itemCount || 0),
    scannedAt: cached ? cached.scannedAt : (source.lastScanAt || 0),
    watchActive: watchers.has(source.id)
  };
}

function pathIsInside(child, parent) {
  try {
    const rel = path.relative(parent, child);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch (err) {
    return false;
  }
}

function sourceConflict(p, exceptId) {
  for (const source of state.sources) {
    if (exceptId && source.id === exceptId) continue;
    if (source.path.toLowerCase() === p.toLowerCase()) return { kind: 'same', source };
    if (pathIsInside(p, source.path) || pathIsInside(source.path, p)) return { kind: 'nested', source };
  }
  return null;
}

function defaultState() {
  return {
    version: 2,
    sources: [],
    currentRoot: null,
    recentRoots: [],
    likes: {},
    blocks: {},
    settings: { ...DEFAULT_SETTINGS, random: { ...DEFAULT_RANDOM } },
    dissolvedStacks: {},
    splitItems: {},
    stackCovers: {},
    stackNames: {},
    manualGroups: [],
    mediaStats: {},
    mediaHashes: {},
    tags: [],
    itemTags: {},
    trash: [],
    lastPlayedId: null
  };
}

let state = defaultState();
let currentLibrary = null;
let itemById = new Map();
let sourceLibraries = new Map();
let scanPromise = null;
let scanGeneration = 0;
let cacheStale = false;
const watchers = new Map();
const watcherTimers = new Map();
const unwatchableSources = new Set();
let mergeJob = null;
let sseClients = new Set();
let activeRequests = 0;
let lastActivity = Date.now();
// Human-facing activity, ignoring AI status polling. Used to wait for a quiet
// window before waking the GPU for a background index batch.
let lastInteraction = Date.now();
let aiQueueTimer = 0;
let aiQueueRunning = false;
let aiQueueNotBefore = 0;
const AI_QUEUE_IDLE_MS = Math.max(1000, Number(process.env.HOLYPLAYER_AI_QUEUE_IDLE_MS) || 3 * 60 * 1000);
const AI_QUEUE_MIN_WEIGHT = Math.max(1, Number(process.env.HOLYPLAYER_AI_QUEUE_MIN_WEIGHT) || 10);
const AI_QUEUE_BATCH_MAX = 250;
let stateSaveChain = Promise.resolve();

const ai = createAIService({
  appRoot: APP_ROOT,
  dataDir: DATA_DIR,
  getState: () => state,
  getLibrary: () => currentLibrary
});

function shortHash(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 16);
}

function mediaId(absPath) {
  return shortHash(absPath.toLowerCase());
}

function nowMs() { return Date.now(); }

function clip(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function deepMerge(base, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = Array.isArray(base) ? base.slice() : { ...(base || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function normalizeMediaStats(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const stat = {
      plays: Math.max(0, Math.floor(Number(value.plays) || 0)),
      opens: Math.max(0, Math.floor(Number(value.opens) || 0)),
      skips: Math.max(0, Math.floor(Number(value.skips) || 0)),
      lastPlayedAt: Math.max(0, Number(value.lastPlayedAt) || 0),
      lastOpenedAt: Math.max(0, Number(value.lastOpenedAt) || 0),
      lastSkippedAt: Math.max(0, Number(value.lastSkippedAt) || 0)
    };
    if (stat.plays || stat.opens || stat.skips) out[id] = stat;
  }
  return out;
}

function normalizeTagColor(value) {
  const text = String(value || '').trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(text)) return text;
  if (/^#[0-9a-f]{3}$/.test(text)) return '#' + text.slice(1).split('').map((ch) => ch + ch).join('');
  return TAG_COLORS[0];
}

function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  const seenNames = new Set();
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const name = String(value.name || '').trim().replace(/\s+/g, ' ').slice(0, 24);
    if (!name) continue;
    const lower = name.toLowerCase();
    if (seenNames.has(lower)) continue;
    let id = String(value.id || '').trim();
    if (!/^t_[0-9a-f]{8,20}$/.test(id) || seenIds.has(id)) id = 't_' + shortHash(lower + Date.now() + Math.random());
    seenIds.add(id);
    seenNames.add(lower);
    out.push({
      id,
      name,
      color: normalizeTagColor(value.color),
      createdAt: Math.max(0, Number(value.createdAt) || Date.now()),
      autoTrack: value.autoTrack === true
    });
    if (out.length >= 200) break;
  }
  return out;
}

function normalizeItemTags(raw, tags) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const valid = new Set(tags.map((tag) => tag.id));
  for (const [mediaId, value] of Object.entries(raw)) {
    if (!/^[0-9a-f]{8,20}$/.test(mediaId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const next = {};
    for (const [tagId, mode] of Object.entries(value)) {
      if (!valid.has(tagId)) continue;
      if (mode === 'manual' || mode === 'weak') next[tagId] = mode;
    }
    if (Object.keys(next).length) out[mediaId] = next;
  }
  return out;
}

function normalizeMediaHashes(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!/^[0-9a-f]{8,20}$/.test(id) || !value || typeof value !== 'object') continue;
    const hash = String(value.hash || '').toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(hash)) continue;
    out[id] = {
      hash,
      color: normalizeTagColor('#' + String(value.color || '').replace(/^#/, '')).slice(1),
      width: Math.max(0, Math.round(Number(value.width) || 0)),
      height: Math.max(0, Math.round(Number(value.height) || 0)),
      at: Math.max(0, Number(value.at) || Date.now())
    };
  }
  return out;
}

function normalizeState(raw) {
  const base = defaultState();
  const merged = deepMerge(base, raw || {});
  merged.settings = deepMerge({ ...DEFAULT_SETTINGS, random: { ...DEFAULT_RANDOM } }, merged.settings || {});
  merged.settings.random = deepMerge({ ...DEFAULT_RANDOM }, merged.settings.random || {});
  merged.settings.ai = deepMerge({ ...DEFAULT_SETTINGS.ai }, merged.settings.ai || {});
  merged.settings.privacyMode = !!merged.settings.privacyMode;
  merged.settings.dedupeOnImport = merged.settings.dedupeOnImport !== false;
  merged.settings.gridLayout = merged.settings.gridLayout === 'flow' ? 'flow' : 'grid';
  merged.settings.ai.enabled = !!merged.settings.ai.enabled;
  merged.settings.ai.indexImages = merged.settings.ai.indexImages !== false;
  merged.settings.ai.indexVideos = merged.settings.ai.indexVideos !== false;
  if (typeof merged.settings.ai.model !== 'string' || !merged.settings.ai.model.trim()) merged.settings.ai.model = DEFAULT_SETTINGS.ai.model;
  merged.likes = merged.likes && typeof merged.likes === 'object' ? merged.likes : {};
  merged.blocks = merged.blocks && typeof merged.blocks === 'object' ? merged.blocks : {};
  merged.sources = normalizeSources(merged);
  merged.version = 2;
  merged.currentRoot = merged.sources.find((source) => source.enabled)?.path || null;
  const recent = Array.isArray(merged.recentRoots) ? merged.recentRoots.filter((p) => typeof p === 'string') : [];
  merged.recentRoots = [...new Set([...merged.sources.map((source) => source.path), ...recent])].slice(0, 12);
  merged.manualGroups = Array.isArray(merged.manualGroups) ? merged.manualGroups.filter((g) => g && Array.isArray(g.itemIds)) : [];
  merged.dissolvedStacks = merged.dissolvedStacks && typeof merged.dissolvedStacks === 'object' ? merged.dissolvedStacks : {};
  merged.splitItems = merged.splitItems && typeof merged.splitItems === 'object' ? merged.splitItems : {};
  merged.stackCovers = merged.stackCovers && typeof merged.stackCovers === 'object' ? merged.stackCovers : {};
  merged.stackNames = merged.stackNames && typeof merged.stackNames === 'object' && !Array.isArray(merged.stackNames)
    ? Object.fromEntries(Object.entries(merged.stackNames).filter(([id, name]) => typeof id === 'string' && typeof name === 'string' && name.trim()).map(([id, name]) => [id, name.trim().slice(0, 80)]).slice(0, 5000))
    : {};
  merged.mediaStats = normalizeMediaStats(merged.mediaStats);
  merged.mediaHashes = normalizeMediaHashes(merged.mediaHashes);
  merged.tags = normalizeTags(merged.tags);
  merged.itemTags = normalizeItemTags(merged.itemTags, merged.tags);
  merged.trash = Array.isArray(merged.trash)
    ? merged.trash
      .filter((entry) => entry && typeof entry.path === 'string' && entry.path && typeof entry.id === 'string' && entry.id)
      .map((entry) => ({
        id: entry.id,
        path: entry.path,
        name: typeof entry.name === 'string' ? entry.name : path.basename(entry.path),
        size: Number(entry.size) || 0,
        mtimeMs: Number(entry.mtimeMs) || 0,
        kind: entry.kind === 'video' ? 'video' : 'image',
        sourceId: typeof entry.sourceId === 'string' ? entry.sourceId : '',
        addedAt: Number(entry.addedAt) || nowMs()
      }))
      .slice(0, 5000)
    : [];
  return merged;
}

async function atomicWrite(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fsp.writeFile(tmp, data, 'utf8');
  try {
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(file, { force: true }).catch(() => {});
    await fsp.rename(tmp, file);
  }
}

function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  stateSaveChain = stateSaveChain.catch(() => {}).then(() => atomicWrite(STATE_FILE, snapshot));
  return stateSaveChain;
}

async function loadState() {
  try {
    const raw = JSON.parse(await fsp.readFile(STATE_FILE, 'utf8'));
    state = normalizeState(raw);
    if (raw.version !== 2 || !Array.isArray(raw.sources)) await saveState();
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Failed to load state:', err.message);
    state = defaultState();
  }
}

async function loadCache() {
  try {
    const raw = JSON.parse(await fsp.readFile(CACHE_FILE, 'utf8'));
    const entries = Array.isArray(raw.sources)
      ? raw.sources
      : (raw && raw.root && Array.isArray(raw.items) ? [{ path: raw.root, scannedAt: raw.scannedAt, items: raw.items }] : []);
    if (!entries.length) return;
    if (raw.version !== META_VERSION) cacheStale = true;
    for (const entry of entries) {
      if (!entry || typeof entry.path !== 'string' || !Array.isArray(entry.items)) continue;
      const source = sourceByPath(entry.path);
      if (!source) continue;
      const items = entry.items.map((item) => ({ ...item, sourceId: source.id, stackId: null }));
      sourceLibraries.set(source.id, {
        id: source.id,
        path: source.path,
        scannedAt: Math.max(0, Number(entry.scannedAt) || 0),
        items
      });
      source.lastScanAt = Math.max(0, Number(entry.scannedAt) || 0);
      source.itemCount = items.length;
    }
    if (sourceLibraries.size < state.sources.length) cacheStale = true;
    rebuildLibrary();
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Failed to load cache:', err.message);
  }
}

async function saveCache() {
  const sources = [];
  for (const source of state.sources) {
    const lib = sourceLibraries.get(source.id);
    if (!lib) continue;
    sources.push({ id: source.id, path: source.path, scannedAt: lib.scannedAt, items: lib.items.map((item) => ({ ...item, stackId: null })) });
  }
  const payload = JSON.stringify({ version: META_VERSION, savedAt: nowMs(), sources });
  await atomicWrite(CACHE_FILE, payload).catch((err) => console.error('Failed to save cache:', err.message));
}

function getTime(item) {
  // mtime is the media's actual timestamp; birthtime is only the local copy /
  // download time and makes imported files look brand new.
  return item.mtimeMs || item.birthtimeMs || 0;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function dateKeyFromTime(time) {
  const date = new Date(time);
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
}

function parseNameDate(stem) {
  const match = stem.match(/(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[-_. t]?(\d{2})[-_.]?(\d{2})[-_.]?(\d{2})(?:[.,]?(\d{1,3}))?)?/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const time = new Date(year, month - 1, day, Number(match[4] || 0), Number(match[5] || 0), Number(match[6] || 0), Number(match[7] || 0)).getTime();
      return {
        date: year + '-' + pad2(month) + '-' + pad2(day),
        time,
        start: match.index,
        end: match.index + match[0].length
      };
    }
  }
  const unix = stem.match(/(?<!\d)(1\d{12})(?!\d)/);
  if (unix) {
    const time = Number(unix[1]);
    if (time > 1e12 && time < 2e12) {
      return {
        date: dateKeyFromTime(time),
        time,
        start: unix.index,
        end: unix.index + unix[0].length
      };
    }
  }
  return null;
}

function seriesInfo(item) {
  const raw = item.name.replace(/\.[^.]+$/, '').normalize('NFKC').trim();
  const parenSeq = raw.match(/[ _.-]*[\(\[](\d{1,4})[\)\]]$/);
  let stem = raw.toLowerCase();
  stem = stem.replace(/[ _.-]*(?:copy|副本|拷贝)(?:[ _.-]*\d+)?$/i, '');
  stem = stem.replace(/[ _.-]*[\(\[]\d{1,4}[\)\]]$/i, '');
  const token = parseNameDate(stem);
  if (token) stem = stem.slice(0, token.start) + stem.slice(token.end);
  stem = stem.replace(/[ _.-]+$/,'').trim();

  const numberMatch = stem.match(/^(.*?)(\d{1,20})$/);
  let prefix = numberMatch ? numberMatch[1] : stem;
  const seq = numberMatch ? numberMatch[2] : null;
  prefix = prefix.replace(/[ _.-]+/g, '').replace(/^_+/, '').trim();
  if (prefix.length > 48) prefix = prefix.slice(0, 48);
  const seqNum = parenSeq ? Number(parenSeq[1]) : (seq ? Number(seq.slice(-6)) : null);
  const fileTime = getTime(item);
  const time = token ? token.time : fileTime;
  const date = token ? token.date : dateKeyFromTime(fileTime);

  let keyPrefix = prefix;
  if (!keyPrefix) {
    const digits = seq || '';
    keyPrefix = '#' + (digits.length >= 7 ? digits.slice(0, -3) : digits);
  }
  return { prefix, keyPrefix, seq, seqNum, date, time, raw };
}

function aspectOf(item) {
  if (!item.width || !item.height) return 0;
  return item.width / item.height;
}

function aspectMismatch(a, b, limit) {
  if (!a || !b) return false;
  // Treat portrait/landscape rotations of the same shot as the same shape.
  const shapeA = a >= 1 ? a : 1 / a;
  const shapeB = b >= 1 ? b : 1 / b;
  const diff = Math.abs(shapeA - shapeB) / Math.max(shapeA, shapeB);
  return diff > (limit || 0.14);
}

function seriesLabel(prefix, date, first) {
  let name = prefix;
  if (!name) {
    const stem = first.name.replace(/\.[^.]+$/, '').replace(/[ _.-]*[\(\[]\d{1,4}[\)\]]$/i, '');
    const digits = stem.match(/(\d{1,20})$/);
    name = digits ? digits[1] : stem;
  }
  if (name.length > 18) name = name.slice(0, 18);
  const pretty = /^[a-z0-9 _.-]+$/i.test(name) ? name.toUpperCase() : name;
  return pretty + ' · ' + date;
}

// Detect likely sets among files the user picked locally, before anything is
// copied. The user confirms or edits these suggestions in the import dialog.
function detectLocalImportGroups(files) {
  const buckets = new Map();
  for (const file of files) {
    if (!file || !file.path || !file.name) continue;
    const info = seriesInfo({
      name: file.name,
      path: file.path,
      mtimeMs: file.mtimeMs,
      width: null,
      height: null
    });
    const key = String(file.dir || path.dirname(file.path)).toLowerCase() + '\u0000' + info.keyPrefix + '\u0000' + info.date;
    if (!buckets.has(key)) {
      buckets.set(key, { prefix: info.prefix, date: info.date, dir: file.dir || path.dirname(file.path), items: [] });
    }
    buckets.get(key).items.push({ file, info });
  }

  const groups = [];
  for (const bucket of buckets.values()) {
    const list = bucket.items.slice().sort((a, b) => a.info.time - b.info.time || a.file.name.localeCompare(b.file.name));
    let cluster = [];
    const prefixLength = bucket.prefix.length;
    const gapLimit = prefixLength >= 3 ? 30 * 60000 : prefixLength === 2 ? 15 * 60000 : 5 * 60000;

    const flush = () => {
      if (cluster.length < 2) {
        cluster = [];
        return;
      }
      const first = cluster[0];
      const members = cluster.map((entry) => entry.file);
      const times = cluster.map((entry) => Number(entry.file.mtimeMs) || entry.info.time || 0).filter(Boolean);
      const spanMs = times.length ? Math.max(...times) - Math.min(...times) : 0;
      const bits = ['同一文件夹', '文件名相近'];
      if (times.length > 1 && spanMs <= 30 * 60000) bits.push('修改时间接近');
      const seqs = cluster.map((entry) => entry.info.seqNum).filter((value) => value != null);
      if (seqs.length === cluster.length && Math.max(...seqs) - Math.min(...seqs) <= 30) bits.push('编号连续');
      groups.push({
        label: seriesLabel(bucket.prefix, bucket.date, first.file),
        reason: bits.join(' · '),
        paths: members.map((file) => file.path)
      });
      cluster = [];
    };

    for (const entry of list) {
      if (cluster.length) {
        const previous = cluster[cluster.length - 1];
        const gap = Math.abs(entry.info.time - previous.info.time);
        const seqA = entry.info.seqNum;
        const seqB = previous.info.seqNum;
        const sequenceBreak = seqA != null && seqB != null && Math.abs(seqA - seqB) > 30;
        if (gap > gapLimit || sequenceBreak) flush();
      }
      cluster.push(entry);
    }
    flush();
  }

  return groups.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 50);
}

function makeAutoStack(cluster, key, dir, prefix, date) {
  const first = cluster[0];
  const minute = Math.floor(first._seriesTime / 60000);
  const id = 's_' + shortHash(dir + '|' + key + '|' + minute + '|' + first.id);
  const customName = typeof state.stackNames[id] === 'string' ? state.stackNames[id].trim() : '';
  return {
    id,
    auto: true,
    key,
    dir,
    label: customName || seriesLabel(prefix, date, first),
    itemIds: cluster.map((item) => item.id),
    coverId: first.id,
    createdAt: first._seriesTime
  };
}

function applyGroups(items) {
  for (const item of items) {
    item.stackId = null;
    if (!item.dir) item.dir = path.dirname(item.path);
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const assigned = new Set();
  const stackMap = new Map();

  for (const group of state.manualGroups) {
    const ids = [...new Set(group.itemIds)].filter((id) => byId.has(id) && !assigned.has(id));
    if (ids.length < 2) continue;
    const sid = 'm_' + shortHash(ids.slice().sort().join('|'));
    const members = ids.map((id) => byId.get(id));
    const cover = state.stackCovers[sid] && ids.includes(state.stackCovers[sid]) ? state.stackCovers[sid] : ids[0];
    const customName = typeof state.stackNames[sid] === 'string' ? state.stackNames[sid].trim() : '';
    const stack = {
      id: sid,
      auto: false,
      key: 'manual',
      dir: members[0].dir,
      label: customName || ((typeof group.label === 'string' && group.label.trim()) ? group.label.trim().slice(0, 80) : '手动组合'),
      itemIds: ids,
      coverId: cover,
      createdAt: Math.min(...members.map(getTime))
    };
    stackMap.set(sid, stack);
    for (const item of members) {
      item.stackId = sid;
      assigned.add(item.id);
    }
  }

  const buckets = new Map();
  for (const item of items) {
    if (assigned.has(item.id)) continue;
    if (state.splitItems[item.id]) continue;
    const info = seriesInfo(item);
    const key = item.dir + '\u0000' + info.keyPrefix + '\u0000' + info.date;
    if (!buckets.has(key)) {
      buckets.set(key, { prefix: info.prefix, keyPrefix: info.keyPrefix, date: info.date, dir: item.dir, items: [] });
    }
    buckets.get(key).items.push({ item, info });
  }

  for (const [key, bucket] of buckets) {
    const list = bucket.items.slice().sort((a, b) => a.info.time - b.info.time || a.item.name.localeCompare(b.item.name));
    let cluster = [];
    let clusterAspect = 0;
    const prefixLength = bucket.prefix.length;
    const gapLimit = prefixLength >= 3 ? 30 * 60000 : prefixLength === 2 ? 15 * 60000 : 5 * 60000;
    const aspectLimit = prefixLength >= 2 ? 0.35 : 0.15;

    const flush = () => {
      if (cluster.length >= 2) {
        const members = cluster.map((entry) => entry.item);
        const stack = makeAutoStack(members, key, bucket.dir, bucket.prefix, bucket.date);
        if (!state.dissolvedStacks[stack.id]) {
          let cover = stack.coverId;
          if (state.stackCovers[stack.id] && stack.itemIds.includes(state.stackCovers[stack.id])) cover = state.stackCovers[stack.id];
          stack.coverId = cover;
          stackMap.set(stack.id, stack);
          for (const item of members) item.stackId = stack.id;
        }
      }
      cluster = [];
      clusterAspect = 0;
    };

    for (const entry of list) {
      const item = entry.item;
      const aspect = aspectOf(item);
      if (cluster.length) {
        const previous = cluster[cluster.length - 1];
        const gap = Math.abs(entry.info.time - previous.info.time);
        const seqA = entry.info.seqNum;
        const seqB = previous.info.seqNum;
        const sequenceBreak = seqA != null && seqB != null && Math.abs(seqA - seqB) > 30;
        const sequenceNear = seqA != null && seqB != null && Math.abs(seqA - seqB) <= 2;
        if (gap > gapLimit || sequenceBreak || (!sequenceNear && aspectMismatch(clusterAspect, aspect, aspectLimit))) flush();
      }
      item._seriesTime = entry.info.time;
      cluster.push(entry);
      if (!clusterAspect && aspect) clusterAspect = aspect;
    }
    flush();
  }

  // Second pass: exported / hashed filenames such as IMG_7333cc... often share
  // only a short family prefix. Group tight time bursts within the same family
  // so those sets are not left as loose files.
  const fallbackBuckets = new Map();
  for (const item of items) {
    if (item.stackId || state.splitItems[item.id]) continue;
    const info = seriesInfo(item);
    const familyMatch = info.raw.toLowerCase().match(/^([a-z][a-z0-9]{1,12})[ _.-]*\d/);
    if (!familyMatch) continue;
    const family = familyMatch[1];
    const key = item.dir + '\u0000family:' + family + '\u0000' + info.date;
    if (!fallbackBuckets.has(key)) {
      fallbackBuckets.set(key, { family, date: info.date, dir: item.dir, items: [] });
    }
    fallbackBuckets.get(key).items.push({ item, info });
  }

  for (const [key, bucket] of fallbackBuckets) {
    const list = bucket.items.slice().sort((a, b) => a.info.time - b.info.time || a.item.name.localeCompare(b.item.name));
    let cluster = [];
    let clusterAspect = 0;
    const flush = () => {
      if (cluster.length >= 2) {
        const members = cluster.map((entry) => entry.item);
        const stack = makeAutoStack(members, key, bucket.dir, bucket.family, bucket.date);
        if (!state.dissolvedStacks[stack.id]) {
          let cover = stack.coverId;
          if (state.stackCovers[stack.id] && stack.itemIds.includes(state.stackCovers[stack.id])) cover = state.stackCovers[stack.id];
          stack.coverId = cover;
          stackMap.set(stack.id, stack);
          for (const item of members) item.stackId = stack.id;
        }
      }
      cluster = [];
      clusterAspect = 0;
    };
    for (const entry of list) {
      const aspect = aspectOf(entry.item);
      if (cluster.length) {
        const previous = cluster[cluster.length - 1];
        const gap = Math.abs(entry.info.time - previous.info.time);
        if (gap > 10 * 60000 || aspectMismatch(clusterAspect, aspect, 0.35)) flush();
      }
      entry.item._seriesTime = entry.info.time;
      cluster.push(entry);
      if (!clusterAspect && aspect) clusterAspect = aspect;
    }
    flush();
  }

  // Keep stack membership and item.stackId consistent. A stale id must never
  // make an item invisible because its stack no longer contains it.
  const memberIds = new Set();
  for (const stack of stackMap.values()) for (const id of stack.itemIds) memberIds.add(id);
  for (const item of items) {
    if (item.stackId && !memberIds.has(item.id)) item.stackId = null;
    delete item._seriesTime;
  }
  return [...stackMap.values()].sort((a, b) => a.createdAt - b.createdAt);
}

function computeStats(items, stacks) {
  let images = 0;
  let videos = 0;
  let blocked = 0;
  let liked = 0;
  let playable = 0;
  let bytes = 0;
  for (const item of items) {
    if (item.kind === 'image') images += 1;
    else videos += 1;
    if (state.blocks[item.id]) blocked += 1;
    if (state.likes[item.id]) liked += 1;
    if (item.playable !== false) playable += 1;
    bytes += item.size || 0;
  }
  return {
    images,
    videos,
    stacks: stacks.length,
    blocked,
    liked,
    playable,
    bytes
  };
}

function libraryPayload(lib = currentLibrary) {
  if (!lib) return null;
  return { ...lib, sources: state.sources.map(sourceSummary) };
}

function rebuildLibrary() {
  const enabled = state.sources.filter((source) => source.enabled);
  if (!enabled.length) {
    currentLibrary = null;
    itemById = new Map();
    return null;
  }
  const items = [];
  const trashed = new Set((state.trash || []).map((entry) => entry.id));
  for (const source of enabled) {
    const lib = sourceLibraries.get(source.id);
    if (!lib) continue;
    for (const item of lib.items) {
      if (trashed.has(item.id)) continue;
      items.push({ ...item, sourceId: source.id, stackId: null });
    }
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  const stacks = applyGroups(items);
  const scannedAt = Math.max(0, ...enabled.map((source) => sourceLibraries.get(source.id)?.scannedAt || 0));
  currentLibrary = {
    root: enabled.length === 1 ? enabled[0].path : null,
    sources: state.sources.map(sourceSummary),
    scannedAt,
    items,
    stacks,
    stats: computeStats(items, stacks)
  };
  itemById = new Map(items.map((item) => [item.id, item]));
  return currentLibrary;
}

function mediaSourceForPath(filePath) {
  for (const source of state.sources) {
    if (pathIsInside(filePath, source.path)) return source;
  }
  return null;
}

function trashEntryForItem(item) {
  return {
    id: item.id,
    path: item.path,
    name: item.name || path.basename(item.path),
    size: Number(item.size) || 0,
    mtimeMs: Number(item.mtimeMs) || 0,
    kind: item.kind === 'video' ? 'video' : 'image',
    sourceId: item.sourceId || '',
    addedAt: nowMs()
  };
}

function pruneTrashedMediaState(ids) {
  const removed = new Set(ids);
  if (!removed.size) return;
  for (const id of removed) {
    delete state.likes[id];
    delete state.blocks[id];
    delete state.mediaStats[id];
    delete state.itemTags[id];
    delete state.splitItems[id];
    if (state.lastPlayedId === id) state.lastPlayedId = null;
  }
  state.manualGroups = (state.manualGroups || [])
    .map((group) => ({ ...group, itemIds: (group.itemIds || []).filter((id) => !removed.has(id)) }))
    .filter((group) => group.itemIds.length >= 2);
}

function recycleWindowsFiles(paths) {
  return new Promise((resolve) => {
    if (!paths.length) return resolve(new Set());
    const encoded = Buffer.from(JSON.stringify(paths), 'utf8').toString('base64');
    const script = [
      `$raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}'))`,
      '$paths=ConvertFrom-Json $raw',
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      '$failed=@()',
      'foreach($p in @($paths)){ try { if(Test-Path -LiteralPath $p){ [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,[Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,[Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin) } } catch { $failed += $p } }',
      'if($failed.Count -gt 0){ $failed | ForEach-Object { Write-Output $_ }; exit 1 }'
    ].join('; ');
    let output = '';
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true });
    child.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
    child.on('error', () => resolve(new Set(paths)));
    child.on('close', () => {
      const failed = new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
      resolve(failed);
    });
  });
}

async function emptyTrashEntries() {
  const entries = Array.isArray(state.trash) ? state.trash.slice() : [];
  if (!entries.length) return { deleted: 0, failed: 0, trash: [], library: currentLibrary, state: publicState() };
  const safe = [];
  const unsafe = new Set();
  for (const entry of entries) {
    if (!mediaSourceForPath(entry.path)) unsafe.add(entry.path);
    else safe.push(entry);
  }
  const failed = await recycleWindowsFiles(safe.map((entry) => entry.path));
  const removed = [];
  const remaining = [];
  for (const entry of entries) {
    if (unsafe.has(entry.path) || failed.has(entry.path)) {
      remaining.push(entry);
      continue;
    }
    removed.push(entry);
  }
  if (removed.length) {
    const removedIds = new Set(removed.map((entry) => entry.id));
    const removedPaths = new Set(removed.map((entry) => entry.path.toLowerCase()));
    for (const source of state.sources) {
      const lib = sourceLibraries.get(source.id);
      if (!lib) continue;
      lib.items = lib.items.filter((item) => !removedIds.has(item.id) && !removedPaths.has(String(item.path).toLowerCase()));
    }
    state.trash = remaining;
    pruneTrashedMediaState([...removedIds]);
    await saveState();
    rebuildLibrary();
    await saveCache();
    const sourceIds = [...new Set(removed.map((entry) => entry.sourceId).filter(Boolean))];
    if (sourceIds.length) {
      scanAllSources({ sourceIds, force: true }).catch((err) => console.error('Post-trash scan failed:', err.message));
    }
  }
  broadcast({ type: 'trash-update', trash: state.trash, library: currentLibrary, state: publicState() });
  return { deleted: removed.length, failed: remaining.length, trash: state.trash, library: currentLibrary, state: publicState() };
}

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active += 1;
    const job = queue.shift();
    Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
      active -= 1;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

function parseExifOrientation(buffer, offset, length) {
  try {
    const start = offset + 4;
    if (start + 6 > buffer.length) return 0;
    if (buffer.toString('ascii', start, start + 6) !== 'Exif\u0000\u0000') return 0;
    const tiff = start + 6;
    if (tiff + 8 > buffer.length) return 0;
    const little = buffer[tiff] === 0x49;
    const read16 = (p) => little ? buffer.readUInt16LE(p) : buffer.readUInt16BE(p);
    const read32 = (p) => little ? buffer.readUInt32LE(p) : buffer.readUInt32BE(p);
    if (read16(tiff + 2) !== 42) return 0;
    const ifd = tiff + read32(tiff + 4);
    if (ifd + 2 > buffer.length) return 0;
    const count = read16(ifd);
    for (let i = 0; i < count; i += 1) {
      const entry = ifd + 2 + i * 12;
      if (entry + 12 > buffer.length) break;
      if (read16(entry) === 0x0112) return read16(entry + 8);
    }
  } catch (err) {
    return 0;
  }
  return 0;
}

function probeImageBuffer(buffer, ext) {
  try {
    if (ext === '.png') {
      if (buffer.length >= 24 && buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') {
        return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
      }
    }
    if (ext === '.gif') {
      if (buffer.length >= 10 && (buffer.toString('ascii', 0, 6) === 'GIF87a' || buffer.toString('ascii', 0, 6) === 'GIF89a')) {
        return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
      }
    }
    if (ext === '.bmp') {
      if (buffer.length >= 26 && buffer.toString('ascii', 0, 2) === 'BM') {
        return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) };
      }
    }
    if (ext === '.webp') {
      if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
        const chunk = buffer.toString('ascii', 12, 16);
        if (chunk === 'VP8X') {
          return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
        }
        if (chunk === 'VP8 ') {
          if (buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
            return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
          }
        }
      }
    }
    if (ext === '.jpg' || ext === '.jpeg' || ext === '.jfif') {
      if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
      let offset = 2;
      let orientation = 0;
      let width = 0;
      let height = 0;
      while (offset + 4 < buffer.length) {
        if (buffer[offset] !== 0xff) { offset += 1; continue; }
        const marker = buffer[offset + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        if (offset + 4 > buffer.length) break;
        const len = buffer.readUInt16BE(offset + 2);
        if (len < 2 || offset + 2 + len > buffer.length) break;
        if (marker === 0xe1) {
          const o = parseExifOrientation(buffer, offset, len);
          if (o) orientation = o;
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          if (offset + 9 <= buffer.length) {
            height = buffer.readUInt16BE(offset + 5);
            width = buffer.readUInt16BE(offset + 7);
          }
        }
        offset += 2 + len;
      }
      if (width && height) {
        if (orientation >= 5 && orientation <= 8) return { width: height, height: width, orientation };
        return { width, height, orientation };
      }
    }
  } catch (err) {
    return null;
  }
  return null;
}

async function probeImage(file, ext) {
  let handle = null;
  try {
    handle = await fsp.open(file, 'r');
    const buffer = Buffer.alloc(512 * 1024);
    const result = await handle.read(buffer, 0, buffer.length, 0);
    return probeImageBuffer(buffer.subarray(0, result.bytesRead), ext);
  } catch (err) {
    return null;
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

async function readBoxHeader(handle, offset, fileSize) {
  const head = Buffer.alloc(16);
  const result = await handle.read(head, 0, 16, offset);
  if (result.bytesRead < 8) return null;
  let size = head.readUInt32BE(0);
  const type = head.toString('latin1', 4, 8);
  let headerSize = 8;
  if (size === 1) {
    if (result.bytesRead < 16) return null;
    size = Number(head.readBigUInt64BE(8));
    headerSize = 16;
  } else if (size === 0) {
    size = fileSize - offset;
  }
  if (!Number.isFinite(size) || size < headerSize || offset + size > fileSize) return null;
  return { size, type, headerSize, contentStart: offset + headerSize };
}

function eachBox(buffer, start, end, callback) {
  let offset = start;
  let guard = 0;
  while (offset + 8 <= end && guard < 10000) {
    guard += 1;
    let size = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = Number(buffer.readBigUInt64BE(offset + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;
    callback(type, offset + headerSize, offset + size);
    offset += size;
  }
}

const VIDEO_CODEC_OK = new Set(['avc1', 'avc3', 'hvc1', 'hev1', 'av01', 'vp09', 'vp08']);
const AUDIO_CODEC_OK = new Set(['mp4a', 'opus', 'flac']);
const VIDEO_CODEC_LABELS = {
  avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC/H.265', hev1: 'HEVC/H.265',
  av01: 'AV1', vp09: 'VP9', vp08: 'VP8', mp4v: 'MPEG-4', ap4h: 'ProRes',
  apch: 'ProRes', apcn: 'ProRes', encv: '加密视频'
};
const AUDIO_CODEC_LABELS = {
  mp4a: 'AAC', opus: 'Opus', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3',
  alac: 'ALAC', flac: 'FLAC', enca: '加密音频'
};

function parseStsd(buffer, start, end, result) {
  try {
    if (start + 8 > end) return;
    const count = buffer.readUInt32BE(start + 4);
    let offset = start + 8;
    for (let i = 0; i < Math.min(count, 64); i += 1) {
      if (offset + 8 > end) break;
      const size = buffer.readUInt32BE(offset);
      if (size < 8 || offset + size > end) break;
      const format = buffer.toString('latin1', offset + 4, offset + 8);
      if (/^[\x20-\x7e]{4}$/.test(format)) result.codecs.add(format);
      offset += size;
    }
  } catch (err) { /* ignore */ }
}

function parseMoov(buffer) {
  let duration = null;
  let fragmentDuration = null;
  let movieTimescale = 0;
  let width = 0;
  let height = 0;
  const codecs = new Set();

  function scan(start, end) {
    eachBox(buffer, start, end, (type, childStart, childEnd) => {
      if (type === 'mvhd') {
        try {
          const version = buffer[childStart];
          if (version === 1) {
            movieTimescale = buffer.readUInt32BE(childStart + 20);
            const dur = Number(buffer.readBigUInt64BE(childStart + 24));
            if (movieTimescale) duration = dur / movieTimescale;
          } else {
            movieTimescale = buffer.readUInt32BE(childStart + 12);
            const dur = buffer.readUInt32BE(childStart + 16);
            if (movieTimescale) duration = dur / movieTimescale;
          }
        } catch (err) { /* ignore */ }
      } else if (type === 'mehd') {
        try {
          const version = buffer[childStart];
          const dur = version === 1
            ? Number(buffer.readBigUInt64BE(childStart + 4))
            : buffer.readUInt32BE(childStart + 4);
          if (dur > 0) fragmentDuration = dur;
        } catch (err) { /* ignore */ }
      } else if (type === 'tkhd') {
        try {
          const version = buffer[childStart];
          const offset = version === 1 ? 88 : 76;
          if (childStart + offset + 8 <= buffer.length) {
            const w = buffer.readUInt32BE(childStart + offset) / 65536;
            const h = buffer.readUInt32BE(childStart + offset + 4) / 65536;
            if (w > width) width = w;
            if (h > height) height = h;
          }
        } catch (err) { /* ignore */ }
      } else if (type === 'stsd') {
        parseStsd(buffer, childStart, childEnd, { codecs });
      } else if (type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl' || type === 'mvex') {
        scan(childStart, childEnd);
      }
    });
  }

  scan(0, buffer.length);
  if (!duration && fragmentDuration && movieTimescale) duration = fragmentDuration / movieTimescale;
  return { duration, width: width || null, height: height || null, codecs: [...codecs] };
}

function parseSidx(buffer) {
  try {
    if (buffer.length < 24) return null;
    const version = buffer[0];
    const timescale = buffer.readUInt32BE(8);
    let offset = version === 1 ? 32 : 24;
    const count = buffer.readUInt16BE(version === 1 ? 30 : 22);
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      if (offset + 12 > buffer.length) break;
      total += buffer.readUInt32BE(offset + 4);
      offset += 12;
    }
    return timescale && total ? total / timescale : null;
  } catch (err) {
    return null;
  }
}

function videoPlaybackInfo(codecs) {
  const list = Array.isArray(codecs) ? codecs : [];
  const videoCodec = list.find((codec) => VIDEO_CODEC_LABELS[codec] || VIDEO_CODEC_OK.has(codec)) || null;
  const audioCodec = list.find((codec) => AUDIO_CODEC_LABELS[codec]) || null;
  if (!videoCodec) {
    if (!list.length) return { playable: true, note: null, videoCodec: null, audioCodec: null };
    return { playable: true, note: null, videoCodec: null, audioCodec };
  }
  const label = VIDEO_CODEC_LABELS[videoCodec] || videoCodec;
  if (videoCodec === 'encv' || videoCodec === 'enca') {
    return { playable: false, note: '视频已加密，无法直接播放', videoCodec, audioCodec };
  }
  if (!VIDEO_CODEC_OK.has(videoCodec)) {
    return { playable: false, note: label + ' 编码，当前浏览器可能无法播放', videoCodec, audioCodec };
  }
  return { playable: true, note: null, videoCodec, audioCodec };
}

async function probeMp4(file) {
  let handle = null;
  try {
    handle = await fsp.open(file, 'r');
    const stat = await handle.stat();
    const fileSize = stat.size;
    let offset = 0;
    let guard = 0;
    let moov = null;
    let sidxDuration = null;
    let foundFtyp = false;
    while (offset + 8 <= fileSize && guard < 10000) {
      guard += 1;
      const header = await readBoxHeader(handle, offset, fileSize);
      if (!header) break;
      if (header.type === 'ftyp') foundFtyp = true;
      if (header.type === 'moov' && !moov) {
        const length = Math.min(header.size - header.headerSize, 32 * 1024 * 1024);
        const buffer = Buffer.alloc(length);
        const result = await handle.read(buffer, 0, length, header.contentStart);
        moov = parseMoov(buffer.subarray(0, result.bytesRead));
      } else if (header.type === 'sidx' && !sidxDuration) {
        const length = Math.min(header.size - header.headerSize, 4 * 1024 * 1024);
        const buffer = Buffer.alloc(length);
        const result = await handle.read(buffer, 0, length, header.contentStart);
        sidxDuration = parseSidx(buffer.subarray(0, result.bytesRead));
      }
      offset = header.contentStart + (header.size - header.headerSize);
    }
    if (!moov) {
      return {
        duration: null, width: null, height: null, codecs: [],
        playable: false,
        note: foundFtyp ? '文件不完整或缺少 moov，可能已损坏' : '不是有效的 MP4/MOV 文件'
      };
    }
    const duration = moov.duration || sidxDuration || null;
    const playback = videoPlaybackInfo(moov.codecs);
    return { ...moov, duration, ...playback };
  } catch (err) {
    return { duration: null, width: null, height: null, codecs: [], playable: false, note: '无法读取视频元数据' };
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function isMediaName(name) {
  const ext = path.extname(name).toLowerCase();
  return IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext);
}

function skipEntry(entry) {
  const name = entry.name;
  if (!name || name.startsWith('.')) return true;
  if (entry.isDirectory() && SKIP_DIRS.has(name.toLowerCase())) return true;
  return false;
}

async function walkMedia(root, previousMap, report) {
  const items = [];
  const limiter = createLimiter(10);
  let seen = 0;

  async function walk(dir, relDir, depth) {
    if (depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      if (skipEntry(entry)) return;
      const abs = path.join(dir, entry.name);
      const rel = relDir ? path.join(relDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(abs, rel, depth + 1);
        return;
      }
      if (!entry.isFile() || !isMediaName(entry.name)) return;
      await limiter(async () => {
        try {
          const stat = await fsp.stat(abs);
          const ext = path.extname(entry.name).toLowerCase();
          const kind = IMAGE_EXT.has(ext) ? 'image' : 'video';
          const prev = previousMap.get(abs);
          const reusable = prev && prev.metaVersion === META_VERSION
            && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size;
          let meta = reusable ? {
            width: prev.width, height: prev.height, duration: prev.duration,
            playable: prev.playable, playbackNote: prev.playbackNote || null,
            videoCodec: prev.videoCodec || null, audioCodec: prev.audioCodec || null
          } : {};
          const needsVideoMeta = kind === 'video' && (!meta.width || !meta.height)
            && (ext === '.mp4' || ext === '.m4v' || ext === '.mov');
          if (!reusable || (kind === 'image' && (!meta.width || !meta.height)) || needsVideoMeta) {
            if (kind === 'image') {
              const probed = await probeImage(abs, ext);
              if (probed) {
                meta.width = probed.width || null;
                meta.height = probed.height || null;
                meta.playable = true;
              } else if (IMAGE_PROBE_EXT.has(ext)) {
                meta.playable = false;
              }
            } else if (ext === '.mp4' || ext === '.m4v' || ext === '.mov') {
              const probed = await probeMp4(abs);
              if (probed) {
                meta.duration = probed.duration || null;
                meta.width = probed.width || meta.width || null;
                meta.height = probed.height || meta.height || null;
                meta.playable = probed.playable !== false;
                meta.playbackNote = probed.note || null;
                meta.videoCodec = probed.videoCodec || null;
                meta.audioCodec = probed.audioCodec || null;
              }
            }
          }
          if (reusable && prev.duration && !meta.duration) meta.duration = prev.duration;
          const item = {
            id: mediaId(abs),
            path: abs,
            dir: path.dirname(abs),
            rel,
            name: entry.name,
            ext: ext.slice(1),
            kind,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            birthtimeMs: stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs,
            ctimeMs: stat.ctimeMs,
            width: meta.width || null,
            height: meta.height || null,
            duration: meta.duration || null,
            playable: kind === 'image' ? (meta.playable !== false) : (meta.playable !== undefined ? meta.playable : PLAYABLE_VIDEO_EXT.has(ext)),
            playbackNote: kind === 'video' ? (meta.playbackNote || null) : null,
            videoCodec: kind === 'video' ? (meta.videoCodec || null) : null,
            audioCodec: kind === 'video' ? (meta.audioCodec || null) : null,
            metaVersion: META_VERSION,
            stackId: null
          };
          items.push(item);
          seen += 1;
          if (seen % 25 === 0) report(seen);
        } catch (err) {
          /* ignore unreadable files */
        }
      });
    }));
  }

  await walk(root, '', 0);
  report(seen);
  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

function broadcast(event) {
  // 导入事件统一带上队列快照，前端不用额外请求就能画排队列表。
  if (event && event.job && typeof event.type === 'string' && event.type.startsWith('import-')) {
    event.queue = importQueue.map((queued) => importJobPublic(queued));
  }
  const payload = 'data: ' + JSON.stringify(event) + '\n\n';
  for (const res of sseClients) {
    try { res.write(payload); } catch (err) { sseClients.delete(res); }
  }
}

async function scanAllSources(options = {}) {
  if (scanPromise) {
    const pending = scanPromise.catch(() => {});
    return pending.then(() => scanAllSources(options));
  }
  const force = !!options.force;
  const requestedIds = Array.isArray(options.sourceIds) && options.sourceIds.length
    ? new Set(options.sourceIds)
    : null;
  const generation = ++scanGeneration;
  scanPromise = (async () => {
    const started = nowMs();
    broadcast({ type: 'scan-start', force, sourceIds: requestedIds ? [...requestedIds] : null });
    let lastReport = 0;
    let totalSeen = 0;
    let hadError = false;
    let touchedMedia = 0;
    const report = (source) => (count) => {
      const t = nowMs();
      if (t - lastReport > 250) {
        lastReport = t;
        broadcast({ type: 'scan-progress', sourceId: source.id, root: source.path, count, total: totalSeen });
      }
    };
    try {
      for (const source of state.sources) {
        if (!source.enabled && !(requestedIds && requestedIds.has(source.id))) continue;
        if (requestedIds && !requestedIds.has(source.id)) continue;
        let items = null;
        try {
          const stat = await fsp.stat(source.path);
          if (!stat.isDirectory()) throw new Error('路径不是文件夹');
          const previous = sourceLibraries.get(source.id);
          const previousItems = previous ? new Map(previous.items.map((item) => [item.path, item])) : new Map();
          const previousMap = (!force && previous) ? previousItems : new Map();
          items = await walkMedia(source.path, previousMap, report(source));
          items = items.map((item) => ({ ...item, sourceId: source.id }));
          for (const item of items) {
            const old = previousItems.get(item.path);
            if (!old || old.size !== item.size || Math.abs((old.mtimeMs || 0) - (item.mtimeMs || 0)) > 1) touchedMedia += 1;
          }
        } catch (err) {
          hadError = true;
          console.error('Source scan failed:', source.path, err.message);
          broadcast({ type: 'source-error', sourceId: source.id, root: source.path, error: err.message });
          const previous = sourceLibraries.get(source.id);
          if (previous) items = previous.items;
        }
        if (generation !== scanGeneration) throw new Error('扫描已被新的任务替代');
        if (!sourceById(source.id)) continue;
        if (items) {
          sourceLibraries.set(source.id, {
            id: source.id,
            path: source.path,
            scannedAt: nowMs(),
            items
          });
          source.lastScanAt = nowMs();
          source.itemCount = items.length;
          totalSeen += items.length;
          broadcast({ type: 'source-done', sourceId: source.id, root: source.path, count: items.length });
        }
      }
      syncCurrentRoot();
      if (state.settings.watchFolder) setupWatchers();
      else closeWatchers();
      const lib = rebuildLibrary();
      await saveState();
      await saveCache();
      broadcast({
        type: 'scan-done',
        count: lib ? lib.items.length : 0,
        durationMs: nowMs() - started,
        stats: lib ? lib.stats : null,
        hadError
      });
      if (touchedMedia > 0) scheduleAiQueueCheck(15000);
      return lib;
    } catch (err) {
      broadcast({ type: 'scan-error', error: err.message });
      throw err;
    }
  })().finally(() => {
    scanPromise = null;
  });
  return scanPromise;
}

async function scanImportedDirs(sourceId, dirs) {
  if (scanPromise) await scanPromise.catch(() => {});
  const source = sourceById(sourceId);
  if (!source) return rebuildLibrary();
  const roots = [];
  for (const value of Array.isArray(dirs) ? dirs : []) {
    const root = path.resolve(String(value || ''));
    if (!root || !isInsideRoot(root, source.path)) continue;
    if (roots.some((existing) => root === existing || isInsideRoot(root, existing))) continue;
    for (let i = roots.length - 1; i >= 0; i -= 1) {
      if (isInsideRoot(roots[i], root)) roots.splice(i, 1);
    }
    roots.push(root);
  }
  if (!roots.length) roots.push(path.join(source.path, IMPORT_ROOT_NAME));
  const previous = sourceLibraries.get(sourceId);
  const previousItems = previous ? previous.items : [];
  const previousMap = new Map(previousItems.map((item) => [item.path, item]));
  let touchedMedia = 0;
  const fresh = [];
  for (const root of roots) {
    const items = await walkMedia(root, previousMap, () => {});
    for (const item of items) {
      const old = previousMap.get(item.path);
      if (!old || old.size !== item.size || Math.abs((old.mtimeMs || 0) - (item.mtimeMs || 0)) > 1) touchedMedia += 1;
      fresh.push({
        ...item,
        rel: path.relative(source.path, item.path),
        sourceId,
        stackId: null
      });
    }
  }
  const kept = previousItems.filter((item) => !roots.some((root) => isInsideRoot(item.path, root)));
  const items = kept.concat(fresh).sort((a, b) => a.path.localeCompare(b.path));
  sourceLibraries.set(sourceId, { id: sourceId, path: source.path, scannedAt: nowMs(), items });
  source.lastScanAt = nowMs();
  source.itemCount = items.length;
  const lib = rebuildLibrary();
  await saveState();
  await saveCache();
  broadcast({ type: 'source-done', sourceId, root: source.path, count: items.length });
  broadcast({
    type: 'scan-done',
    count: lib ? lib.items.length : 0,
    durationMs: 0,
    stats: lib ? lib.stats : null,
    hadError: false
  });
  if (touchedMedia > 0) scheduleAiQueueCheck(15000);
  return lib;
}

function scheduleSourceRescan(sourceId) {
  clearTimeout(watcherTimers.get(sourceId));
  const timer = setTimeout(() => {
    watcherTimers.delete(sourceId);
    const source = sourceById(sourceId);
    if (!source || !watchers.has(sourceId)) return;
    if (scanPromise) {
      scheduleSourceRescan(sourceId);
      return;
    }
    broadcast({ type: 'fs-change', sourceId, root: source.path });
    scanAllSources({ sourceIds: [sourceId], force: false }).catch((err) => console.error('Auto rescan failed:', err.message));
  }, 1800);
  watcherTimers.set(sourceId, timer);
}

function closeSourceWatcher(id) {
  clearTimeout(watcherTimers.get(id));
  watcherTimers.delete(id);
  const entry = watchers.get(id);
  if (!entry) return;
  try { entry.watcher.close(); } catch (err) { /* ignore */ }
  watchers.delete(id);
}

function setupWatchers() {
  if (!state.settings.watchFolder) {
    closeWatchers();
    return;
  }
  const wanted = new Set(state.sources.filter((source) => source.enabled).map((source) => source.id));
  for (const [id, entry] of watchers) {
    if (wanted.has(id)) continue;
    closeSourceWatcher(id);
  }
  for (const source of state.sources) {
    if (!source.enabled || watchers.has(source.id) || unwatchableSources.has(source.id)) continue;
    try {
      const created = fs.watch(source.path, { recursive: true }, (eventType, filename) => {
        const entry = watchers.get(source.id);
        if (!entry || entry.watcher !== created || !filename) return;
        const name = String(filename);
        if (name.startsWith('data' + path.sep)) return;
        scheduleSourceRescan(source.id);
      });
      created.on('error', (err) => {
        console.error('Folder watch error:', source.path, err.message);
        const entry = watchers.get(source.id);
        if (!entry || entry.watcher !== created) return;
        try { created.close(); } catch (closeErr) { /* ignore */ }
        unwatchableSources.add(source.id);
        watchers.delete(source.id);
        clearTimeout(watcherTimers.get(source.id));
        watcherTimers.delete(source.id);
        broadcast({ type: 'watch-error', sourceId: source.id, root: source.path, error: err.message });
      });
      watchers.set(source.id, { watcher: created, root: source.path });
    } catch (err) {
      console.error('Folder watch unavailable:', source.path, err.message);
      unwatchableSources.add(source.id);
      broadcast({ type: 'watch-error', sourceId: source.id, root: source.path, error: err.message });
    }
  }
}

function closeWatchers() {
  for (const timer of watcherTimers.values()) clearTimeout(timer);
  watcherTimers.clear();
  for (const entry of watchers.values()) {
    try { entry.watcher.close(); } catch (err) { /* ignore */ }
  }
  watchers.clear();
}

async function pickFolder() {
  if (process.platform !== 'win32') {
    throw new Error('当前系统不支持原生文件夹选择，请手动输入路径');
  }
  const lines = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = "选择媒体文件夹"',
    '$dialog.ShowNewFolderButton = $false',
    '$result = $dialog.ShowDialog()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }'
  ];
  const script = lines.join('\n');
  return await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      const picked = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      if (code === 0 && picked) resolve(picked);
      else if (code === 0) resolve('');
      else reject(new Error(stderr.trim() || '文件夹选择失败'));
    });
  });
}

async function pickMediaFiles() {
  if (process.platform !== 'win32') {
    throw new Error('当前系统不支持原生文件选择，请手动输入文件路径');
  }
  const lines = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    '$dialog.Title = "选择要入库的媒体文件"',
    '$dialog.Multiselect = $true',
    '$dialog.Filter = "媒体文件|*.jpg;*.jpeg;*.jfif;*.png;*.gif;*.webp;*.avif;*.bmp;*.svg;*.mp4;*.m4v;*.webm;*.mov;*.ogv;*.ogg;*.mkv;*.avi;*.wmv;*.flv;*.ts;*.m2ts|所有文件|*.*"',
    '$result = $dialog.ShowDialog()',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) { $dialog.FileNames | ForEach-Object { Write-Output $_ } }'
  ];
  const script = lines.join('\n');
  return await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || '文件选择失败'));
        return;
      }
      resolve(stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    });
  });
}

function aiIndexItems() {
  if (!currentLibrary) return [];
  const settings = state.settings.ai || {};
  return currentLibrary.items
    .filter((item) => (item.kind === 'image' ? settings.indexImages !== false : settings.indexVideos !== false))
    .map((item) => ({
      id: item.id,
      path: item.path,
      kind: item.kind,
      mtime: Number(item.mtimeMs) || 0,
      size: Number(item.size) || 0,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0,
      duration: Number(item.duration) || 0
    }));
}

function aiQueueWeight(items) {
  return items.reduce((sum, item) => sum + (item.kind === 'video' ? 5 : 1), 0);
}

function scheduleAiQueueCheck(delay = 12000) {
  if (aiQueueTimer) return;
  aiQueueTimer = setTimeout(() => {
    aiQueueTimer = 0;
    runAiQueueCheck().catch((err) => console.error('AI background queue failed:', err.message));
  }, Math.max(1000, delay));
  aiQueueTimer.unref?.();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAiJob() {
  for (let i = 0; i < 2160; i += 1) {
    await sleep(5000);
    const data = await ai.job();
    const job = data && data.job;
    if (!job || job.status !== 'running') return job;
  }
  return null;
}

async function runAiQueueCheck() {
  if (aiQueueRunning || scanPromise) return;
  if (!state.settings.ai.enabled) return;
  const pack = ai.packInfo();
  if (!pack.installed) return;
  if (nowMs() < aiQueueNotBefore) {
    scheduleAiQueueCheck(aiQueueNotBefore - nowMs());
    return;
  }
  const all = aiIndexItems();
  if (!all.length) return;
  // This starts the sidecar in its cold, lightweight form: only SQLite is
  // touched, no vision model and no VRAM.
  const result = await ai.missing(all);
  const indexed = Number(result && result.indexed) || 0;
  // First-time indexing stays an explicit user action; this queue only fills
  // gaps for people who already have a semantic index.
  if (!indexed) return;
  const status = await ai.status();
  const health = (status && status.health) || {};
  if (health.job && health.job.status === 'running') return;
  const missing = (result && result.items) || [];
  if (aiQueueWeight(missing) < AI_QUEUE_MIN_WEIGHT) return;
  if (nowMs() - lastInteraction < AI_QUEUE_IDLE_MS) {
    scheduleAiQueueCheck(AI_QUEUE_IDLE_MS - (nowMs() - lastInteraction) + 2000);
    return;
  }
  const batch = missing.slice(0, AI_QUEUE_BATCH_MAX);
  aiQueueRunning = true;
  try {
    console.log('AI background index: ' + batch.length + ' item(s)');
    const started = await ai.index(batch, false);
    if (!started || started.ok === false) throw new Error((started && started.error) || '无法启动后台索引');
    await waitForAiJob();
    await queueAutoTrackTags(batch.map((item) => item.id));
    console.log('AI background index finished.');
  } catch (err) {
    console.error('AI background index failed:', err.message);
  } finally {
    aiQueueRunning = false;
    aiQueueNotBefore = nowMs() + 30000;
    // More gaps may remain after the 250-item cap.
    scheduleAiQueueCheck(30000);
  }
}

async function aiStatusPayload() {
  const status = await ai.status();
  if (status.running) {
    try { status.job = (await ai.job()).job; } catch (err) { status.job = null; }
  }
  if (!status.job && status.lastJob) status.job = status.lastJob;
  return status;
}

function aiTagContext(tagId) {
  const tag = state.tags.find((item) => item.id === tagId);
  if (!tag) return null;
  const manualIds = [];
  // There is no explicit "not this tag" signal yet. Media that carries another
  // manual tag is still potentially positive for this tag (multi-label), so it
  // must not be treated as a negative sample.
  const negativeIds = [];
  for (const [mediaId, map] of Object.entries(state.itemTags || {})) {
    if (map && map[tagId] === 'manual') manualIds.push(mediaId);
  }
  return { tag, manualIds, negativeIds };
}

let autoTagChain = Promise.resolve();

function queueAutoTrackTags(candidateIds) {
  const ids = [...new Set((candidateIds || []).map((value) => String(value || '')).filter((id) => id && itemById.has(id)))];
  if (!ids.length) return Promise.resolve({ tags: 0, applied: 0, skipped: 0 });
  autoTagChain = autoTagChain
    .then(() => applyAutoTrackTags(ids))
    .catch((err) => { console.error('自动跟踪标签失败:', err.message); return { tags: 0, applied: 0, skipped: 0 }; });
  return autoTagChain;
}

async function applyAutoTrackTags(candidateIds) {
  const tracked = state.tags.filter((tag) => tag.autoTrack === true);
  if (!tracked.length) return { tags: 0, applied: 0, skipped: 0 };
  if (!state.settings.ai.enabled) return { tags: tracked.length, applied: 0, skipped: tracked.length };
  const candidates = [...new Set((candidateIds || []).map((value) => String(value || '')).filter((id) => id && itemById.has(id)))];
  if (!candidates.length) return { tags: tracked.length, applied: 0, skipped: tracked.length };
  let applied = 0;
  let skipped = 0;
  for (const tag of tracked) {
    const ctx = aiTagContext(tag.id);
    // A single sample is too easy to overfit; require at least two manual picks.
    if (!ctx || ctx.manualIds.length < 2) { skipped += 1; continue; }
    try {
      const result = await ai.scoreTag({
        name: ctx.tag.name,
        manualIds: ctx.manualIds,
        negativeIds: ctx.negativeIds,
        targetIds: candidates
      });
      if (!result || result.ok === false) { skipped += 1; continue; }
      const above = new Set((result.aboveIds || []).map((value) => String(value)));
      for (const id of candidates) {
        if (!above.has(id)) continue;
        if (!state.itemTags[id]) state.itemTags[id] = {};
        if (state.itemTags[id][tag.id] === 'manual') continue;
        if (state.itemTags[id][tag.id] !== 'weak') applied += 1;
        state.itemTags[id][tag.id] = 'weak';
      }
    } catch (err) {
      skipped += 1;
      console.error('自动跟踪标签「' + tag.name + '」失败:', err.message);
    }
  }
  if (applied) {
    await saveState();
    broadcast({ type: 'tags-update', tags: state.tags, itemTags: state.itemTags, autoTrack: { applied, skipped } });
  }
  console.log('自动跟踪标签：新增 ' + applied + ' 个弱标签，跳过 ' + skipped + ' 个标签');
  return { tags: tracked.length, applied, skipped };
}

function publicState() {
  return {
    version: VERSION,
    currentRoot: state.currentRoot,
    sources: state.sources.map(sourceSummary),
    recentRoots: state.recentRoots,
    likes: state.likes,
    blocks: state.blocks,
    mediaStats: state.mediaStats,
    tags: state.tags,
    itemTags: state.itemTags,
    trash: state.trash,
    settings: state.settings,
    lastPlayedId: state.lastPlayedId,
    watchActive: watchers.size > 0
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
  res.end(text);
}

async function readJsonBody(req) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_JSON_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (err) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function normalizeRootInput(input) {
  let value = String(input || '').trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return path.resolve(value);
}

async function ensureRoot(input) {
  const abs = normalizeRootInput(input);
  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw new Error('文件夹不存在或无法访问：' + abs);
    }
    throw new Error('无法读取文件夹：' + abs);
  }
  if (!stat.isDirectory()) throw new Error('选择的路径不是文件夹：' + abs);
  return abs;
}

function isInsideRoot(file, root) {
  try {
    const relative = path.relative(root, file);
    return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch (err) {
    return false;
  }
}

async function serveMedia(req, res, id) {
  const item = itemById.get(id);
  if (!item) return sendJson(res, 404, { error: '媒体不存在，请重新扫描' });
  if (!state.sources.some((source) => isInsideRoot(item.path, source.path))) {
    return sendJson(res, 403, { error: '路径不在媒体源内' });
  }
  let stat;
  try { stat = await fsp.stat(item.path); }
  catch (err) { return sendJson(res, 404, { error: '文件不存在' }); }
  if (!stat.isFile()) return sendJson(res, 404, { error: '不是文件' });
  const total = stat.size;
  const etag = '"' + stat.mtimeMs.toString(16) + '-' + total.toString(16) + '"';
  const contentType = MIME[path.extname(item.path).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'Last-Modified': new Date(stat.mtimeMs).toUTCString()
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const range = req.headers.range;
  let start = 0;
  let end = total - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + total });
      return res.end();
    }
    if (match[1] === '' && match[2] === '') {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + total });
      return res.end();
    }
    if (match[1] === '') {
      const suffix = Number(match[2]);
      start = Math.max(0, total - suffix);
    } else {
      start = Number(match[1]);
      if (match[2] !== '') end = Number(match[2]);
    }
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
      res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + total });
      return res.end();
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, {
      ...headers,
      'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
      'Content-Length': end - start + 1
    });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': total });
  }
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(item.path, { start, end });
  stream.on('error', () => { try { res.destroy(); } catch (err) { /* ignore */ } });
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

function handleSse(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');
  sseClients.add(res);
  lastActivity = nowMs();
  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch (err) { /* ignore */ }
  }, 20000);
  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
}

async function serveStatic(req, res, pathname) {
  let relative = pathname === '/' ? '/index.html' : pathname;
  const decoded = decodeURIComponent(relative);
  const abs = path.join(PUBLIC_DIR, decoded);
  if (abs !== PUBLIC_DIR && !abs.startsWith(PUBLIC_DIR + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }
  let stat;
  try { stat = await fsp.stat(abs); }
  catch (err) { return sendText(res, 404, 'Not found'); }
  if (stat.isDirectory()) return sendText(res, 404, 'Not found');
  const ext = path.extname(abs).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache',
    'ETag': '"' + stat.mtimeMs.toString(16) + '-' + stat.size.toString(16) + '"'
  };
  if (req.headers['if-none-match'] === headers.ETag) {
    res.writeHead(304, headers);
    return res.end();
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  fs.createReadStream(abs).pipe(res);
}

function spawnDetached(command, args) {
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch (err) {
    return false;
  }
}

function browserCandidates(kind) {
  const edge = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  ].filter(Boolean);
  const chrome = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].filter(Boolean);
  if (kind === 'edge') return edge;
  if (kind === 'chrome') return chrome;
  return edge.concat(chrome);
}

function openBrowser(url, preferred) {
  const candidates = browserCandidates(preferred || 'auto');
  for (const exe of candidates) {
    if (!fs.existsSync(exe)) continue;
    if (spawnDetached(exe, ['--app=' + url, '--window-size=1480,960', '--no-first-run'])) return true;
  }
  if (preferred) return false;
  spawnDetached('cmd.exe', ['/c', 'start', '', url]);
  return true;
}

async function openInExplorer(filePath) {
  let stat;
  try { stat = await fsp.stat(filePath); }
  catch (err) { throw new Error('文件不存在或无法访问：' + filePath); }
  if (!stat.isFile()) throw new Error('选择的路径不是文件：' + filePath);
  if (process.platform === 'win32') {
    // Keep /select, and the path as separate argv entries. Passing one combined
    // argument makes Explorer fall back to Documents for some paths.
    spawnDetached('explorer.exe', ['/select,', path.resolve(filePath)]);
  } else if (process.platform === 'darwin') {
    spawnDetached('open', ['-R', filePath]);
  } else {
    spawnDetached('xdg-open', [path.dirname(filePath)]);
  }
}

function openWithDefault(filePath) {
  if (process.platform === 'win32') {
    spawnDetached('cmd.exe', ['/c', 'start', '', filePath]);
  } else if (process.platform === 'darwin') {
    spawnDetached('open', [filePath]);
  } else {
    spawnDetached('xdg-open', [filePath]);
  }
}


function thumbFileFor(item) {
  const stamp = Math.round(Number(item.mtimeMs) || 0) + '-' + (Number(item.size) || 0);
  return path.join(THUMB_DIR, item.id + '-' + stamp + '.jpg');
}

async function readRawBody(req, limit) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('缩略图数据过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function serveThumb(req, res, id) {
  let item = itemById.get(id);
  if (!item) {
    // Trashed media leave the library, but their cached thumbnail may still be
    // useful in the pending-delete list. Rebuild just enough metadata to find it.
    const entry = (state.trash || []).find((row) => row.id === id);
    if (entry) {
      let stat = null;
      try { stat = await fsp.stat(entry.path); } catch (err) { /* missing file */ }
      item = {
        id: entry.id,
        path: entry.path,
        name: entry.name,
        size: Number(entry.size) || (stat ? stat.size : 0),
        kind: entry.kind,
        mtimeMs: Number(entry.mtimeMs) || (stat ? stat.mtimeMs : 0)
      };
    }
  }
  if (!item) return sendJson(res, 404, { error: '媒体不存在' });
  const file = thumbFileFor(item);
  let stat;
  try { stat = await fsp.stat(file); }
  catch (err) { return sendJson(res, 404, { error: '缩略图未缓存' }); }
  const etag = '"' + stat.mtimeMs.toString(16) + '-' + stat.size.toString(16) + '"';
  const headers = {
    'Content-Type': 'image/jpeg',
    'Content-Length': stat.size,
    'Cache-Control': 'public, max-age=31536000, immutable',
    'ETag': etag
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => { try { res.destroy(); } catch (err) { /* ignore */ } });
  stream.pipe(res);
}

async function uploadThumb(req, res, id) {
  const item = itemById.get(id);
  if (!item) return sendJson(res, 404, { error: '媒体不存在' });
  const type = String(req.headers['content-type'] || '');
  if (!type.startsWith('image/')) return sendJson(res, 415, { error: '只接受图片缩略图' });
  const buffer = await readRawBody(req, MAX_THUMB_BODY);
  if (buffer.length < 4 || buffer[0] !== 0xFF || buffer[1] !== 0xD8) {
    return sendJson(res, 400, { error: '缩略图不是有效的 JPEG' });
  }
  await fsp.mkdir(THUMB_DIR, { recursive: true });
  const file = thumbFileFor(item);
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  await fsp.writeFile(tmp, buffer);
  try { await fsp.rename(tmp, file); }
  catch (err) {
    await fsp.rm(file, { force: true }).catch(() => {});
    await fsp.rename(tmp, file);
  }
  return sendJson(res, 200, { ok: true, bytes: buffer.length });
}

async function clearThumbFiles() {
  let files = [];
  try { files = await fsp.readdir(THUMB_DIR); } catch (err) { return 0; }
  let removed = 0;
  await Promise.all(files.map(async (name) => {
    if (!name.endsWith('.jpg') && !name.endsWith('.tmp')) return;
    try { await fsp.rm(path.join(THUMB_DIR, name), { force: true }); removed += 1; }
    catch (err) { /* ignore */ }
  }));
  return removed;
}

async function pruneThumbFiles() {
  let files = [];
  try { files = await fsp.readdir(THUMB_DIR); } catch (err) { return; }
  const cutoff = Date.now() - THUMB_MAX_AGE_MS;
  await Promise.all(files.slice(0, 5000).map(async (name) => {
    if (!name.endsWith('.jpg') && !name.endsWith('.tmp')) return;
    const file = path.join(THUMB_DIR, name);
    try {
      const stat = await fsp.stat(file);
      if (stat.mtimeMs < cutoff) await fsp.rm(file, { force: true });
    } catch (err) { /* ignore */ }
  }));
}

async function addSource(input) {
  const abs = await ensureRoot(input);
  const resolved = await fsp.realpath(abs).catch(() => abs);
  const conflict = sourceConflict(resolved, null);
  if (conflict && conflict.kind === 'nested') {
    throw new Error('不能添加嵌套的媒体源：' + resolved + ' 与已有源 ' + conflict.source.path + ' 重叠');
  }
  if (conflict && conflict.kind === 'same') {
    conflict.source.enabled = true;
    conflict.source.path = resolved;
    await saveState();
    await scanAllSources({ sourceIds: [conflict.source.id], force: true });
    return { source: sourceSummary(conflict.source), existing: true };
  }
  const source = {
    id: sourceIdFor(resolved),
    path: resolved,
    name: path.basename(resolved) || resolved,
    enabled: true,
    addedAt: nowMs(),
    lastScanAt: 0,
    itemCount: 0
  };
  state.sources.push(source);
  state.recentRoots = [resolved, ...state.recentRoots.filter((p) => p !== resolved)].slice(0, 12);
  syncCurrentRoot();
  await saveState();
  await scanAllSources({ sourceIds: [source.id], force: true });
  return { source: sourceSummary(source), existing: false };
}

async function removeSource(id) {
  const source = sourceById(id);
  if (!source) throw new Error('媒体源不存在');
  if (mergeJob && mergeJob.status === 'running' && (mergeJob.sourceId === id || mergeJob.targetId === id)) {
    throw new Error('正在合并这个源，请等待完成');
  }
  state.sources = state.sources.filter((candidate) => candidate.id !== id);
  state.recentRoots = state.recentRoots.filter((p) => p !== source.path);
  sourceLibraries.delete(id);
  syncCurrentRoot();
  await saveState();
  const lib = rebuildLibrary();
  await saveCache();
  setupWatchers();
  return lib;
}

async function setSourceEnabled(id, enabled) {
  const source = sourceById(id);
  if (!source) throw new Error('媒体源不存在');
  if (mergeJob && mergeJob.status === 'running' && (mergeJob.sourceId === id || mergeJob.targetId === id)) {
    throw new Error('正在合并这个源，请等待完成');
  }
  source.enabled = !!enabled;
  if (enabled) unwatchableSources.delete(source.id);
  syncCurrentRoot();
  await saveState();
  if (source.enabled) {
    await scanAllSources({ sourceIds: [id], force: false });
  } else {
    rebuildLibrary();
    await saveCache();
  }
  setupWatchers();
  return currentLibrary;
}

async function revealSource(id) {
  const source = sourceById(id);
  if (!source) throw new Error('媒体源不存在');
  await fsp.stat(source.path);
  if (process.platform === 'win32') spawnDetached('explorer.exe', [source.path]);
  else if (process.platform === 'darwin') spawnDetached('open', [source.path]);
  else spawnDetached('xdg-open', [source.path]);
}

function mergeJobPublic(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    sourceId: job.sourceId,
    targetId: job.targetId,
    sourcePath: job.sourcePath,
    targetPath: job.targetPath,
    total: job.total,
    moved: job.moved,
    failed: job.failed,
    skipped: job.skipped,
    renamed: job.renamed,
    current: job.current,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    error: job.error,
    sourceRemoved: job.sourceRemoved,
    failures: job.failures.slice()
  };
}

function startSourceMerge(sourceId, targetId) {
  if (mergeJob && mergeJob.status === 'running') throw new Error('已有合并任务正在进行');
  const source = sourceById(sourceId);
  const target = sourceById(targetId);
  if (!source || !target) throw new Error('媒体源不存在');
  if (source.id === target.id) throw new Error('不能把源合并到自身');
  if (pathIsInside(source.path, target.path) || pathIsInside(target.path, source.path)) {
    throw new Error('两个媒体源存在嵌套关系，无法合并');
  }
  const job = {
    id: 'mg_' + shortHash(source.id + '|' + target.id + '|' + nowMs()),
    status: 'running',
    sourceId: source.id,
    targetId: target.id,
    sourcePath: source.path,
    targetPath: target.path,
    total: 0,
    moved: 0,
    failed: 0,
    skipped: 0,
    renamed: 0,
    current: '',
    startedAt: nowMs(),
    finishedAt: 0,
    error: null,
    sourceRemoved: false,
    failures: []
  };
  mergeJob = job;
  runSourceMerge(job).catch((err) => {
    job.status = 'error';
    job.error = err.message;
    job.finishedAt = nowMs();
    console.error('Source merge failed:', err);
    if (state.settings.watchFolder) setupWatchers();
    broadcast({ type: 'source-merge-error', job: mergeJobPublic(job), error: err.message });
  });
  return mergeJobPublic(job);
}

async function collectMergeFiles(root) {
  const files = [];
  const skipped = [];
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (err) { skipped.push({ path: dir, error: err.message }); return; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) { skipped.push({ path: abs, error: '符号链接不会自动移动' }); continue; }
      if (entry.isDirectory()) { await walk(abs); continue; }
      if (entry.isFile()) { files.push(abs); continue; }
      skipped.push({ path: abs, error: '不是普通文件或文件夹' });
    }
  }
  await walk(root);
  return { files, skipped };
}

function withSuffix(name, index) {
  const ext = path.extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  return base + ' (' + index + ')' + ext;
}

async function uniqueDestination(dir, name) {
  for (let i = 0; i < 10000; i += 1) {
    const candidate = path.join(dir, i === 0 ? name : withSuffix(name, i));
    try { await fsp.access(candidate); }
    catch (err) { if (err.code === 'ENOENT') return candidate; throw err; }
  }
  throw new Error('同名文件过多：' + name);
}

async function moveFileCrossDevice(src, dest) {
  await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
  try {
    const stat = await fsp.stat(src);
    await fsp.utimes(dest, stat.atime, stat.mtime);
  } catch (err) { /* timestamps are best effort */ }
  await fsp.unlink(src);
}

async function moveMergeFile(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await moveFileCrossDevice(src, dest);
  }
}

async function removeDirIfEmpty(dir) {
  try {
    const entries = await fsp.readdir(dir);
    if (entries.length) return false;
    await fsp.rmdir(dir);
    return true;
  } catch (err) {
    return false;
  }
}

async function pruneEmptyDirs(dir, isRoot = false) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (err) { return false; }
  let empty = true;
  for (const entry of entries) {
    if (!entry.isDirectory()) { empty = false; continue; }
    const child = path.join(dir, entry.name);
    const removed = await pruneEmptyDirs(child, false);
    if (!removed) empty = false;
  }
  if (!empty || isRoot) return false;
  try { await fsp.rmdir(dir); return true; }
  catch (err) { return false; }
}

function remapStateAfterMove(idMap, pathMap, oldStacks) {
  const mapId = (id) => idMap.get(id) || id;
  const remapMarks = (marks) => {
    const out = {};
    for (const [id, value] of Object.entries(marks || {})) {
      const nextId = mapId(id);
      const next = (value && typeof value === 'object') ? { ...value } : value;
      if (next && typeof next === 'object' && next.path && pathMap.has(next.path)) next.path = pathMap.get(next.path);
      out[nextId] = next;
    }
    return out;
  };
  state.likes = remapMarks(state.likes);
  state.blocks = remapMarks(state.blocks);
  const stats = {};
  for (const [id, value] of Object.entries(state.mediaStats || {})) stats[mapId(id)] = value;
  state.mediaStats = stats;
  const itemTags = {};
  for (const [id, value] of Object.entries(state.itemTags || {})) itemTags[mapId(id)] = value;
  state.itemTags = itemTags;
  const hashes = {};
  for (const [id, value] of Object.entries(state.mediaHashes || {})) hashes[mapId(id)] = value;
  state.mediaHashes = hashes;
  if (state.lastPlayedId) state.lastPlayedId = mapId(state.lastPlayedId);
  const split = {};
  for (const [id, value] of Object.entries(state.splitItems || {})) split[mapId(id)] = value;
  state.splitItems = split;

  const oldCovers = state.stackCovers || {};
  const covers = {};
  for (const [key, value] of Object.entries(oldCovers)) {
    if (!key.startsWith('m_')) covers[key] = value;
  }
  const groups = [];
  for (const group of state.manualGroups || []) {
    const oldIds = [...new Set(group.itemIds || [])];
    const oldId = group.id || ('m_' + shortHash(oldIds.slice().sort().join('|')));
    const newIds = [...new Set(oldIds.map(mapId))];
    if (newIds.length < 2) continue;
    const newId = 'm_' + shortHash(newIds.slice().sort().join('|'));
    const cover = oldCovers[oldId];
    if (cover && newIds.includes(mapId(cover))) covers[newId] = mapId(cover);
    groups.push({ ...group, id: newId, itemIds: newIds });
  }
  state.manualGroups = groups;
  state.stackCovers = covers;
  return { idMap, pathMap, oldStacks };
}

async function runSourceMerge(job) {
  const source = sourceById(job.sourceId);
  const target = sourceById(job.targetId);
  if (!source || !target) throw new Error('媒体源不存在');
  const [sourceStat, targetStat] = await Promise.all([fsp.stat(source.path), fsp.stat(target.path)]);
  if (!sourceStat.isDirectory() || !targetStat.isDirectory()) throw new Error('媒体源路径不是文件夹');
  if (scanPromise) await scanPromise.catch(() => {});
  // Stop watchers while files are moving so a half-finished merge never triggers a scan.
  closeSourceWatcher(source.id);
  closeSourceWatcher(target.id);
  broadcast({ type: 'source-merge-start', job: mergeJobPublic(job) });
  const collected = await collectMergeFiles(source.path);
  job.total = collected.files.length;
  job.skipped = collected.skipped.length;
  job.failures.push(...collected.skipped.slice(0, 50));
  const idMap = new Map();
  const pathMap = new Map();
  const oldStacks = currentLibrary ? currentLibrary.stacks.map((stack) => ({
    id: stack.id, auto: stack.auto, itemIds: [...stack.itemIds], coverId: stack.coverId
  })) : [];
  let lastBroadcast = 0;
  for (const src of collected.files) {
    const rel = path.relative(source.path, src);
    const dir = path.join(target.path, path.dirname(rel));
    const name = path.basename(rel);
    job.current = rel;
    try {
      const dest = await uniqueDestination(dir, name);
      if (path.basename(dest) !== name) job.renamed += 1;
      await moveMergeFile(src, dest);
      job.moved += 1;
      if (isMediaName(name)) {
        const oldId = mediaId(src);
        const newId = mediaId(dest);
        idMap.set(oldId, newId);
        pathMap.set(src, dest);
      }
    } catch (err) {
      job.failed += 1;
      if (job.failures.length < 50) job.failures.push({ path: src, error: err.message });
    }
    const t = nowMs();
    if (t - lastBroadcast > 300) {
      lastBroadcast = t;
      broadcast({ type: 'source-merge-progress', job: mergeJobPublic(job) });
    }
  }
  await pruneEmptyDirs(source.path, true);
  const sourceEmpty = await removeDirIfEmpty(source.path);
  job.sourceRemoved = job.failed === 0 && job.skipped === 0 && sourceEmpty;
  remapStateAfterMove(idMap, pathMap, oldStacks);
  if (job.sourceRemoved) {
    state.sources = state.sources.filter((candidate) => candidate.id !== source.id);
    state.recentRoots = state.recentRoots.filter((p) => p !== source.path);
    sourceLibraries.delete(source.id);
    syncCurrentRoot();
  }
  await saveState();
  let lib = null;
  if (sourceById(target.id)) {
    const scanIds = [target.id];
    if (!job.sourceRemoved && sourceById(source.id)) scanIds.push(source.id);
    lib = await scanAllSources({ sourceIds: scanIds, force: true });
  } else {
    lib = rebuildLibrary();
    await saveCache();
  }
  // Preserve auto-stack covers through path changes.
  if (lib) {
    const byMembers = new Map(lib.stacks.map((stack) => [stack.itemIds.slice().sort().join('|'), stack]));
    for (const old of oldStacks) {
      const cover = state.stackCovers[old.id];
      if (!old.auto || !cover) continue;
      const mappedMembers = old.itemIds.map((id) => idMap.get(id) || id);
      const mappedCover = idMap.get(cover) || cover;
      const targetStack = byMembers.get(mappedMembers.slice().sort().join('|'));
      if (targetStack) {
        state.stackCovers[targetStack.id] = mappedCover;
        delete state.stackCovers[old.id];
      }
    }
    await saveState();
  }
  job.status = (job.failed || job.skipped || !job.sourceRemoved) ? 'partial' : 'done';
  job.finishedAt = nowMs();
  broadcast({ type: 'source-merge-done', job: mergeJobPublic(job), library: lib, state: publicState() });
  return job;
}


const IMPORT_ROOT_NAME = 'HolyPlayer 导入';
const pendingImports = new Map();
let importJob = null;
const importQueue = [];

function importJobPublic(job) {
  if (!job) return null;
  return {
    id: job.id,
    mode: job.mode || 'link',
    status: job.status,
    phase: job.phase,
    sourceId: job.sourceId,
    stack: job.stack,
    groupIndex: job.groupIndex,
    groupCount: job.groupCount,
    fileIndex: job.fileIndex,
    fileCount: job.fileCount,
    current: job.current,
    bytesDone: job.bytesDone,
    bytesTotal: job.bytesTotal,
    imported: job.imported,
    failed: job.failed,
    skipped: job.skipped || 0,
    removeSource: job.removeSource === true,
    removedOriginal: job.removedOriginal || 0,
    removeFailed: job.removeFailed || 0,
    removeSkipped: job.removeSkipped || 0,
    grouped: job.grouped || 0,
    failedNames: Array.isArray(job.failedNames) ? job.failedNames.slice(0, 20) : [],
    skippedNames: Array.isArray(job.skippedNames) ? job.skippedNames.slice(0, 20) : [],
    error: job.error,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    queuePosition: job.queuePosition || 0,
    queueLength: importQueue.length,
    groups: job.groups.map((group) => ({ title: group.title, kind: group.kind, files: group.files.length }))
  };
}


const UPLOAD_ROOT_NAME = 'uploads';
const MAX_UPLOAD_CHUNK = 4 * 1024 * 1024;
const MAX_UPLOAD_FILES = 300;
const UPLOAD_STALE_MS = 10 * 60 * 1000;

function uploadRootDir() {
  return path.join(DATA_DIR, UPLOAD_ROOT_NAME);
}

function sniffMediaExt(head) {
  if (!head || head.length < 12) return '';
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return '.png';
  if (head.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  if (head.toString('ascii', 4, 8) === 'ftyp') return '.mp4';
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return '.webm';
  return '';
}

async function sniffFileExt(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(12);
    const result = await handle.read(buf, 0, 12, 0);
    return sniffMediaExt(buf.subarray(0, result.bytesRead || 0));
  } finally {
    await handle.close().catch(() => {});
  }
}

function normalizeUploadGroups(input) {
  if (!Array.isArray(input) || !input.length) throw new Error('没有要上传的媒体');
  if (input.length > 50) throw new Error('一次最多上传 50 组媒体');
  let total = 0;
  const groups = input.map((group) => {
    const rawFiles = Array.isArray(group && group.files) ? group.files : [];
    const files = rawFiles.map((file) => {
      const name = String((file && file.name) || '').trim();
      if (!name) throw new Error('上传文件缺少文件名');
      const size = Number(file && file.size) || 0;
      if (!(size >= 0)) throw new Error('文件大小不合法');
      total += 1;
      return { name: name.slice(0, 200), type: String((file && file.type) || ''), size, received: 0, skipped: false, tmpPath: '' };
    });
    if (!files.length) throw new Error('有一个分组没有文件');
    return {
      title: String((group && group.title) || '导入').slice(0, 120),
      kind: String((group && group.kind) || 'telegram'),
      pageUrl: String((group && group.pageUrl) || ''),
      files
    };
  });
  if (total > MAX_UPLOAD_FILES) throw new Error('一次最多上传 ' + MAX_UPLOAD_FILES + ' 个文件');
  return groups;
}

async function beginUploadJob(body) {
  if (importJob && importJob.status === 'running') throw new Error('已有导入任务正在进行，请稍候');
  const source = sourceById(body.sourceId) || state.sources.find((candidate) => candidate.enabled);
  if (!source) throw new Error('请先在 HolyPlayer 里添加一个媒体源');
  const groups = normalizeUploadGroups(body.groups);
  const id = 'up_' + crypto.randomBytes(6).toString('hex');
  const dir = path.join(uploadRootDir(), id);
  await fsp.mkdir(dir, { recursive: true });
  let fileCount = 0;
  let bytesTotal = 0;
  for (let gi = 0; gi < groups.length; gi += 1) {
    for (let fi = 0; fi < groups[gi].files.length; fi += 1) {
      const file = groups[gi].files[fi];
      file.tmpPath = path.join(dir, gi + '-' + fi + '.part');
      fileCount += 1;
      bytesTotal += file.size;
    }
  }
  const job = {
    id,
    mode: 'upload',
    status: 'running',
    phase: 'receiving',
    sourceId: source.id,
    stack: body.stack !== false,
    groupIndex: 0,
    groupCount: groups.length,
    fileIndex: 0,
    fileCount,
    current: '',
    bytesDone: 0,
    bytesTotal,
    imported: 0,
    failed: 0,
    skipped: 0,
    failedNames: [],
    skippedNames: [],
    dedupe: body.dedupe !== false && state.settings.dedupeOnImport !== false,
    error: '',
    startedAt: nowMs(),
    finishedAt: 0,
    lastChunkAt: nowMs(),
    groups,
    controller: new AbortController(),
    cancelled: false,
    uploadDir: dir
  };
  importJob = job;
  broadcast({ type: 'import-start', job: importJobPublic(job) });
  return job;
}

function activeUploadJob(id) {
  if (!id || !importJob || importJob.id !== id) return null;
  return importJob;
}

async function cleanupUploadDir(job) {
  if (!job || !job.uploadDir) return;
  await fsp.rm(job.uploadDir, { recursive: true, force: true }).catch(() => {});
}

function readBinaryBody(req, limit) {
  const declared = Number(req.headers['content-length']) || 0;
  if (declared > limit) {
    const err = new Error('单个分块不能超过 ' + Math.round(limit / 1024 / 1024) + 'MB');
    err.status = 413;
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let failed = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        const err = new Error('单个分块不能超过 ' + Math.round(limit / 1024 / 1024) + 'MB');
        err.status = 413;
        reject(err);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (failed) return;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) { failed = true; reject(err); }
    });
  });
}

async function writeUploadChunk(job, gi, fi, offset, buffer) {
  if (job.cancelled) throw new Error('已取消');
  const group = job.groups[gi];
  const file = group && group.files[fi];
  if (!file) throw new Error('上传文件不存在');
  if (offset !== file.received) {
    const err = new Error('上传位置不连续，请重试');
    err.received = file.received;
    err.status = 409;
    throw err;
  }
  if (file.size && file.received + buffer.length > file.size) {
    const err = new Error('上传内容超出声明大小');
    err.status = 409;
    throw err;
  }
  await fsp.appendFile(file.tmpPath, buffer);
  file.received += buffer.length;
  job.bytesDone += buffer.length;
  job.groupIndex = gi;
  job.fileIndex = fi;
  job.current = file.name;
  job.lastChunkAt = nowMs();
  return file;
}

async function moveUploadedFile(src, dest) {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(src, dest);
    await fsp.rm(src, { force: true });
  }
}

const fingerprintCache = new Map();

async function mediaFingerprint(filePath, size) {
  const stat = await fsp.stat(filePath);
  const actualSize = Number(stat.size) || Number(size) || 0;
  const cacheKey = filePath.toLowerCase() + '|' + actualSize + '|' + Math.round(stat.mtimeMs || 0);
  const cached = fingerprintCache.get(cacheKey);
  if (cached) return cached;
  const hash = crypto.createHash('sha256');
  hash.update('holyplayer-fingerprint-v1\0' + actualSize + '\0');
  const handle = await fsp.open(filePath, 'r');
  try {
    const sample = Buffer.alloc(Math.min(FINGERPRINT_SAMPLE_BYTES, Math.max(1, actualSize)));
    if (actualSize <= MAX_FULL_FINGERPRINT_BYTES) {
      let position = 0;
      while (position < actualSize) {
        const length = Math.min(sample.length, actualSize - position);
        const result = await handle.read(sample, 0, length, position);
        if (!result.bytesRead) break;
        hash.update(sample.subarray(0, result.bytesRead));
        position += result.bytesRead;
      }
    } else {
      const offsets = [0, Math.max(0, Math.floor((actualSize - sample.length) / 2)), Math.max(0, actualSize - sample.length)];
      for (const offset of [...new Set(offsets)]) {
        hash.update('offset:' + offset + '\0');
        const result = await handle.read(sample, 0, sample.length, offset);
        if (result.bytesRead) hash.update(sample.subarray(0, result.bytesRead));
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }
  const value = hash.digest('hex');
  fingerprintCache.set(cacheKey, value);
  while (fingerprintCache.size > 4000) fingerprintCache.delete(fingerprintCache.keys().next().value);
  return value;
}

async function createImportDedupe(sourceId, enabled) {
  const dedupe = {
    enabled: !!enabled,
    seen: new Map(),
    bySize: new Map(),
    sourceId: sourceId || ''
  };
  if (!dedupe.enabled) return dedupe;
  const items = (currentLibrary && Array.isArray(currentLibrary.items)) ? currentLibrary.items : [];
  for (const item of items) {
    if (!item || item.sourceId !== sourceId) continue;
    const size = Number(item.size) || 0;
    if (!size) continue;
    if (!dedupe.bySize.has(size)) dedupe.bySize.set(size, []);
    dedupe.bySize.get(size).push({ path: item.path, size });
  }
  return dedupe;
}

async function importDuplicateOf(dedupe, filePath, size, label) {
  if (!dedupe || !dedupe.enabled) return null;
  const actualSize = Number(size) || 0;
  if (!actualSize) return null;
  let fingerprint;
  try {
    fingerprint = await mediaFingerprint(filePath, actualSize);
  } catch (err) {
    return null;
  }
  const seen = dedupe.seen.get(fingerprint);
  if (seen) return seen;
  const lowerPath = path.resolve(filePath).toLowerCase();
  const candidates = dedupe.bySize.get(actualSize) || [];
  for (const candidate of candidates) {
    if (path.resolve(candidate.path).toLowerCase() === lowerPath) {
      const self = { path: candidate.path, name: path.basename(candidate.path) };
      dedupe.seen.set(fingerprint, self);
      return self;
    }
    let candidateFingerprint;
    try {
      candidateFingerprint = await mediaFingerprint(candidate.path, actualSize);
    } catch (err) {
      continue;
    }
    if (candidateFingerprint === fingerprint) {
      const hit = { path: candidate.path, name: path.basename(candidate.path) };
      dedupe.seen.set(fingerprint, hit);
      return hit;
    }
  }
  dedupe.seen.set(fingerprint, { path: filePath, name: label || path.basename(filePath) });
  return null;
}

async function applyImportStacking(job, importedGroups) {
  if (!job.stack) return;
  let added = 0;
  for (const group of importedGroups) {
    const ids = group.destinations.map((dest) => mediaId(dest)).filter((id) => itemById.has(id));
    if (ids.length < 2) continue;
    const unique = [...new Set(ids)];
    const groupId = 'm_' + shortHash(unique.slice().sort().join('|'));
    if (state.manualGroups.some((item) => item.id === groupId)) continue;
    state.manualGroups.push({ id: groupId, itemIds: unique, label: group.title, createdAt: nowMs() });
    added += 1;
  }
  if (added) {
    await saveState();
    rebuildLibrary();
    await saveCache();
  }
}

async function finishUploadJob(job) {
  if (job.cancelled) throw new Error('已取消');
  const missing = [];
  for (const group of job.groups) {
    for (const file of group.files) {
      if (file.skipped) continue;
      if (!file.received) missing.push(file.name);
      else if (file.size && file.received !== file.size) missing.push(file.name);
    }
  }
  if (missing.length) {
    throw new Error('还有文件没有上传完成：' + missing.slice(0, 3).join('、') + (missing.length > 3 ? ' 等 ' + missing.length + ' 个' : ''));
  }
  const source = sourceById(job.sourceId);
  if (!source) throw new Error('目标媒体源不存在');
  const root = path.join(source.path, IMPORT_ROOT_NAME);
  await fsp.mkdir(root, { recursive: true });
  job.phase = 'saving';
  broadcast({ type: 'import-progress', job: importJobPublic(job) });
  const dedupe = await createImportDedupe(job.sourceId, job.dedupe);
  const importedGroups = [];
  for (let gi = 0; gi < job.groups.length; gi += 1) {
    if (job.cancelled) throw new Error('已取消');
    const group = job.groups[gi];
    const dir = importGroupDir(root, group.title);
    await fsp.mkdir(dir, { recursive: true });
    const destinations = [];
    for (let fi = 0; fi < group.files.length; fi += 1) {
      if (job.cancelled) throw new Error('已取消');
      const file = group.files[fi];
      if (file.skipped) continue;
      job.groupIndex = gi;
      job.fileIndex = fi;
      job.current = file.name;
      let name = safeFilename(file.name || 'telegram-media', 'telegram-media');
      const sniffed = await sniffFileExt(file.tmpPath);
      if (sniffed) {
        const ext = path.extname(name).toLowerCase();
        if (ext !== sniffed) name = (ext ? name.slice(0, name.length - ext.length) : name) + sniffed;
      }
      // A partial Telegram /stream download still looks like a valid MP4 with
      // ftyp+mdat, but it has no moov and cannot be played. Reject it here so a
      // broken file never enters the library, even if an old client slips through.
      if (sniffed === '.mp4' || sniffed === '.mov' || sniffed === '.m4v') {
        const probed = await probeMp4(file.tmpPath);
        if (probed && probed.note && /moov|不是有效|无法读取/i.test(probed.note)) {
          job.failed += 1;
          job.failedNames.push(file.name || name);
          await fsp.rm(file.tmpPath, { force: true }).catch(() => {});
          broadcast({ type: 'import-progress', job: importJobPublic(job) });
          continue;
        }
      }
      const dest = uniquePath(dir, name);
      await moveUploadedFile(file.tmpPath, dest);
      let duplicate = null;
      try {
        duplicate = await importDuplicateOf(dedupe, dest, file.received || file.size, file.name);
      } catch (err) {
        duplicate = null;
      }
      if (duplicate) {
        await fsp.rm(dest, { force: true }).catch(() => {});
        job.skipped += 1;
        job.skippedNames.push(file.name);
        broadcast({ type: 'import-progress', job: importJobPublic(job) });
        continue;
      }
      job.imported += 1;
      destinations.push(dest);
      broadcast({ type: 'import-progress', job: importJobPublic(job) });
    }
    importedGroups.push({ title: group.title, kind: group.kind, pageUrl: group.pageUrl, destinations });
  }
  job.phase = 'scanning';
  job.current = '';
  broadcast({ type: 'import-progress', job: importJobPublic(job) });
  const scanDirs = [...new Set(importedGroups.flatMap((group) => group.destinations.map((dest) => path.dirname(dest))))];
  if (scanDirs.length) await scanImportedDirs(job.sourceId, scanDirs);
  await applyImportStacking(job, importedGroups);
  job.library = currentLibrary;
  job.status = 'done';
  job.phase = 'done';
  job.finishedAt = nowMs();
  broadcast({ type: 'import-done', job: importJobPublic(job), library: currentLibrary, state: publicState() });
  return job;
}

async function skipUploadFile(job, gi, fi, reason) {
  if (!job) throw new Error('上传任务不存在或已结束');
  if (job.mode !== 'upload') throw new Error('不是上传任务');
  if (job.status !== 'running') throw new Error('上传任务已结束');
  const group = job.groups[gi];
  const file = group && group.files[fi];
  if (!file) throw new Error('上传文件位置不合法');
  if (file.skipped) return job;
  // Keep the array position intact: every later chunk request still addresses
  // this file by (gi, fi), and splicing would shift the remaining indices.
  file.skipped = true;
  job.failed += 1;
  job.failedNames.push(file.name || '媒体');
  file.error = String(reason || '读取失败').slice(0, 300);
  await fsp.rm(file.tmpPath, { force: true }).catch(() => {});
  broadcast({ type: 'import-progress', job: importJobPublic(job) });
  return job;
}

async function abortUploadJob(job, reason) {
  if (!job) return;
  job.cancelled = true;
  job.controller.abort();
  job.status = 'cancelled';
  job.phase = 'cancelled';
  job.error = reason || '';
  job.finishedAt = nowMs();
  await cleanupUploadDir(job);
  broadcast({ type: 'import-cancelled', job: importJobPublic(job) });
}

function localImportTimestamp(now) {
  const date = new Date(now);
  return dateKeyFromTime(now) + ' ' + pad2(date.getHours()) + pad2(date.getMinutes()) + pad2(date.getSeconds());
}

async function collectLocalImportFiles(paths) {
  const raw = Array.isArray(paths) ? paths : [];
  if (!raw.length) throw new Error('请先选择要入库的文件');
  if (raw.length > MAX_UPLOAD_FILES) throw new Error('一次最多入库 ' + MAX_UPLOAD_FILES + ' 个文件');
  const files = [];
  const seen = new Set();
  const unsupported = [];
  for (const value of raw) {
    const abs = path.resolve(String(value || '').trim());
    if (!abs) continue;
    const key = abs.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch (err) {
      continue;
    }
    if (!stat.isFile()) continue;
    if (!isMediaName(abs)) {
      unsupported.push(path.basename(abs));
      continue;
    }
    const ext = path.extname(abs).toLowerCase();
    files.push({
      path: abs,
      name: path.basename(abs),
      dir: path.dirname(abs),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      kind: IMAGE_EXT.has(ext) ? 'image' : 'video'
    });
  }
  if (unsupported.length) {
    throw new Error('只支持图片和视频：' + unsupported.slice(0, 3).join('、') + (unsupported.length > 3 ? ' 等 ' + unsupported.length + ' 个' : ''));
  }
  if (!files.length) throw new Error('没有找到可入库的图片或视频');
  return files;
}

function normalizeLocalImportGroups(input, files) {
  const byPath = new Map(files.map((file) => [file.path.toLowerCase(), file.path]));
  const used = new Set();
  const groups = [];
  for (const group of Array.isArray(input) ? input : []) {
    if (!group || !Array.isArray(group.paths)) continue;
    const paths = [];
    for (const value of group.paths) {
      const resolved = path.resolve(String(value || '').trim());
      const actual = byPath.get(resolved.toLowerCase()) || byPath.get(String(value || '').toLowerCase());
      if (!actual || used.has(actual)) continue;
      used.add(actual);
      paths.push(actual);
    }
    if (paths.length < 2) continue;
    const label = String(group.label || '').trim().slice(0, 80) || '本地分组';
    groups.push({ label, paths });
  }
  return groups;
}

async function startLocalImportJob(body) {
  if (importJob && importJob.status === 'running') throw new Error('已有导入任务正在进行，请稍候');
  const source = sourceById(body.sourceId) || state.sources.find((candidate) => candidate.enabled);
  if (!source || !source.enabled) throw new Error('请先在 HolyPlayer 里启用一个媒体源');
  const files = await collectLocalImportFiles(body.paths);
  const acceptedGroups = normalizeLocalImportGroups(body.groups, files);
  const now = nowMs();
  const title = '本地导入 ' + localImportTimestamp(now) + ' ' + crypto.randomBytes(2).toString('hex');
  const destDir = importGroupDir(path.join(source.path, IMPORT_ROOT_NAME), title);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const job = {
    id: 'li_' + crypto.randomBytes(6).toString('hex'),
    mode: 'local',
    status: 'running',
    phase: 'copying',
    sourceId: source.id,
    stack: false,
    groupIndex: 0,
    groupCount: 1,
    fileIndex: 0,
    fileCount: files.length,
    current: '',
    bytesDone: 0,
    bytesTotal: totalBytes,
    imported: 0,
    failed: 0,
    skipped: 0,
    removeSource: body.removeSource === true,
    removedOriginal: 0,
    removeFailed: 0,
    removeSkipped: 0,
    grouped: 0,
    failedNames: [],
    skippedNames: [],
    dedupe: body.dedupe !== false && state.settings.dedupeOnImport !== false,
    error: '',
    startedAt: now,
    finishedAt: 0,
    groups: [{
      title,
      kind: 'local',
      pageUrl: '',
      files: files.map((file) => ({
        name: file.name,
        size: file.size,
        mtimeMs: file.mtimeMs,
        srcPath: file.path,
        destPath: ''
      }))
    }],
    acceptedGroups,
    destDir,
    controller: new AbortController(),
    cancelled: false
  };
  importJob = job;
  broadcast({ type: 'import-start', job: importJobPublic(job) });
  runLocalImportJob(job).catch((err) => {
    if (job.status === 'running') {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.phase = job.status;
      job.error = err.message || String(err);
      job.finishedAt = nowMs();
      if (!job.cancelled) console.error('Local import failed:', err);
      broadcast({ type: job.cancelled ? 'import-cancelled' : 'import-error', job: importJobPublic(job) });
    }
  });
  return job;
}

async function runLocalImportJob(job) {
  try {
    await fsp.mkdir(job.destDir, { recursive: true });
    broadcast({ type: 'import-progress', job: importJobPublic(job) });
    const destBySource = new Map();
    const dedupe = await createImportDedupe(job.sourceId, job.dedupe);
    for (let index = 0; index < job.groups[0].files.length; index += 1) {
      if (job.cancelled) throw new Error('已取消');
      const file = job.groups[0].files[index];
      job.fileIndex = index;
      job.current = file.name;
      let duplicate = null;
      try {
        duplicate = await importDuplicateOf(dedupe, file.srcPath, file.size, file.name);
      } catch (err) {
        duplicate = null;
      }
      if (duplicate) {
        file.duplicate = true;
        job.skipped += 1;
        job.skippedNames.push(file.name);
        job.bytesDone += Number(file.size) || 0;
        broadcast({ type: 'import-progress', job: importJobPublic(job) });
        continue;
      }
      const name = safeFilename(file.name || 'media', 'media');
      const dest = uniquePath(job.destDir, name);
      try {
        await fsp.copyFile(file.srcPath, dest);
        await fsp.utimes(dest, new Date(), new Date(Number(file.mtimeMs) || Date.now()));
      } catch (err) {
        job.failed += 1;
        job.failedNames.push(file.name);
        broadcast({ type: 'import-progress', job: importJobPublic(job) });
        continue;
      }
      file.destPath = dest;
      destBySource.set(file.srcPath.toLowerCase(), dest);
      job.imported += 1;
      job.bytesDone += Number(file.size) || 0;
      broadcast({ type: 'import-progress', job: importJobPublic(job) });
    }
    if (!job.imported && !job.skipped) throw new Error('所有文件都拷贝失败');
    if (job.cancelled) throw new Error('已取消');

    job.phase = 'scanning';
    job.current = '';
    broadcast({ type: 'import-progress', job: importJobPublic(job) });
    if (job.imported) await scanImportedDirs(job.sourceId, [job.destDir]);

    const importedIds = [];
    for (const file of job.groups[0].files) {
      if (!file.destPath) continue;
      const id = mediaId(file.destPath);
      if (itemById.has(id)) importedIds.push(id);
    }
    // Local imports are explicit: a file stays a loose item unless the user
    // accepted a suggested group or built one manually in the import dialog.
    for (const id of importedIds) state.splitItems[id] = true;

    let grouped = 0;
    for (const group of job.acceptedGroups) {
      const ids = [];
      for (const srcPath of group.paths) {
        const dest = destBySource.get(srcPath.toLowerCase());
        if (!dest) continue;
        const id = mediaId(dest);
        if (itemById.has(id)) ids.push(id);
      }
      const unique = [...new Set(ids)];
      if (unique.length < 2) continue;
      const groupId = 'm_' + shortHash(unique.slice().sort().join('|'));
      if (!state.manualGroups.some((entry) => entry.id === groupId)) {
        state.manualGroups.push({ id: groupId, itemIds: unique, label: group.label, createdAt: nowMs() });
      }
      grouped += 1;
    }
    job.grouped = grouped;

    await saveState();
    rebuildLibrary();
    await saveCache();

    if (job.removeSource) {
      const removable = [];
      for (const file of job.groups[0].files) {
        if (!file.destPath && !file.duplicate) continue;
        // Never recycle files that already live inside a managed media source.
        if (mediaSourceForPath(file.srcPath)) {
          job.removeSkipped += 1;
          continue;
        }
        try {
          const stat = await fsp.stat(file.srcPath);
          if (stat.isFile()) removable.push(file);
          else job.removeSkipped += 1;
        } catch (err) {
          job.removeSkipped += 1;
        }
      }
      const failed = await recycleWindowsFiles([...new Set(removable.map((file) => file.srcPath))]);
      for (const file of removable) {
        if (failed.has(file.srcPath)) job.removeFailed += 1;
        else job.removedOriginal += 1;
      }
    }

    job.library = currentLibrary;
    job.status = 'done';
    job.phase = 'done';
    job.finishedAt = nowMs();
    broadcast({ type: 'import-done', job: importJobPublic(job), library: currentLibrary, state: publicState() });
  } catch (err) {
    job.status = job.cancelled ? 'cancelled' : 'error';
    job.phase = job.status;
    job.error = job.cancelled ? '' : (err.message || String(err));
    job.finishedAt = nowMs();
    if (job.cancelled) {
      await fsp.rm(job.destDir, { recursive: true, force: true }).catch(() => {});
    } else {
      console.error('Local import failed:', err);
    }
    broadcast({ type: job.cancelled ? 'import-cancelled' : 'import-error', job: importJobPublic(job) });
  }
}

function importGroupDir(root, title) {
  const safe = safeFilename(title || '导入', '导入').replace(/[. ]+$/g, '').slice(0, 80) || '导入';
  return path.join(root, safe);
}

async function runImportJob(job, groups) {
  const source = sourceById(job.sourceId);
  if (!source) throw new Error('目标媒体源不存在');
  const root = path.join(source.path, IMPORT_ROOT_NAME);
  await fsp.mkdir(root, { recursive: true });
  job.phase = 'downloading';
  job.groupCount = groups.length;
  job.fileCount = groups.reduce((sum, group) => sum + group.files.length, 0);
  job.bytesTotal = groups.reduce((sum, group) => sum + group.files.reduce((inner, file) => inner + (Number(file.size) || 0), 0), 0);
  broadcast({ type: 'import-start', job: importJobPublic(job) });
  const dedupe = await createImportDedupe(job.sourceId, job.dedupe);
  const importedGroups = [];
  for (let gi = 0; gi < groups.length; gi += 1) {
    if (job.cancelled) throw new Error('已取消');
    const group = groups[gi];
    job.groupIndex = gi;
    const dir = importGroupDir(root, group.title);
    await fsp.mkdir(dir, { recursive: true });
    const destinations = [];
    for (let fi = 0; fi < group.files.length; fi += 1) {
      if (job.cancelled) throw new Error('已取消');
      const file = group.files[fi];
      job.fileIndex = fi;
      job.current = file.name;
      job.phase = 'downloading';
      const name = safeFilename(file.name || path.basename(new URL(file.url).pathname), 'media');
      const dest = uniquePath(dir, name);
      const before = job.bytesDone;
      const result = await downloadToFile(file.url, dest, {
        headers: file.headers || {},
        controller: job.controller,
        onProgress: (received, total) => {
          job.bytesDone = before + received;
          if (total && (!job.bytesTotal || job.bytesTotal < job.bytesDone)) job.bytesTotal = job.bytesDone;
        }
      });
      job.bytesDone = before + result.bytes;
      let duplicate = null;
      try {
        duplicate = await importDuplicateOf(dedupe, dest, result.bytes, file.name);
      } catch (err) {
        duplicate = null;
      }
      if (duplicate) {
        await fsp.rm(dest, { force: true }).catch(() => {});
        job.skipped += 1;
        job.skippedNames.push(file.name);
        broadcast({ type: 'import-progress', job: importJobPublic(job) });
        continue;
      }
      job.imported += 1;
      destinations.push(dest);
      broadcast({ type: 'import-progress', job: importJobPublic(job) });
    }
    importedGroups.push({ ...group, destinations });
  }
  job.phase = 'scanning';
  job.current = '';
  broadcast({ type: 'import-progress', job: importJobPublic(job) });
  const scanDirs = [...new Set(importedGroups.flatMap((group) => group.destinations.map((dest) => path.dirname(dest))))];
  if (scanDirs.length) await scanImportedDirs(job.sourceId, scanDirs);
  await applyImportStacking(job, importedGroups);
  job.library = currentLibrary;
  job.status = 'done';
  job.phase = 'done';
  job.finishedAt = nowMs();
  broadcast({ type: 'import-done', job: importJobPublic(job), library: currentLibrary, state: publicState() });
  return job;
}

function makeLinkImportJob(groups, source, stack, dedupe, status) {
  return {
    id: 'imp_' + crypto.randomBytes(5).toString('hex'),
    mode: 'link',
    status,
    phase: status === 'queued' ? 'queued' : 'starting',
    sourceId: source.id,
    stack: stack !== false,
    groupIndex: 0,
    groupCount: groups.length,
    fileIndex: 0,
    fileCount: groups.reduce((total, group) => total + ((group.files && group.files.length) || 0), 0),
    current: '',
    bytesDone: 0,
    bytesTotal: 0,
    imported: 0,
    failed: 0,
    skipped: 0,
    failedNames: [],
    skippedNames: [],
    dedupe: dedupe !== false && state.settings.dedupeOnImport !== false,
    error: '',
    startedAt: status === 'queued' ? 0 : nowMs(),
    finishedAt: 0,
    queuePosition: 0,
    groups,
    controller: new AbortController(),
    cancelled: false
  };
}

function updateImportQueuePositions() {
  for (let index = 0; index < importQueue.length; index += 1) {
    importQueue[index].queuePosition = index + 1;
  }
}

function launchImportJob(job) {
  job.status = 'running';
  job.phase = 'starting';
  job.startedAt = nowMs();
  job.queuePosition = 0;
  importJob = job;
  runImportJob(job, job.groups).then(() => {
    pumpImportQueue();
  }).catch((err) => {
    job.status = job.cancelled ? 'cancelled' : 'error';
    job.phase = job.status;
    job.error = err.message || String(err);
    job.finishedAt = nowMs();
    if (!job.cancelled) console.error('Import failed:', err);
    broadcast({ type: job.cancelled ? 'import-cancelled' : 'import-error', job: importJobPublic(job) });
    pumpImportQueue();
  });
  return job;
}

function pumpImportQueue() {
  if (importJob && importJob.status === 'running') return;
  const next = importQueue.shift();
  if (!next) return;
  updateImportQueuePositions();
  return launchImportJob(next);
}

function startImportJob(groups, sourceId, stack, dedupe) {
  if (importJob && importJob.status === 'running' && importJob.mode !== 'link') {
    throw new Error('已有导入任务正在进行');
  }
  const source = sourceById(sourceId) || state.sources.find((candidate) => candidate.enabled);
  if (!source) throw new Error('请先添加一个媒体源');
  // 链接导入排队而不是直接拒绝：浏览器里连续点多个直链页时，后一个不会打断前一个。
  if ((importJob && importJob.status === 'running') || importQueue.length) {
    const queued = makeLinkImportJob(groups, source, stack, dedupe, 'queued');
    queued.queuePosition = importQueue.length + 1;
    importQueue.push(queued);
    broadcast({ type: 'import-progress', job: importJobPublic(queued) });
    return queued;
  }
  const job = makeLinkImportJob(groups, source, stack, dedupe, 'running');
  return launchImportJob(job);
}

async function handleApi(req, res, pathname, url) {
  const method = req.method;
  if (pathname === '/api/bootstrap' && method === 'GET') {
    return sendJson(res, 200, {
      version: VERSION,
      state: publicState(),
      currentRoot: state.currentRoot,
      sources: state.sources.map(sourceSummary),
      cache: currentLibrary ? {
        root: currentLibrary.root,
        sources: state.sources.map(sourceSummary),
        scannedAt: currentLibrary.scannedAt,
        count: currentLibrary.items.length,
        stats: currentLibrary.stats
      } : null
    });
  }
  if (pathname === '/api/library' && method === 'GET') {
    if (!currentLibrary) return sendJson(res, 200, { empty: true, root: state.currentRoot, sources: state.sources.map(sourceSummary) });
    return sendJson(res, 200, libraryPayload());
  }
  if (pathname === '/api/scan' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.root) return sendJson(res, 400, { error: '缺少文件夹路径' });
    const result = await addSource(body.root);
    return sendJson(res, 200, { library: libraryPayload(), state: publicState(), source: result.source, existing: result.existing });
  }
  if (pathname === '/api/sources' && method === 'GET') {
    return sendJson(res, 200, { sources: state.sources.map(sourceSummary), library: libraryPayload() });
  }
  if (pathname === '/api/sources/add' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.path) return sendJson(res, 400, { error: '缺少文件夹路径' });
    try {
      const result = await addSource(body.path);
      return sendJson(res, 200, { library: libraryPayload(), state: publicState(), source: result.source, existing: result.existing });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/sources/toggle' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const lib = await setSourceEnabled(String(body.id || ''), !!body.enabled);
      return sendJson(res, 200, { library: libraryPayload(lib), state: publicState() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/sources/remove' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const lib = await removeSource(String(body.id || ''));
      return sendJson(res, 200, { library: libraryPayload(lib), state: publicState() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/sources/rescan' && method === 'POST') {
    const body = await readJsonBody(req);
    const id = String(body.id || '');
    const ids = id ? [id] : state.sources.map((source) => source.id);
    const lib = await scanAllSources({ sourceIds: ids, force: true });
    return sendJson(res, 200, { library: libraryPayload(lib), state: publicState() });
  }
  if (pathname === '/api/sources/reveal' && method === 'POST') {
    const body = await readJsonBody(req);
    try { await revealSource(String(body.id || '')); }
    catch (err) { return sendJson(res, 404, { error: err.message || '无法打开文件夹' }); }
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/sources/merge' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const job = startSourceMerge(String(body.sourceId || ''), String(body.targetId || ''));
      return sendJson(res, 200, { job });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/sources/merge-status' && method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (!mergeJob || (id && mergeJob.id !== id)) return sendJson(res, 404, { error: '合并任务不存在' });
    return sendJson(res, 200, { job: mergeJobPublic(mergeJob), library: mergeJob.status === 'done' || mergeJob.status === 'partial' ? currentLibrary : null, state: publicState() });
  }
  if (pathname === '/api/import/resolve' && method === 'POST') {
    const body = await readJsonBody(req);
    const raw = Array.isArray(body.urls) ? body.urls : [body.url];
    const urls = raw.map((value) => String(value || '').trim()).filter(Boolean);
    if (!urls.length) return sendJson(res, 400, { error: '请粘贴至少一个链接' });
    if (urls.length > 20) return sendJson(res, 400, { error: '一次最多解析 20 个链接' });
    try {
      const groups = await resolveImportUrls(urls, { dataDir: DATA_DIR, gofileToken: String(body.gofileToken || '') });
      const resolveId = 'res_' + crypto.randomBytes(6).toString('hex');
      const now = nowMs();
      for (const [id, entry] of pendingImports) {
        if (now - entry.createdAt > 15 * 60 * 1000) pendingImports.delete(id);
      }
      pendingImports.set(resolveId, { groups, createdAt: now });
      while (pendingImports.size > 20) pendingImports.delete(pendingImports.keys().next().value);
      return sendJson(res, 200, { ok: true, resolveId, groups: sanitizeResolvedGroups(groups) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '解析失败' });
    }
  }
  if (pathname === '/api/local-import/pick' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const paths = Array.isArray(body.paths) && body.paths.length
        ? body.paths
        : await pickMediaFiles();
      const primary = state.sources.find((source) => source.enabled) || state.sources[0] || null;
      if (!paths.length) {
        return sendJson(res, 200, {
          ok: true,
          cancelled: true,
          files: [],
          suggestedGroups: [],
          primarySourceId: primary ? primary.id : ''
        });
      }
      const files = await collectLocalImportFiles(paths);
      return sendJson(res, 200, {
        ok: true,
        files: files.map((file) => ({
          path: file.path,
          name: file.name,
          dir: file.dir,
          size: file.size,
          mtimeMs: file.mtimeMs,
          kind: file.kind
        })),
        suggestedGroups: detectLocalImportGroups(files),
        primarySourceId: primary ? primary.id : ''
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '选择文件失败' });
    }
  }
  if (pathname === '/api/local-import/start' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const job = await startLocalImportJob(body);
      return sendJson(res, 200, { ok: true, job: importJobPublic(job) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || '无法开始本地导入' });
    }
  }
  if (pathname === '/api/import/start' && method === 'POST') {
    const body = await readJsonBody(req);
    let groups = null;
    const resolveId = String(body.resolveId || '');
    if (resolveId && pendingImports.has(resolveId)) {
      groups = pendingImports.get(resolveId).groups;
      pendingImports.delete(resolveId);
    } else if (Array.isArray(body.groups)) {
      groups = body.groups.map((group) => ({
        title: String(group.title || '导入'),
        kind: String(group.kind || 'direct'),
        pageUrl: String(group.pageUrl || ''),
        files: (Array.isArray(group.files) ? group.files : []).map((file) => ({
          url: String(file.url || ''),
          name: String(file.name || ''),
          size: Number(file.size) || 0,
          type: String(file.type || ''),
          headers: {}
        }))
      }));
    }
    if (!groups || !groups.length) return sendJson(res, 400, { error: '请先解析链接' });
    for (const group of groups) {
      if (!group.files.length) return sendJson(res, 400, { error: '有一个分组没有文件' });
      for (const file of group.files) {
        if (!isSafeRemoteUrl(file.url)) return sendJson(res, 400, { error: '包含不安全的下载地址' });
      }
    }
    try {
      const job = startImportJob(groups, String(body.sourceId || ''), body.stack !== false, body.dedupe !== false);
      return sendJson(res, 200, { ok: true, job: importJobPublic(job), queue: importQueue.map((queued) => importJobPublic(queued)) });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/import/status' && method === 'GET') {
    if (!importJob) return sendJson(res, 404, { error: '没有导入任务' });
    return sendJson(res, 200, {
      job: importJobPublic(importJob),
      queue: importQueue.map((queued) => importJobPublic(queued)),
      library: importJob.status === 'done' ? libraryPayload() : null,
      state: publicState()
    });
  }
  if (pathname === '/api/import/upload/begin' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const job = await beginUploadJob(body);
      return sendJson(res, 200, {
        ok: true,
        uploadId: job.id,
        job: importJobPublic(job),
        source: sourceSummary(sourceById(job.sourceId))
      });
    } catch (err) {
      return sendJson(res, 409, { error: err.message || '无法开始上传' });
    }
  }
  if (pathname === '/api/import/upload/chunk' && method === 'POST') {
    const job = activeUploadJob(url.searchParams.get('uploadId') || '');
    if (!job) return sendJson(res, 404, { error: '上传任务不存在或已结束' });
    if (job.mode !== 'upload') return sendJson(res, 400, { error: '不是上传任务' });
    if (job.status !== 'running') return sendJson(res, 409, { error: '上传任务已结束', job: importJobPublic(job) });
    const gi = Number(url.searchParams.get('gi'));
    const fi = Number(url.searchParams.get('fi'));
    const offset = Number(url.searchParams.get('offset'));
    if (!Number.isInteger(gi) || !Number.isInteger(fi) || !Number.isInteger(offset) || gi < 0 || fi < 0 || offset < 0) {
      return sendJson(res, 400, { error: '上传位置不合法' });
    }
    let buffer;
    try {
      buffer = await readBinaryBody(req, MAX_UPLOAD_CHUNK);
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message });
    }
    if (!buffer.length) return sendJson(res, 400, { error: '上传内容为空' });
    try {
      const file = await writeUploadChunk(job, gi, fi, offset, buffer);
      broadcast({ type: 'import-progress', job: importJobPublic(job) });
      return sendJson(res, 200, { ok: true, received: file.received, size: file.size });
    } catch (err) {
      return sendJson(res, err.status || 400, { error: err.message, received: err.received });
    }
  }
  if (pathname === '/api/import/upload/skip' && method === 'POST') {
    const body = await readJsonBody(req);
    const job = activeUploadJob(String(body.uploadId || ''));
    if (!job) return sendJson(res, 404, { error: '上传任务不存在或已结束' });
    const gi = Number(body.gi);
    const fi = Number(body.fi);
    if (!Number.isInteger(gi) || !Number.isInteger(fi) || gi < 0 || fi < 0) {
      return sendJson(res, 400, { error: '上传位置不合法' });
    }
    try {
      await skipUploadFile(job, gi, fi, body.error);
      return sendJson(res, 200, { ok: true, job: importJobPublic(job) });
    } catch (err) {
      return sendJson(res, 409, { error: err.message || '无法跳过该文件' });
    }
  }
  if (pathname === '/api/import/upload/finish' && method === 'POST') {
    const body = await readJsonBody(req);
    const job = activeUploadJob(String(body.uploadId || ''));
    if (!job) return sendJson(res, 404, { error: '上传任务不存在或已结束' });
    if (job.mode !== 'upload') return sendJson(res, 400, { error: '不是上传任务' });
    if (job.status !== 'running') return sendJson(res, 409, { error: '上传任务已结束', job: importJobPublic(job) });
    try {
      await finishUploadJob(job);
      await cleanupUploadDir(job);
      return sendJson(res, 200, { ok: true, job: importJobPublic(job), library: libraryPayload(), state: publicState() });
    } catch (err) {
      job.status = job.cancelled ? 'cancelled' : 'error';
      job.phase = job.status;
      job.error = err.message || String(err);
      job.finishedAt = nowMs();
      await cleanupUploadDir(job);
      if (!job.cancelled) console.error('Upload import failed:', err);
      broadcast({ type: job.cancelled ? 'import-cancelled' : 'import-error', job: importJobPublic(job) });
      return sendJson(res, 400, { error: job.error, job: importJobPublic(job) });
    }
  }
  if (pathname === '/api/import/upload/abort' && method === 'POST') {
    const body = await readJsonBody(req);
    const job = activeUploadJob(String(body.uploadId || ''));
    if (!job) return sendJson(res, 404, { error: '上传任务不存在或已结束' });
    if (job.mode !== 'upload') return sendJson(res, 400, { error: '不是上传任务' });
    if (job.status === 'running') await abortUploadJob(job);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/import/cancel' && method === 'POST') {
    if (!importJob || importJob.status !== 'running') return sendJson(res, 404, { error: '没有正在进行的导入' });
    if (importJob.mode === 'upload') {
      await abortUploadJob(importJob);
      return sendJson(res, 200, { ok: true });
    }
    importJob.cancelled = true;
    importJob.controller.abort();
    importJob.status = 'cancelled';
    importJob.phase = 'cancelled';
    importJob.finishedAt = nowMs();
    broadcast({ type: 'import-cancelled', job: importJobPublic(importJob) });
    pumpImportQueue();
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/pick-folder' && method === 'POST') {
    try {
      const picked = await pickFolder();
      return sendJson(res, 200, { path: picked });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }
  if (pathname === '/api/open-browser' && method === 'POST') {
    const body = await readJsonBody(req);
    const browser = String((body && body.browser) || 'edge').toLowerCase();
    if (browser !== 'edge' && browser !== 'chrome') {
      return sendJson(res, 400, { error: '不支持的浏览器' });
    }
    if (!openBrowser(URL_BASE, browser)) {
      return sendJson(res, 404, { error: (browser === 'edge' ? '没有找到 Microsoft Edge' : '没有找到 Google Chrome') + '，请手动打开 ' + URL_BASE });
    }
    return sendJson(res, 200, { ok: true, browser, url: URL_BASE });
  }
  if (pathname === '/api/settings' && method === 'POST') {
    const body = await readJsonBody(req);
    const patch = body && typeof body === 'object' ? body : {};
    const beforeWatch = state.settings.watchFolder;
    state.settings = deepMerge(state.settings, patch);
    state.settings.imageDuration = clip(state.settings.imageDuration, 1, 120);
    state.settings.hoverDelay = clip(state.settings.hoverDelay, 0, 2000);
    state.settings.volume = clip(state.settings.volume, 0, 1);
    state.settings.random.strength = clip(state.settings.random.strength, 0, 1);
    if (!['all', 'image', 'video'].includes(state.settings.random.type)) state.settings.random.type = 'all';
    if (!['any', 'short', 'medium', 'long', 'verylong'].includes(state.settings.random.duration)) state.settings.random.duration = 'any';
    if (!['random', 'newer', 'older'].includes(state.settings.random.recency)) state.settings.random.recency = 'random';
    if (!['random', 'favorite', 'rare', 'skipped', 'avoidskipped'].includes(state.settings.random.affinity)) state.settings.random.affinity = 'random';
    if (!['group', 'all'].includes(state.settings.random.stackMode)) state.settings.random.stackMode = 'group';
    if (!['dark', 'light'].includes(state.settings.theme)) state.settings.theme = 'dark';
    state.settings.privacyMode = !!state.settings.privacyMode;
    state.settings.backgroundMode = state.settings.backgroundMode !== false;
    state.settings.gridLayout = state.settings.gridLayout === 'flow' ? 'flow' : 'grid';
    await saveState();
    if (beforeWatch !== state.settings.watchFolder) {
      if (state.settings.watchFolder) { unwatchableSources.clear(); setupWatchers(); }
      else closeWatchers();
    }
    if (state.settings.showBlocked !== undefined && currentLibrary) {
      currentLibrary.stats = computeStats(currentLibrary.items, currentLibrary.stacks);
    }
    return sendJson(res, 200, { settings: state.settings });
  }
  if (pathname === '/api/like' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!body.id) return sendJson(res, 400, { error: '缺少 id' });
    if (body.value) state.likes[body.id] = { at: nowMs(), path: itemById.get(body.id)?.path || '' };
    else delete state.likes[body.id];
    state.lastPlayedId = body.id;
    await saveState();
    return sendJson(res, 200, { ok: true, liked: !!body.value });
  }
  if (pathname === '/api/block' && method === 'POST') {
    const body = await readJsonBody(req);
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.id]).map((id) => String(id || '')).filter(Boolean))];
    if (!ids.length) return sendJson(res, 400, { error: '缺少 id' });
    const value = !!body.value;
    for (const id of ids) {
      if (value) state.blocks[id] = { at: nowMs(), path: itemById.get(id)?.path || '' };
      else delete state.blocks[id];
    }
    await saveState();
    if (currentLibrary) currentLibrary.stats = computeStats(currentLibrary.items, currentLibrary.stacks);
    return sendJson(res, 200, { ok: true, blocked: value, ids, count: ids.length });
  }
  if (pathname === '/api/stats' && method === 'POST') {
    const body = await readJsonBody(req);
    const id = String(body.id || '');
    const event = String(body.event || '');
    const field = { play: 'plays', open: 'opens', skip: 'skips' }[event];
    if (!id || !field) return sendJson(res, 400, { error: '无效的统计事件' });
    if (!itemById.has(id)) return sendJson(res, 404, { error: '媒体不存在' });
    const stat = state.mediaStats[id] || { plays: 0, opens: 0, skips: 0, lastPlayedAt: 0, lastOpenedAt: 0, lastSkippedAt: 0 };
    stat[field] = (Number(stat[field]) || 0) + 1;
    const stamp = event === 'play' ? 'lastPlayedAt' : (event === 'open' ? 'lastOpenedAt' : 'lastSkippedAt');
    stat[stamp] = nowMs();
    state.mediaStats[id] = stat;
    if (event === 'play') state.lastPlayedId = id;
    await saveState();
    return sendJson(res, 200, { ok: true, stat });
  }
  if (pathname === '/api/metadata' && method === 'POST') {
    const body = await readJsonBody(req);
    const updates = Array.isArray(body.updates) ? body.updates : [];
    let changed = false;
    for (const update of updates) {
      const item = itemById.get(update.id);
      if (!item) continue;
      if (Number.isFinite(Number(update.duration))) item.duration = Number(update.duration);
      if (Number.isFinite(Number(update.width))) item.width = Number(update.width);
      if (Number.isFinite(Number(update.height))) item.height = Number(update.height);
      changed = true;
    }
    if (changed && currentLibrary) {
      currentLibrary.stats = computeStats(currentLibrary.items, currentLibrary.stacks);
      await saveCache();
    }
    return sendJson(res, 200, { ok: changed });
  }
  if (pathname === '/api/groups/merge' && method === 'POST') {
    const body = await readJsonBody(req);
    const ids = [...new Set(Array.isArray(body.ids) ? body.ids : [])].filter((id) => itemById.has(id));
    if (ids.length < 2) return sendJson(res, 400, { error: '至少选择两项' });
    state.manualGroups = state.manualGroups.map((group) => {
      const kept = group.itemIds.filter((id) => !ids.includes(id));
      return { ...group, itemIds: kept };
    }).filter((group) => group.itemIds.length >= 2);
    const groupId = 'm_' + shortHash(ids.slice().sort().join('|'));
    state.manualGroups.push({ id: groupId, itemIds: ids, createdAt: nowMs() });
    for (const id of ids) {
      delete state.splitItems[id];
      delete state.dissolvedStacks[id];
    }
    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/groups/split' && method === 'POST') {
    const body = await readJsonBody(req);
    const stackId = String(body.stackId || '');
    const stack = currentLibrary ? currentLibrary.stacks.find((s) => s.id === stackId) : null;
    if (!stack) return sendJson(res, 404, { error: '分组不存在' });
    if (stack.auto) {
      state.dissolvedStacks[stackId] = true;
    } else {
      state.manualGroups = state.manualGroups.filter((group) => {
        const ids = [...new Set(group.itemIds)].sort().join('|');
        return 'm_' + shortHash(ids) !== stackId;
      });
      for (const id of stack.itemIds) state.splitItems[id] = true;
    }
    delete state.stackNames[stackId];
    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/groups/rename' && method === 'POST') {
    const body = await readJsonBody(req);
    const stackId = String(body.stackId || '');
    const stack = currentLibrary ? currentLibrary.stacks.find((s) => s.id === stackId) : null;
    if (!stack) return sendJson(res, 404, { error: '分组不存在' });
    const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    if (name) state.stackNames[stackId] = name;
    else delete state.stackNames[stackId];
    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib, name: name || stack.label });
  }
  if (pathname === '/api/groups/cover' && method === 'POST') {
    const body = await readJsonBody(req);
    const stackId = String(body.stackId || '');
    const id = String(body.id || '');
    const stack = currentLibrary ? currentLibrary.stacks.find((s) => s.id === stackId) : null;
    if (!stack || !stack.itemIds.includes(id)) return sendJson(res, 400, { error: '无效的封面' });
    state.stackCovers[stackId] = id;
    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/groups/add' && method === 'POST') {
    const body = await readJsonBody(req);
    const rawIds = Array.isArray(body.ids) ? body.ids : [body.id];
    const ids = [...new Set(rawIds.map((value) => String(value || '')))].filter((id) => id && itemById.has(id));
    if (!ids.length) return sendJson(res, 400, { error: '拖动的媒体不存在' });
    const targetStackId = String(body.targetStackId || '');
    const targetId = String(body.targetId || '');
    const targetStack = targetStackId && currentLibrary ? currentLibrary.stacks.find((stack) => stack.id === targetStackId) : null;
    const targetItem = targetId ? itemById.get(targetId) : null;
    if (!targetStack && !targetItem) return sendJson(res, 404, { error: '目标分组或媒体不存在' });

    const adding = targetStack
      ? ids.filter((id) => !targetStack.itemIds.includes(id))
      : ids.filter((id) => id !== targetItem.id);
    if (!adding.length) return sendJson(res, 200, { library: currentLibrary });

    let members;
    let label;
    let coverId;
    let createdAt;
    if (targetStack) {
      members = [...new Set(targetStack.itemIds.concat(adding))];
      label = targetStack.auto ? targetStack.label : (targetStack.label || '手动组合');
      coverId = members.includes(targetStack.coverId) ? targetStack.coverId : members[0];
      createdAt = targetStack.createdAt || nowMs();
    } else {
      members = [targetItem.id, ...adding];
      label = '手动组合';
      coverId = targetItem.id;
      createdAt = Math.min(...members.map((id) => getTime(itemById.get(id))));
    }
    if (members.length < 2) return sendJson(res, 400, { error: '至少需要两项媒体' });

    // Pull the dragged items out of their previous manual groups, but keep the
    // untouched members together when that group still has two or more items.
    state.manualGroups = state.manualGroups
      .map((group) => ({ ...group, itemIds: group.itemIds.filter((id) => !adding.includes(id)) }))
      .filter((group) => group.itemIds.length >= 2);
    // Adding to a manual stack replaces that stack with the expanded member set.
    if (targetStack && !targetStack.auto) {
      state.manualGroups = state.manualGroups.filter((group) => group.id !== targetStack.id);
    }
    if (targetItem) {
      state.manualGroups = state.manualGroups
        .map((group) => ({ ...group, itemIds: group.itemIds.filter((id) => id !== targetItem.id) }))
        .filter((group) => group.itemIds.length >= 2);
    }

    const groupId = 'm_' + shortHash(members.slice().sort().join('|'));
    const customName = targetStack && typeof state.stackNames[targetStack.id] === 'string' ? state.stackNames[targetStack.id] : '';
    if (targetStack && targetStack.id !== groupId) {
      delete state.stackCovers[targetStack.id];
      delete state.stackNames[targetStack.id];
    }
    if (customName) state.stackNames[groupId] = customName;
    if (coverId) state.stackCovers[groupId] = coverId;
    state.manualGroups.push({ id: groupId, itemIds: members, label, createdAt });
    for (const id of members) delete state.splitItems[id];

    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/groups/remove' && method === 'POST') {
    const body = await readJsonBody(req);
    const stackId = String(body.stackId || '');
    const id = String(body.id || '');
    const stack = currentLibrary ? currentLibrary.stacks.find((candidate) => candidate.id === stackId) : null;
    if (!stack || !stack.itemIds.includes(id)) return sendJson(res, 400, { error: '分组或媒体不存在' });

    if (stack.auto) {
      state.splitItems[id] = true;
      if (state.stackCovers[stack.id] === id) delete state.stackCovers[stack.id];
    } else {
      const remaining = stack.itemIds.filter((itemId) => itemId !== id);
      state.manualGroups = state.manualGroups.filter((group) => group.id !== stack.id);
      if (remaining.length >= 2) {
        const newId = 'm_' + shortHash(remaining.slice().sort().join('|'));
        state.manualGroups.push({
          id: newId,
          itemIds: remaining,
          label: stack.label || '手动组合',
          createdAt: stack.createdAt || nowMs()
        });
        if (stack.coverId && remaining.includes(stack.coverId)) state.stackCovers[newId] = stack.coverId;
        if (state.stackNames[stack.id]) state.stackNames[newId] = state.stackNames[stack.id];
      } else {
        for (const itemId of remaining) state.splitItems[itemId] = true;
      }
      delete state.stackCovers[stack.id];
      delete state.stackNames[stack.id];
      state.splitItems[id] = true;
    }

    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/groups/reset' && method === 'POST') {
    state.manualGroups = [];
    state.dissolvedStacks = {};
    state.splitItems = {};
    state.stackCovers = {};
    state.stackNames = {};
    await saveState();
    const lib = rebuildLibrary();
    if (lib) await saveCache();
    return sendJson(res, 200, { library: lib });
  }
  if (pathname === '/api/reset' && method === 'POST') {
    const body = await readJsonBody(req);
    const scope = body.scope || 'state';
    if (scope === 'library') {
      state = normalizeState({ ...state, sources: [], currentRoot: null });
      currentLibrary = null;
      sourceLibraries.clear();
      itemById = new Map();
      closeWatchers();
      await atomicWrite(CACHE_FILE, '{}').catch(() => {});
    } else if (scope === 'all') {
      state = defaultState();
      currentLibrary = null;
      sourceLibraries.clear();
      itemById = new Map();
      closeWatchers();
      await atomicWrite(CACHE_FILE, '{}').catch(() => {});
    } else if (scope === 'stats') {
      state.mediaStats = {};
    } else {
      state.likes = {};
      state.blocks = {};
      state.manualGroups = [];
      state.dissolvedStacks = {};
      state.splitItems = {};
      state.stackCovers = {};
    }
    await saveState();
    if (currentLibrary) rebuildLibrary();
    return sendJson(res, 200, { state: publicState(), library: currentLibrary });
  }
  if (pathname === '/api/ai/status' && method === 'GET') {
    try { return sendJson(res, 200, await aiStatusPayload()); }
    catch (err) { return sendJson(res, 500, { error: err.message }); }
  }
  if (pathname === '/api/ai/settings' && method === 'POST') {
    const body = await readJsonBody(req);
    const before = state.settings.ai.enabled;
    if (body.enabled !== undefined) state.settings.ai.enabled = !!body.enabled;
    if (body.indexImages !== undefined) state.settings.ai.indexImages = !!body.indexImages;
    if (body.indexVideos !== undefined) state.settings.ai.indexVideos = !!body.indexVideos;
    if (typeof body.model === 'string' && body.model.trim()) state.settings.ai.model = body.model.trim().slice(0, 120);
    await saveState();
    if (before && !state.settings.ai.enabled) await ai.stop();
    try { return sendJson(res, 200, { settings: state.settings.ai, status: await aiStatusPayload() }); }
    catch (err) { return sendJson(res, 200, { settings: state.settings.ai, status: { error: err.message } }); }
  }
  if (pathname === '/api/ai/start' && method === 'POST') {
    try { await ai.start(); return sendJson(res, 200, { ok: true, status: await aiStatusPayload() }); }
    catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/ai/stop' && method === 'POST') {
    await ai.stop();
    try { return sendJson(res, 200, { ok: true, status: await aiStatusPayload() }); }
    catch (err) { return sendJson(res, 200, { ok: true }); }
  }
  if (pathname === '/api/ai/warm' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const result = await ai.warm(body.mode === 'full' ? 'full' : 'text');
      return sendJson(res, 200, { ok: true, result, status: await aiStatusPayload() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/ai/release' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const result = await ai.release(body.mode || 'all');
      return sendJson(res, 200, { ok: true, result, status: await aiStatusPayload() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/ai/index' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    const items = aiIndexItems();
    if (!items.length) return sendJson(res, 400, { error: '媒体库里还没有可索引的图片或视频' });
    try {
      const result = await ai.index(items, !!body.force);
      if (result && result.ok !== false) {
        waitForAiJob()
          .then(() => queueAutoTrackTags(items.map((item) => item.id)))
          .catch((err) => console.error('自动跟踪标签失败:', err.message));
      }
      return sendJson(res, 200, { ok: true, result, status: await aiStatusPayload() });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/ai/job' && method === 'GET') {
    try { return sendJson(res, 200, await ai.job()); }
    catch (err) { return sendJson(res, 500, { error: err.message }); }
  }
  if (pathname === '/api/ai/cancel' && method === 'POST') {
    try { return sendJson(res, 200, await ai.cancel()); }
    catch (err) { return sendJson(res, 500, { error: err.message }); }
  }
  if (pathname === '/api/ai/tag/preview' && method === 'POST') {
    const body = await readJsonBody(req);
    const ctx = aiTagContext(String(body.tagId || ''));
    if (!ctx) return sendJson(res, 404, { error: '标签不存在' });
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const result = await ai.scoreTag({
        name: ctx.tag.name,
        manualIds: ctx.manualIds,
        negativeIds: ctx.negativeIds,
        threshold: body.threshold,
        visualWeight: body.visualWeight
      });
      if (result && result.ok === false) return sendJson(res, 400, { error: result.error || '无法计算标签' });
      return sendJson(res, 200, { tag: ctx.tag, manualCount: ctx.manualIds.length, preview: result });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/ai/tag/apply' && method === 'POST') {
    const body = await readJsonBody(req);
    const ctx = aiTagContext(String(body.tagId || ''));
    if (!ctx) return sendJson(res, 404, { error: '标签不存在' });
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const preview = await ai.scoreTag({
        name: ctx.tag.name,
        manualIds: ctx.manualIds,
        negativeIds: ctx.negativeIds,
        threshold: body.threshold,
        visualWeight: body.visualWeight
      });
      if (preview && preview.ok === false) return sendJson(res, 400, { error: preview.error || '无法计算标签' });
      const above = new Set((preview.aboveIds || []).filter((id) => itemById.has(id)));
      let applied = 0;
      let removed = 0;
      for (const id of above) {
        if (!state.itemTags[id]) state.itemTags[id] = {};
        if (state.itemTags[id][ctx.tag.id] !== 'manual') {
          state.itemTags[id][ctx.tag.id] = 'weak';
          applied += 1;
        }
      }
      for (const [id, map] of Object.entries(state.itemTags || {})) {
        if (map && map[ctx.tag.id] === 'weak' && !above.has(id)) {
          delete map[ctx.tag.id];
          removed += 1;
          if (!Object.keys(map).length) delete state.itemTags[id];
        }
      }
      await saveState();
      return sendJson(res, 200, {
        tag: ctx.tag,
        applied,
        removed,
        threshold: preview.threshold,
        above: preview.above,
        tags: state.tags,
        itemTags: state.itemTags
      });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  }
  if (pathname === '/api/ai/search-stream' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    const query = String(body.query || '').trim();
    if (!query) return sendJson(res, 400, { error: '请输入搜索词' });
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no'
    });
    let closed = false;
    res.on('close', () => { closed = true; });
    try {
      for await (const event of ai.searchStream({ query, limit: body.limit, batchSize: body.batchSize })) {
        if (closed) break;
        res.write(JSON.stringify(event) + '\n');
      }
    } catch (err) {
      if (!closed) {
        try { res.write(JSON.stringify({ type: 'error', error: err.message }) + '\n'); } catch (writeErr) { /* ignore */ }
      }
    } finally {
      if (!closed) {
        try { res.end(); } catch (endErr) { /* ignore */ }
      }
    }
    return;
  }
  if (pathname === '/api/ai/search' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const result = await ai.search({ query: String(body.query || ''), limit: body.limit });
      if (result && result.ok === false) return sendJson(res, 400, { error: result.error || '搜索失败' });
      return sendJson(res, 200, result);
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/ai/similar' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const result = await ai.similar({ id: String(body.id || ''), limit: body.limit });
      if (result && result.ok === false) return sendJson(res, 400, { error: result.error || '无法查找相似媒体' });
      return sendJson(res, 200, result);
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/ai/duplicates' && method === 'POST') {
    const body = await readJsonBody(req);
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const result = await ai.duplicates({ threshold: body.threshold });
      if (result && result.ok === false) return sendJson(res, 400, { error: result.error || '无法检查重复媒体' });
      return sendJson(res, 200, result);
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/ai/map' && method === 'POST') {
    if (!state.settings.ai.enabled) return sendJson(res, 400, { error: '请先开启 AI 语义模块' });
    try {
      const body = await readJsonBody(req);
      const dims = Number(body.dims) === 3 ? 3 : 2;
      const result = await ai.map({ dims, force: body.force === true });
      if (result && result.ok === false) return sendJson(res, 400, { error: result.error || '无法生成语义地图' });
      return sendJson(res, 200, result);
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/ai/install' && method === 'GET') {
    return sendJson(res, 200, ai.installInfo());
  }
  if (pathname === '/api/ai/install' && method === 'POST') {
    try {
      const result = await ai.install();
      return sendJson(res, 200, { ...result, status: ai.installInfo() });
    } catch (err) { return sendJson(res, 400, { error: err.message }); }
  }
  if (pathname === '/api/tags' && method === 'GET') {
    return sendJson(res, 200, { tags: state.tags, itemTags: state.itemTags });
  }
  if (pathname === '/api/tags' && method === 'POST') {
    const body = await readJsonBody(req);
    const action = String(body.action || 'create');
    if (action === 'create') {
      if (state.tags.length >= 200) return sendJson(res, 400, { error: '标签数量已达上限（200 个）' });
      let name;
      try { name = normalizeTagName(body.name); }
      catch (err) { return sendJson(res, 400, { error: err.message }); }
      if (tagByName(name)) return sendJson(res, 409, { error: '已经有同名标签：' + name });
      const tag = { id: 't_' + crypto.randomBytes(5).toString('hex'), name, color: normalizeTagColor(body.color), createdAt: nowMs(), autoTrack: false };
      state.tags.push(tag);
      await saveState();
      return sendJson(res, 200, { tag, tags: state.tags, itemTags: state.itemTags });
    }
    if (action === 'rename') {
      const tag = state.tags.find((item) => item.id === String(body.id || ''));
      if (!tag) return sendJson(res, 404, { error: '标签不存在' });
      let name;
      try { name = normalizeTagName(body.name); }
      catch (err) { return sendJson(res, 400, { error: err.message }); }
      const duplicate = tagByName(name, tag.id);
      if (duplicate) return sendJson(res, 409, { error: '已经有同名标签：' + name });
      tag.name = name;
      if (body.color) tag.color = normalizeTagColor(body.color);
      await saveState();
      return sendJson(res, 200, { tag, tags: state.tags, itemTags: state.itemTags });
    }
    if (action === 'track') {
      const tag = state.tags.find((item) => item.id === String(body.id || ''));
      if (!tag) return sendJson(res, 404, { error: '标签不存在' });
      tag.autoTrack = body.value !== false;
      await saveState();
      return sendJson(res, 200, { tag, tags: state.tags, itemTags: state.itemTags });
    }
    if (action === 'delete') {
      const id = String(body.id || '');
      const tag = state.tags.find((item) => item.id === id);
      if (!tag) return sendJson(res, 404, { error: '标签不存在' });
      state.tags = state.tags.filter((item) => item.id !== id);
      let removed = 0;
      for (const [mediaId, map] of Object.entries(state.itemTags || {})) {
        if (map && map[id]) { delete map[id]; removed += 1; }
        if (map && !Object.keys(map).length) delete state.itemTags[mediaId];
      }
      await saveState();
      return sendJson(res, 200, { ok: true, removed, tags: state.tags, itemTags: state.itemTags });
    }
    if (action === 'clear-weak') {
      const removed = clearWeakTags();
      await saveState();
      return sendJson(res, 200, { ok: true, removed, tags: state.tags, itemTags: state.itemTags });
    }
    if (action === 'clear-weak-media') {
      const rawIds = Array.isArray(body.ids) ? body.ids : [];
      const ids = [...new Set(rawIds.map((value) => String(value || '')))].filter((id) => id && itemById.has(id)).slice(0, 1000);
      let removed = 0;
      for (const id of ids) {
        const map = state.itemTags[id];
        if (!map) continue;
        for (const [tagId, mode] of Object.entries(map)) {
          if (mode !== 'weak') continue;
          delete map[tagId];
          removed += 1;
        }
        if (!Object.keys(map).length) delete state.itemTags[id];
      }
      if (removed) await saveState();
      return sendJson(res, 200, { ok: true, removed, tags: state.tags, itemTags: state.itemTags });
    }
    return sendJson(res, 400, { error: '未知的标签操作' });
  }
  if (pathname === '/api/tags/assign' && method === 'POST') {
    const body = await readJsonBody(req);
    const tag = state.tags.find((item) => item.id === String(body.tagId || ''));
    if (!tag) return sendJson(res, 404, { error: '标签不存在' });
    const rawIds = Array.isArray(body.ids) ? body.ids : [body.id];
    const ids = [...new Set(rawIds.map((value) => String(value || '')))].filter((id) => id && itemById.has(id)).slice(0, 1000);
    if (!ids.length) return sendJson(res, 400, { error: '媒体不存在' });
    const value = !!body.value;
    const mode = body.mode === 'weak' ? 'weak' : 'manual';
    for (const id of ids) {
      if (value) {
        if (!state.itemTags[id]) state.itemTags[id] = {};
        if (state.itemTags[id][tag.id] !== 'manual') state.itemTags[id][tag.id] = mode;
      } else if (state.itemTags[id]) {
        delete state.itemTags[id][tag.id];
        if (!Object.keys(state.itemTags[id]).length) delete state.itemTags[id];
      }
    }
    await saveState();
    return sendJson(res, 200, { tag, tags: state.tags, itemTags: state.itemTags });
  }
  if (pathname === '/api/tags/auto' && method === 'POST') {
    const result = applyWeakTags();
    await saveState();
    return sendJson(res, 200, result);
  }
  if (pathname === '/api/features' && method === 'GET') {
    const imageCount = currentLibrary ? currentLibrary.items.filter((item) => item.kind === 'image').length : 0;
    const indexed = currentLibrary
      ? currentLibrary.items.filter((item) => item.kind === 'image' && state.mediaHashes[item.id]).length
      : Object.keys(state.mediaHashes).length;
    return sendJson(res, 200, { features: state.mediaHashes, imageCount, indexed });
  }
  if (pathname === '/api/features' && method === 'POST') {
    const body = await readJsonBody(req);
    const raw = body && body.features;
    const entries = Array.isArray(raw)
      ? raw.filter((entry) => entry && entry.id).map((entry) => [String(entry.id), entry])
      : Object.entries(raw && typeof raw === 'object' ? raw : {});
    let saved = 0;
    for (const [id, value] of entries.slice(0, 500)) {
      if (!itemById.has(id) || !value || typeof value !== 'object') continue;
      const hash = String(value.hash || '').toLowerCase();
      if (!/^[0-9a-f]{16}$/.test(hash)) continue;
      state.mediaHashes[id] = {
        hash,
        color: String(value.color || '').replace('#', '').toLowerCase().slice(0, 6),
        width: Math.max(0, Math.round(Number(value.width) || 0)),
        height: Math.max(0, Math.round(Number(value.height) || 0)),
        at: nowMs()
      };
      saved += 1;
    }
    if (saved) await saveState();
    return sendJson(res, 200, { saved, indexed: Object.keys(state.mediaHashes).length });
  }
  if (pathname === '/api/extension' && method === 'GET') {
    return sendJson(res, 200, { path: EXTENSION_DIR, exists: fs.existsSync(path.join(EXTENSION_DIR, 'manifest.json')) });
  }
  if (pathname === '/api/extension/install' && method === 'POST') {
    const body = await readJsonBody(req);
    try {
      const result = prepareExtensionInstall(String(body.browser || 'edge').toLowerCase());
      return sendJson(res, 200, result);
    } catch (err) {
      return sendJson(res, 404, { error: err.message || '无法准备插件安装' });
    }
  }
  if (pathname === '/api/thumbs' && method === 'DELETE') {
    const removed = await clearThumbFiles();
    return sendJson(res, 200, { ok: true, removed });
  }
  if (pathname === '/api/trash/add' && method === 'POST') {
    const body = await readJsonBody(req);
    const rawIds = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
    const ids = [...new Set(rawIds.map((value) => String(value || '')).filter(Boolean))];
    const existing = new Set((state.trash || []).map((entry) => entry.id));
    const entries = [];
    for (const id of ids) {
      if (existing.has(id)) continue;
      const item = itemById.get(id);
      if (!item) continue;
      if (!mediaSourceForPath(item.path)) continue;
      entries.push(trashEntryForItem(item));
      existing.add(id);
    }
    if (entries.length) {
      state.trash = [...entries, ...(state.trash || [])].slice(0, 5000);
      await saveState();
      rebuildLibrary();
      broadcast({ type: 'trash-update', trash: state.trash, library: currentLibrary, state: publicState() });
    }
    return sendJson(res, 200, { ok: true, added: entries.length, trash: state.trash, library: currentLibrary, state: publicState() });
  }
  if (pathname === '/api/trash/restore' && method === 'POST') {
    const body = await readJsonBody(req);
    const rawIds = Array.isArray(body.ids) ? body.ids : (body.id ? [body.id] : []);
    const ids = new Set(rawIds.map((value) => String(value || '')).filter(Boolean));
    const before = (state.trash || []).length;
    state.trash = (state.trash || []).filter((entry) => !ids.has(entry.id));
    const restored = before - state.trash.length;
    if (restored) {
      await saveState();
      rebuildLibrary();
      broadcast({ type: 'trash-update', trash: state.trash, library: currentLibrary, state: publicState() });
    }
    return sendJson(res, 200, { ok: true, restored, trash: state.trash, library: currentLibrary, state: publicState() });
  }
  if (pathname === '/api/trash/empty' && method === 'POST') {
    try {
      const result = await emptyTrashEntries();
      return sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || '无法删除媒体' });
    }
  }
  if (pathname === '/api/reveal' && method === 'POST') {
    const body = await readJsonBody(req);
    const item = itemById.get(body.id);
    if (!item) return sendJson(res, 404, { error: '媒体不存在' });
    try { await openInExplorer(item.path); }
    catch (err) { return sendJson(res, 404, { error: err.message || '无法打开资源管理器' }); }
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/open' && method === 'POST') {
    const body = await readJsonBody(req);
    const item = itemById.get(body.id);
    if (!item) return sendJson(res, 404, { error: '媒体不存在' });
    openWithDefault(item.path);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/status' && method === 'GET') {
    return sendJson(res, 200, {
      version: VERSION,
      root: state.currentRoot,
      sources: state.sources.map(sourceSummary),
      scanning: !!scanPromise,
      count: currentLibrary ? currentLibrary.items.length : 0,
      sse: sseClients.size,
      watcher: watchers.size > 0
    });
  }
  if (pathname === '/api/events' && method === 'GET') {
    return handleSse(req, res);
  }
  return sendJson(res, 404, { error: '未知接口' });
}

function normalizeTagName(value) {
  const name = String(value || '').trim().replace(/\s+/g, ' ').slice(0, 24);
  if (!name) throw new Error('标签名称不能为空');
  return name;
}

function tagByName(name, exceptId) {
  const lower = name.toLowerCase();
  return state.tags.find((tag) => tag.id !== exceptId && tag.name.toLowerCase() === lower);
}

function clearWeakTags(tagId) {
  let removed = 0;
  for (const [mediaId, map] of Object.entries(state.itemTags || {})) {
    if (!map || (tagId && !map[tagId])) continue;
    for (const [id, mode] of Object.entries(map)) {
      if (mode !== 'weak' || (tagId && id !== tagId)) continue;
      delete map[id];
      removed += 1;
    }
    if (!Object.keys(map).length) delete state.itemTags[mediaId];
  }
  return removed;
}

function hashDistance(a, b) {
  try {
    let value = BigInt('0x' + a) ^ BigInt('0x' + b);
    let count = 0;
    while (value) { value &= value - 1n; count += 1; }
    return count;
  } catch (err) { return 64; }
}

function colorDistance(a, b) {
  const parse = (hex) => {
    const text = String(hex || '').replace('#', '');
    if (!/^[0-9a-f]{6}$/i.test(text)) return [0, 0, 0];
    return [parseInt(text.slice(0, 2), 16), parseInt(text.slice(2, 4), 16), parseInt(text.slice(4, 6), 16)];
  };
  const [r1, g1, b1] = parse(a);
  const [r2, g2, b2] = parse(b);
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);
}

function applyWeakTags() {
  if (!currentLibrary) return { tags: state.tags, itemTags: state.itemTags, weak: 0, samples: 0 };
  const images = currentLibrary.items.filter((item) => item.kind === 'image' && state.mediaHashes[item.id]);
  clearWeakTags();
  let samples = 0;
  let weak = 0;
  for (const tag of state.tags) {
    const refs = [];
    for (const [mediaId, map] of Object.entries(state.itemTags || {})) {
      if (map && map[tag.id] === 'manual' && state.mediaHashes[mediaId]) refs.push(state.mediaHashes[mediaId]);
    }
    if (refs.length < 2) continue;
    samples += refs.length;
    for (const item of images) {
      const own = state.mediaHashes[item.id];
      const assigned = state.itemTags[item.id] && state.itemTags[item.id][tag.id];
      if (assigned === 'manual') continue;
      let best = { distance: 11, color: 101 };
      for (const ref of refs) {
        const distance = hashDistance(own.hash, ref.hash);
        const color = colorDistance(own.color, ref.color);
        if (distance < best.distance || (distance === best.distance && color < best.color)) best = { distance, color };
        if (distance === 0 && color === 0) break;
      }
      if (best.distance <= 10 && best.color <= 100) {
        if (!state.itemTags[item.id]) state.itemTags[item.id] = {};
        state.itemTags[item.id][tag.id] = 'weak';
        weak += 1;
      }
    }
  }
  return { tags: state.tags, itemTags: state.itemTags, weak, samples };
}

function prepareExtensionInstall(browser) {
  const manifest = path.join(EXTENSION_DIR, 'manifest.json');
  if (!fs.existsSync(manifest)) throw new Error('找不到浏览器插件文件，请确认 extension 文件夹完整');
  const kind = browser === 'chrome' ? 'chrome' : 'edge';
  const exe = browserCandidates(kind).find((candidate) => fs.existsSync(candidate));
  let openedBrowser = false;
  if (exe) {
    const page = kind === 'chrome' ? 'chrome://extensions/' : 'edge://extensions/';
    openedBrowser = spawnDetached(exe, ['--new-window', page]);
  }
  const openedFolder = spawnDetached('explorer.exe', [EXTENSION_DIR]);
  return { ok: true, path: EXTENSION_DIR, browser: exe ? kind : 'none', openedBrowser, openedFolder };
}

const server = http.createServer(async (req, res) => {
  activeRequests += 1;
  lastActivity = nowMs();
  try {
    const host = (req.headers.host || '').split(':')[0];
    if (host && host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') {
      return sendText(res, 403, 'Forbidden host');
    }
    const origin = String(req.headers.origin || '');
    const originAllowed = /^(chrome-extension|extension):\/\//i.test(origin)
      || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin);
    if (originAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '86400');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(originAllowed ? 204 : 403);
      res.end();
      return;
    }
    const url = new URL(req.url || '/', URL_BASE);
    let pathname = url.pathname;
    if (!/^\/api\/ai\/(status|job)$/.test(pathname) && !pathname.startsWith('/api/events')) {
      lastInteraction = nowMs();
    }
    if (pathname.startsWith('/api/thumb/')) {
      const id = decodeURIComponent(pathname.slice('/api/thumb/'.length));
      if (req.method === 'GET' || req.method === 'HEAD') return await serveThumb(req, res, id);
      if (req.method === 'POST') return await uploadThumb(req, res, id);
      return sendJson(res, 405, { error: '不支持的方法' });
    }
    if (pathname.startsWith('/api/media/')) {
      const id = decodeURIComponent(pathname.slice('/api/media/'.length));
      return await serveMedia(req, res, id);
    }
    if (pathname.startsWith('/api/')) {
      return await handleApi(req, res, pathname, url);
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    console.error('Request failed:', err);
    if (!res.headersSent) sendJson(res, 500, { error: err.message || '服务器错误' });
    else res.end();
  } finally {
    activeRequests -= 1;
  }
});

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  closeWatchers();
  for (const res of sseClients) {
    try { res.end(); } catch (err) { /* ignore */ }
  }
  sseClients.clear();
  try { await ai.stop(); } catch (err) { /* ignore */ }
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 1200).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// The desktop host keeps a stdin pipe open. If the window closes (or the host
// crashes), EOF on that pipe is the signal to save and exit cleanly. This
// avoids leaving a hidden Node process behind after HolyPlayer.exe is gone.
if (HOST_PIPE) {
  let hostClosing = false;
  const onHostGone = () => {
    if (hostClosing) return;
    hostClosing = true;
    Promise.resolve()
      .then(() => saveState())
      .then(() => saveCache())
      .catch((err) => console.error('Shutdown save failed:', err.message))
      .finally(() => shutdown(0));
  };
  try {
    process.stdin.resume();
    process.stdin.on('end', onHostGone);
    process.stdin.on('close', onHostGone);
    process.stdin.on('error', onHostGone);
  } catch (err) {
    console.error('Host pipe unavailable:', err.message);
  }
}

await fsp.mkdir(DATA_DIR, { recursive: true });
await fsp.mkdir(THUMB_DIR, { recursive: true }).catch(() => {});
await fsp.rm(uploadRootDir(), { recursive: true, force: true }).catch(() => {});
pruneThumbFiles().catch(() => {});
await loadState();
await loadCache();
await saveState();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('HolyPlayer 已经在运行，正在打开已有窗口: ' + URL_BASE);
    if (!NO_OPEN) openBrowser(URL_BASE);
    setTimeout(() => process.exit(0), 700);
    return;
  }
  console.error('Server error:', err);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('HolyPlayer v' + VERSION + ' -> ' + URL_BASE);
  console.log('Media sources: ' + (state.sources.length ? state.sources.map((source) => source.path).join(' | ') : '(not selected)'));
  if (state.settings.watchFolder) setupWatchers();
  const needsScan = state.sources.length && (cacheStale || state.sources.some((source) => !sourceLibraries.has(source.id)));
  if (needsScan && !scanPromise) {
    cacheStale = false;
    setTimeout(() => scanAllSources({ force: true }).catch((err) => console.error('Startup scan failed:', err.message)), 1200);
  }
  // Keep a cold sidecar around so the first focus can load just the 2.3s text
  // tower instead of also paying for Python/torch startup. No model is loaded
  // here, and the bridge still stops the process after 15 idle minutes.
  if (state.settings.ai.enabled && ai.packInfo().installed) {
    ai.start()
      .then(() => console.log('AI sidecar ready (cold, no model loaded)'))
      .catch((err) => console.error('AI sidecar prestart failed:', err.message));
  }
  if (!NO_OPEN) setTimeout(() => openBrowser(URL_BASE), 350);
});

setInterval(() => {
  if (!importJob || importJob.mode !== 'upload' || importJob.status !== 'running') return;
  const last = importJob.lastChunkAt || importJob.startedAt || 0;
  if (nowMs() - last < UPLOAD_STALE_MS) return;
  abortUploadJob(importJob, '上传超时（超过 10 分钟没有收到新分块）').catch(() => {});
}, 60000).unref();

// A hosted desktop window owns the server process. The WebView may sleep or
// lose its EventSource connection during a long idle period; shutting the
// server down then leaves the window showing "check HolyPlayer is running".
// Only the browser/CLI mode uses the idle timeout.
if (!NO_IDLE && !HOST_PIPE) {
  setInterval(() => {
    if (sseClients.size > 0 || activeRequests > 0) return;
    if (mergeJob && mergeJob.status === 'running') return;
    if (importJob && importJob.status === 'running') return;
    if (nowMs() - lastActivity > IDLE_TIMEOUT_MS) {
      console.log('Idle timeout, shutting down.');
      shutdown(0);
    }
  }, IDLE_CHECK_MS).unref();
}
