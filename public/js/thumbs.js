import { mediaUrl } from './core.js';

const DB_NAME = 'holyplayer-thumbs';
const DB_VERSION = 1;
const STORE = 'thumbs';
const MAX_SIDE = 560;
const MAX_CONCURRENT = 3;

const memory = new Map();
const pending = new Map();
const queue = [];
let active = 0;
let dbPromise = null;
let dbBroken = false;

function openDb() {
  if (dbBroken) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!('indexedDB' in window)) { resolve(null); return; }
    let request;
    try { request = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (err) { resolve(null); return; }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('at', 'at');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { dbBroken = true; resolve(null); };
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

async function readCached(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result && request.result.blob ? request.result.blob : null);
      request.onerror = () => resolve(null);
    } catch (err) { resolve(null); }
  });
}

async function writeCached(key, blob, meta) {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put({ key, blob, at: Date.now(), meta: meta || null });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (err) { resolve(); }
  });
}

function thumbKey(item) {
  return item.id + '@' + Math.round(item.mtimeMs || 0) + '@' + (item.size || 0);
}

function serverThumbUrl(item) {
  return '/api/thumb/' + encodeURIComponent(item.id)
    + '?v=' + encodeURIComponent(Math.round(item.mtimeMs || 0) + '-' + (item.size || 0));
}

async function readServerThumb(item) {
  try {
    const response = await fetch(serverThumbUrl(item), { cache: 'force-cache' });
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob && blob.size ? blob : null;
  } catch (err) { return null; }
}

async function writeServerThumb(item, blob) {
  try {
    await fetch('/api/thumb/' + encodeURIComponent(item.id), {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: blob
    });
  } catch (err) { /* disk cache is best-effort */ }
}

function pump() {
  while (active < MAX_CONCURRENT && queue.length) {
    const job = queue.shift();
    active += 1;
    job.run()
      .then(job.resolve, job.reject)
      .finally(() => { active -= 1; pump(); });
  }
}

function enqueue(fn, priority) {
  return new Promise((resolve, reject) => {
    const job = { run: fn, resolve, reject };
    if (priority) queue.unshift(job);
    else queue.push(job);
    pump();
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    const timer = setTimeout(() => { cleanup(); reject(new Error('图片加载超时')); }, 15000);
    function cleanup() {
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
    }
    img.onload = () => { cleanup(); resolve(img); };
    img.onerror = () => { cleanup(); reject(new Error('图片加载失败')); };
    img.src = src;
  });
}

function seekVideo(video, time) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, 5000);
    function cleanup() {
      clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    }
    function onSeeked() { cleanup(); resolve(); }
    function onError() { cleanup(); reject(new Error('视频解码失败')); }
    video.addEventListener('seeked', onSeeked);
    video.addEventListener('error', onError);
    try { video.currentTime = time; }
    catch (err) { cleanup(); resolve(); }
  });
}

function waitEvent(target, name, timeout) {
  return new Promise((resolve, reject) => {
    let timer = 0;
    function cleanup() {
      clearTimeout(timer);
      target.removeEventListener(name, onDone);
      target.removeEventListener('error', onError);
    }
    function onDone() { cleanup(); resolve(); }
    function onError() { cleanup(); reject(new Error('媒体加载失败')); }
    timer = setTimeout(() => { cleanup(); reject(new Error('媒体加载超时')); }, timeout || 12000);
    target.addEventListener(name, onDone);
    target.addEventListener('error', onError);
  });
}

async function fetchImageBlob(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error('图片加载失败');
    return await response.blob();
  } finally {
    clearTimeout(timer);
  }
}

async function encodeJpeg(source, width, height) {
  if (typeof OffscreenCanvas !== 'undefined' && source instanceof OffscreenCanvas) {
    return source.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#0a0c12';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
}

function scaledSize(width, height) {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height || 1));
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))];
}

async function makeImageThumb(item) {
  const url = mediaUrl(item);
  // Fast path: decode + downscale in one step, avoiding a full-size canvas bitmap.
  if (typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      const blob = await fetchImageBlob(url);
      const options = { imageOrientation: 'from-image', resizeQuality: 'low' };
      const [targetW, targetH] = scaledSize(item.width || MAX_SIDE, item.height || MAX_SIDE);
      if (item.width && item.height) {
        if (targetW >= targetH) options.resizeWidth = targetW;
        else options.resizeHeight = targetH;
      } else {
        options.resizeWidth = MAX_SIDE;
      }
      try {
        bitmap = await createImageBitmap(blob, options);
      } catch (err) {
        bitmap = await createImageBitmap(blob);
      }
      const width = bitmap.width;
      const height = bitmap.height;
      const [outW, outH] = scaledSize(width, height);
      if (outW === width && outH === height && typeof OffscreenCanvas !== 'undefined') {
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#0a0c12';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(bitmap, 0, 0);
        return { blob: await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 }), width, height };
      }
      return { blob: await encodeJpeg(bitmap, outW, outH), width, height };
    } catch (err) {
      // Fall through to the <img> path for browsers/images that reject createImageBitmap.
    } finally {
      if (bitmap && bitmap.close) bitmap.close();
    }
  }
  const image = await loadImage(url);
  const width = image.naturalWidth || image.width || 0;
  const height = image.naturalHeight || image.height || 0;
  const [outW, outH] = scaledSize(width, height);
  return { blob: await encodeJpeg(image, outW, outH), width, height };
}

async function makeVideoThumb(item) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.src = mediaUrl(item);
  video.load();
  try {
    if (video.readyState < 1) await waitEvent(video, 'loadedmetadata', 12000);
    let duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) duration = 1;
    const target = Math.min(Math.max(duration * 0.12, 0.15), Math.max(0.15, duration - 0.1), 5);
    if (video.readyState < 2) await waitEvent(video, 'loadeddata', 12000);
    await seekVideo(video, target);
    const width = video.videoWidth || item.width || 0;
    const height = video.videoHeight || item.height || 0;
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height || 1));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#0a0c12';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    return { blob, width, height, duration: Number.isFinite(video.duration) ? video.duration : null };
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch (err) { /* ignore */ }
  }
}

async function generate(item) {
  if (item.kind === 'image') return makeImageThumb(item);
  if (item.kind === 'video' && item.playable !== false) return makeVideoThumb(item);
  return null;
}

export async function getThumb(item, options = {}) {
  if (!item) return null;
  const key = thumbKey(item);
  if (memory.has(key)) return memory.get(key);
  if (pending.has(key)) return pending.get(key);
  const promise = enqueue(async () => {
    const cached = await readCached(key);
    if (cached) {
      const url = URL.createObjectURL(cached);
      memory.set(key, url);
      return url;
    }
    const diskCached = await readServerThumb(item);
    if (diskCached) {
      writeCached(key, diskCached, { kind: item.kind, disk: true }).catch(() => {});
      const url = URL.createObjectURL(diskCached);
      memory.set(key, url);
      return url;
    }
    const result = await generate(item);
    if (!result || !result.blob) return null;
    await writeCached(key, result.blob, { width: result.width, height: result.height, kind: item.kind });
    writeServerThumb(item, result.blob).catch(() => {});
    const url = URL.createObjectURL(result.blob);
    memory.set(key, url);
    return url;
  }, !!(options && options.priority)).catch(() => null).finally(() => { pending.delete(key); });
  pending.set(key, promise);
  return promise;
}

export async function getVideoPoster(item) {
  if (!item || item.kind !== 'video') return null;
  const key = thumbKey(item);
  if (memory.has(key)) return memory.get(key);
  return getThumb(item);
}

export function forgetThumb(item) {
  if (!item) return;
  const key = thumbKey(item);
  const url = memory.get(key);
  if (url) {
    memory.delete(key);
    try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
  }
}

export async function clearThumbCache() {
  try { await fetch('/api/thumbs', { method: 'DELETE' }); } catch (err) { /* ignore */ }
  const db = await openDb();
  for (const url of memory.values()) {
    try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
  }
  memory.clear();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch (err) { resolve(); }
  });
}
