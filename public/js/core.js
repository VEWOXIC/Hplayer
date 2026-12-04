export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

export function icon(name, className) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon' + (className ? ' ' + className : ''));
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function debounce(fn, wait = 160) {
  let timer = 0;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const digits = value >= 100 || index === 0 ? 0 : value >= 10 ? 1 : 2;
  return value.toFixed(digits) + ' ' + units[index];
}

export function formatDuration(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return '';
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (h > 0) return h + ':' + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
  return m + ':' + String(sec).padStart(2, '0');
}

export function formatDurationShort(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return '';
  if (s < 60) return Math.round(s) + ' 秒';
  if (s < 3600) return Math.round(s / 60) + ' 分钟';
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
}

export function formatDate(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const date = new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export function formatRelative(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return '';
  const diff = Date.now() - value;
  if (diff < 60 * 1000) return '刚刚';
  if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
  if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
  if (diff < 7 * 24 * 60 * 60 * 1000) return Math.floor(diff / 86400000) + ' 天前';
  const date = new Date(value);
  const now = new Date();
  if (date.getFullYear() === now.getFullYear()) return (date.getMonth() + 1) + '月' + date.getDate() + '日';
  return date.getFullYear() + '年' + (date.getMonth() + 1) + '月';
}

export function baseName(filePath) {
  const value = String(filePath || '');
  const index = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  return index >= 0 ? value.slice(index + 1) : value;
}

export function dirName(filePath) {
  const value = String(filePath || '');
  const index = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  return index > 0 ? value.slice(0, index) : value;
}

export function stripExtension(name) {
  return String(name || '').replace(/\.[^.]+$/, '');
}

export function isImage(item) {
  return !!item && item.kind === 'image';
}

export function isVideo(item) {
  return !!item && item.kind === 'video';
}

export function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function mediaUrl(item) {
  return '/api/media/' + encodeURIComponent(item.id);
}

// Chrome/Chromium builds generally cannot decode HEVC/H.265. Edge on Windows
// can use the system decoder, so use this probe to explain the limitation
// instead of showing a generic "video failed" error.
export const canPlayHevc = (() => {
  try {
    const probe = document.createElement('video');
    return !!(
      probe.canPlayType('video/mp4; codecs="hvc1.1.6.L123.B0"')
      || probe.canPlayType('video/mp4; codecs="hev1.1.6.L123.B0"')
      || probe.canPlayType('video/mp4; codecs="hvc1"')
    );
  } catch (err) {
    return true;
  }
})();

export function isHevcItem(item) {
  if (!item || item.kind !== 'video') return false;
  const codec = String(item.videoCodec || '').toLowerCase();
  return codec === 'hvc1' || codec === 'hev1';
}

export async function api(path, options = {}) {
  const init = {
    method: options.method || (options.body !== undefined ? 'POST' : 'GET'),
    headers: { ...(options.headers || {}) },
    signal: options.signal
  };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    throw new Error('无法连接本地服务，请确认 HolyPlayer 仍在运行');
  }
  let data = null;
  const text = await response.text();
  if (text) {
    try { data = JSON.parse(text); }
    catch (err) { data = text; }
  }
  if (!response.ok) {
    const message = data && typeof data === 'object' && data.error ? data.error : '请求失败 (' + response.status + ')';
    throw new Error(message);
  }
  return data;
}

export function toast(message, options = {}) {
  const host = document.getElementById('toastHost');
  if (!host) return;
  const type = options.type || 'info';
  const node = el('div', 'toast' + (type === 'error' ? ' error' : ''));
  node.append(icon(options.icon || (type === 'error' ? 'info' : 'check')));
  node.append(document.createTextNode(String(message)));
  host.append(node);
  const duration = options.duration === undefined ? 2600 : options.duration;
  setTimeout(() => {
    node.classList.add('leaving');
    setTimeout(() => node.remove(), 220);
  }, duration);
}

export function setTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
}
