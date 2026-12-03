import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
const GOFILE_API = 'https://api.gofile.io';
const GOFILE_WT_URL = 'https://gofile.io/js/wt.obf.js';
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.gif', '.webp', '.avif', '.bmp']);
const VIDEO_EXT = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.ogg', '.mkv', '.avi', '.wmv', '.flv', '.ts', '.m2ts']);

let proxyReady = false;
let gofileWtText = null;
let gofileWtAt = 0;
let gofileAccount = null;

async function fetchRetry(url, options = {}, attempts = 3) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fetch(url, options);
    } catch (err) {
      lastError = err;
      if (options.signal && options.signal.aborted) throw err;
      if (attempt === attempts - 1) break;
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
  throw lastError;
}

function applyProxy(proxy) {
  if (!proxy) return false;
  const value = /^[a-z]+:\/\//i.test(proxy) ? proxy : 'http://' + proxy;
  process.env.HTTP_PROXY = value;
  process.env.HTTPS_PROXY = value;
  process.env.http_proxy = value;
  process.env.https_proxy = value;
  process.env.NO_PROXY = '127.0.0.1,localhost,::1';
  process.env.no_proxy = process.env.NO_PROXY;
  return true;
}

function systemProxy() {
  const fromEnv = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY;
  if (fromEnv) return fromEnv;
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', windowsHide: true });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(out)) return '';
    const line = out.split(/\r?\n/).find((row) => /ProxyServer\s+REG_SZ/i.test(row));
    if (!line) return '';
    let server = line.split(/ProxyServer\s+REG_SZ\s+/i)[1].trim();
    if (server.includes('=')) {
      const map = {};
      for (const part of server.split(';')) {
        const [kind, value] = part.split('=');
        if (kind && value) map[kind.trim().toLowerCase()] = value.trim();
      }
      server = map.https || map.http || '';
    }
    return server;
  } catch (err) {
    return '';
  }
}

export function setupProxy() {
  if (proxyReady) return;
  proxyReady = true;
  const proxy = systemProxy();
  if (!proxy) return;
  applyProxy(proxy);
  try {
    if (typeof httpSetGlobalProxyFromEnv === 'function') httpSetGlobalProxyFromEnv();
  } catch (err) { /* ignore */ }
  console.log('Network proxy enabled: ' + proxy.replace(/\/\/[^/@]+@/, '//***@'));
}

let httpSetGlobalProxyFromEnv = null;
try {
  const http = await import('node:http');
  httpSetGlobalProxyFromEnv = http.setGlobalProxyFromEnv || (http.default && http.default.setGlobalProxyFromEnv) || null;
} catch (err) { /* ignore */ }

export function isSafeRemoteUrl(input) {
  let url;
  try { url = new URL(String(input)); } catch (err) { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '::1' || host.endsWith('.local')) return false;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (host === '0.0.0.0' || host === '[::]') return false;
  return true;
}

export function safeFilename(input, fallback = 'media') {
  let name = String(input || '').trim();
  try { name = decodeURIComponent(name); } catch (err) { /* keep */ }
  name = path.basename(name.split('?')[0].split('#')[0]);
  name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').trim();
  if (!name || name === '.' || name === '..') name = fallback;
  if (name.length > 120) {
    const ext = path.extname(name).slice(0, 12);
    name = name.slice(0, 120 - ext.length) + ext;
  }
  return name;
}

export function kindFor(name, type = '') {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (IMAGE_EXT.has(ext) || /^image\//i.test(type)) return 'image';
  if (VIDEO_EXT.has(ext) || /^video\//i.test(type)) return 'video';
  return 'other';
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x2F;/g, '/');
}

async function readTextLimited(res, limit = 4 * 1024 * 1024) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { try { await reader.cancel(); } catch (err) { /* ignore */ } break; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function gofileTokenFile(dataDir) { return path.join(dataDir, 'gofile-account.json'); }

async function loadGofileAccount(dataDir) {
  if (gofileAccount && gofileAccount.token) return gofileAccount;
  try {
    const raw = JSON.parse(await fsp.readFile(gofileTokenFile(dataDir), 'utf8'));
    if (raw && typeof raw.token === 'string' && raw.token.length > 10) {
      gofileAccount = raw;
      return gofileAccount;
    }
  } catch (err) { /* ignore */ }
  return null;
}

async function createGofileAccount(dataDir) {
  const res = await fetchRetry(GOFILE_API + '/accounts', {
    method: 'POST',
    headers: { 'user-agent': UA, 'x-bl': 'zh-CN', accept: 'application/json' }
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (err) { /* ignore */ }
  if (!res.ok || !data || data.status !== 'ok' || !data.data || !data.data.token) {
    const status = data && data.status ? data.status : 'HTTP ' + res.status;
    if (res.status === 429 || status === 'error-rateLimit') {
      throw new Error('Gofile 接口暂时限流（429），请稍后再试，或在 Gofile 页面用浏览器插件发送');
    }
    throw new Error('无法创建 Gofile 访客账号：' + status);
  }
  gofileAccount = { token: data.data.token, id: data.data.id, rootFolder: data.data.rootFolder, createdAt: Date.now() };
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(gofileTokenFile(dataDir), JSON.stringify(gofileAccount, null, 2));
  return gofileAccount;
}

async function getGofileToken(dataDir, provided) {
  if (provided && /^[A-Za-z0-9]{10,80}$/.test(String(provided))) return String(provided);
  const saved = await loadGofileAccount(dataDir);
  if (saved) return saved.token;
  const fresh = await createGofileAccount(dataDir);
  return fresh.token;
}

async function getGofileWt(dataDir) {
  if (gofileWtText && Date.now() - gofileWtAt < 6 * 60 * 60 * 1000) return gofileWtText;
  const cacheFile = path.join(dataDir, 'gofile-wt.js');
  try {
    const stat = await fsp.stat(cacheFile);
    if (Date.now() - stat.mtimeMs < 6 * 60 * 60 * 1000) {
      gofileWtText = await fsp.readFile(cacheFile, 'utf8');
      gofileWtAt = stat.mtimeMs;
      return gofileWtText;
    }
  } catch (err) { /* ignore */ }
  const res = await fetchRetry(GOFILE_WT_URL, { headers: { 'user-agent': UA, accept: 'text/javascript' } });
  if (!res.ok) throw new Error('无法加载 Gofile 校验脚本：HTTP ' + res.status);
  gofileWtText = await res.text();
  gofileWtAt = Date.now();
  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.writeFile(cacheFile, gofileWtText).catch(() => {});
  return gofileWtText;
}

async function generateGofileWt(dataDir, token) {
  const text = await getGofileWt(dataDir);
  const context = {
    navigator: { userAgent: UA, language: 'zh-CN', languages: ['zh-CN', 'zh'] },
    Date, Math, console, TextEncoder, TextDecoder, crypto: globalThis.crypto
  };
  vm.createContext(context);
  vm.runInContext(text, context, { timeout: 5000 });
  if (typeof context.generateWT !== 'function') throw new Error('Gofile 校验脚本格式已变化');
  return context.generateWT(token);
}

function gofileHeaders(token, wt) {
  return {
    authorization: 'Bearer ' + token,
    'x-website-token': wt,
    'x-bl': 'zh-CN',
    'user-agent': UA,
    accept: 'application/json'
  };
}

async function gofileContents(dataDir, code, token, wt, retried = false) {
  const url = GOFILE_API + '/contents/' + encodeURIComponent(code) + '?page=1&pageSize=100&sortField=name&sortDirection=1';
  const res = await fetchRetry(url, { headers: gofileHeaders(token, wt) });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (err) { /* ignore */ }
  if (res.status === 401 && !retried) {
    gofileAccount = null;
    const fresh = await getGofileToken(dataDir, '');
    return gofileContents(dataDir, code, fresh, await generateGofileWt(dataDir, fresh), true);
  }
  if (res.status === 429 || (data && data.status === 'error-rateLimit')) {
    throw new Error('Gofile 接口暂时限流（429），请过几分钟再试，或在 Gofile 页面用浏览器插件发送');
  }
  if (!res.ok || !data || data.status !== 'ok' || !data.data) {
    const status = data && data.status ? data.status : 'HTTP ' + res.status;
    throw new Error('Gofile 目录读取失败：' + status);
  }
  return data.data;
}

async function collectGofileFiles(dataDir, node, token, wt, out, depth = 0) {
  if (!node || depth > 8) return;
  const children = node.children && typeof node.children === 'object' ? Object.values(node.children) : [];
  for (const child of children) {
    if (!child) continue;
    if (child.type === 'folder' || child.type === 'directory') {
      const sub = await gofileContents(dataDir, child.id, token, wt);
      await collectGofileFiles(dataDir, sub, token, wt, out, depth + 1);
      continue;
    }
    if (child.type !== 'file' || !child.link) continue;
    out.push({
      url: child.link,
      name: safeFilename(child.name || child.id, 'gofile-file'),
      size: Number(child.size) || 0,
      type: child.mimetype || child.mimeType || '',
      headers: { cookie: 'accountToken=' + token, 'user-agent': UA, referer: 'https://gofile.io/' }
    });
  }
}

function friendlyGofileError(err) {
  const msg = String(err && err.message ? err.message : err || '未知错误');
  if (/^Gofile/.test(msg)) return msg;
  if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) {
    return 'Gofile 网络请求失败（' + msg + '），请检查系统代理或稍后重试';
  }
  return 'Gofile 读取失败：' + msg;
}

async function resolveGofile(pageUrl, dataDir, providedToken) {
  try {
    const parsed = new URL(pageUrl);
    const code = (parsed.pathname.split('/').filter(Boolean).pop() || '').trim();
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) throw new Error('无法识别 Gofile 链接');
    const token = await getGofileToken(dataDir, providedToken);
    let wt;
    try { wt = await generateGofileWt(dataDir, token); }
    catch (err) { throw new Error('Gofile 校验失败：' + err.message); }
    const root = await gofileContents(dataDir, code, token, wt);
    const files = [];
    await collectGofileFiles(dataDir, root, token, wt, files);
    if (!files.length) throw new Error('这个 Gofile 目录里没有可下载的文件');
    const title = 'Gofile ' + (root.name && root.name !== code ? safeFilename(root.name) : code);
    return { title, kind: 'gofile', pageUrl, files };
  } catch (err) {
    throw new Error(friendlyGofileError(err));
  }
}

async function headRemote(url, extraHeaders = {}) {
  const headers = { 'user-agent': UA, accept: '*/*', ...extraHeaders };
  let res = await fetchRetry(url, { method: 'HEAD', headers, redirect: 'follow' });
  if (res.status === 405 || res.status === 501) {
    res = await fetchRetry(url, { headers: { ...headers, range: 'bytes=0-0' }, redirect: 'follow' });
    try { await res.body.cancel(); } catch (err) { /* ignore */ }
  }
  if (!res.ok && res.status !== 206) throw new Error('链接无法访问：HTTP ' + res.status);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
  const length = Number(res.headers.get('content-length')) || 0;
  return { type, size: length, finalUrl: res.url || url };
}

function twitterId(url) {
  const match = String(url).match(/(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d+)/i);
  return match ? match[1] : '';
}

async function resolveTwitterStatus(url) {
  const id = twitterId(url);
  if (!id) return null;
  const api = 'https://cdn.syndication.twimg.com/tweet-result?id=' + id + '&lang=en&token=a';
  const res = await fetchRetry(api, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error('无法读取推文（HTTP ' + res.status + '），请在推文页面用插件发送');
  const data = await res.json();
  const files = [];
  for (const media of data.mediaDetails || []) {
    if (media.type === 'video' || media.type === 'animated_gif') {
      const variants = (media.video_info && media.video_info.variants) || [];
      const mp4s = variants.filter((v) => /video\/mp4/i.test(v.content_type || '') || /\.mp4(?:$|\?)/i.test(v.url || ''));
      mp4s.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
      if (mp4s[0]) files.push({ url: mp4s[0].url, name: 'twitter-' + id + '-' + (media.id_str || files.length) + '.mp4', size: 0, type: 'video/mp4' });
    } else if (media.media_url_https) {
      const base = media.media_url_https;
      files.push({ url: base + (base.includes('?') ? '&' : '?') + 'name=orig', name: 'twitter-' + id + '-' + (media.id_str || files.length) + path.extname(new URL(base).pathname || '.jpg'), size: 0, type: 'image/jpeg' });
    }
  }
  if (!files.length) throw new Error('这条推文里没有找到媒体');
  const text = String(data.text || '').replace(/https?:\/\/\S+/g, '').trim();
  return { title: 'Twitter ' + (text ? text.slice(0, 40) : id), kind: 'twitter', pageUrl: url, files };
}

function twiclipId(input) {
  let parsed;
  try { parsed = new URL(input); } catch (err) { return ''; }
  let id = parsed.searchParams.get('clip') || '';
  if (!id) {
    const match = parsed.pathname.match(/\/(?:clip|tweet|video|media\/video)\/([^/?#]+)/i);
    if (match) id = decodeURIComponent(match[1]);
  }
  id = String(id || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_-]{3,80}$/.test(id) ? id : '';
}

async function probeMediaRange(url) {
  const res = await fetchRetry(url, {
    headers: { 'user-agent': UA, accept: '*/*', range: 'bytes=0-1' },
    redirect: 'follow'
  });
  if (!res.ok && res.status !== 206) throw new Error('HTTP ' + res.status);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
  const range = String(res.headers.get('content-range') || '');
  const total = Number(range.split('/').pop()) || Number(res.headers.get('content-length')) || 0;
  try { await res.body.cancel(); } catch (err) { /* ignore */ }
  return { type, size: total };
}

async function resolveTwiclip(pageUrl) {
  const id = twiclipId(pageUrl);
  if (!id) throw new Error('无法识别 Twiclip 链接：缺少 clip 参数');
  const mediaUrl = 'https://twiclip.app/media/video/' + encodeURIComponent(id);
  try {
    const probe = await probeMediaRange(mediaUrl);
    if (!/^(video|application\/octet-stream)/i.test(probe.type)) {
      throw new Error('Twiclip 没有返回视频文件');
    }
    const short = id.slice(0, 8);
    return {
      title: 'Twiclip ' + short,
      kind: 'twiclip',
      pageUrl,
      files: [{ url: mediaUrl, name: 'twiclip-' + short + '.mp4', size: probe.size, type: 'video/mp4' }]
    };
  } catch (err) {
    const msg = String(err && err.message ? err.message : err || '未知错误');
    if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) {
      throw new Error('Twiclip 网络请求失败（' + msg + '），请检查系统代理或稍后重试');
    }
    if (/HTTP 404/.test(msg)) throw new Error('Twiclip 视频不可用或已被删除（404）');
    throw new Error('Twiclip 读取失败：' + msg);
  }
}

async function resolveDirect(url) {
  const probe = await headRemote(url);
  const type = probe.type;
  const name = safeFilename(new URL(probe.finalUrl).pathname.split('/').pop() || 'media', 'media');
  const kind = kindFor(name, type);
  if (kind === 'other') throw new Error('这个链接不是可识别的图片或视频');
  return { title: (kind === 'video' ? '视频 ' : '图片 ') + name.replace(/\.[^.]+$/, ''), kind: 'direct', pageUrl: url, files: [{ url: probe.finalUrl, name, size: probe.size, type }] };
}

export async function resolveImportUrls(urls, options = {}) {
  const dataDir = options.dataDir;
  const gofileToken = options.gofileToken || '';
  const groups = [];
  for (const raw of urls) {
    const url = String(raw || '').trim();
    if (!url) continue;
    if (!isSafeRemoteUrl(url)) throw new Error('不支持的链接（只允许公网 http/https）：' + url);
    const host = new URL(url).hostname.toLowerCase();
    let group;
    if (host === 'gofile.io' || host.endsWith('.gofile.io')) {
      group = await resolveGofile(url, dataDir, gofileToken);
    } else if (host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com')) {
      group = await resolveTwitterStatus(url);
      if (!group) group = await resolveDirect(url);
    } else if (host === 'twiclip.app' || host.endsWith('.twiclip.app')) {
      group = await resolveTwiclip(url);
    } else {
      group = await resolveDirect(url);
    }
    groups.push(group);
  }
  if (!groups.length) throw new Error('没有可导入的链接');
  return groups;
}

export function sanitizeResolvedGroups(groups) {
  return groups.map((group) => ({
    title: group.title,
    kind: group.kind,
    pageUrl: group.pageUrl,
    files: group.files.map((file) => ({ url: file.url, name: file.name, size: file.size || 0, type: file.type || '' }))
  }));
}

export async function downloadToFile(url, dest, options = {}) {
  if (!isSafeRemoteUrl(url)) throw new Error('不允许下载这个地址');
  const controller = options.controller || new AbortController();
  const headers = { 'user-agent': UA, accept: '*/*', ...(options.headers || {}) };
  let res;
  try {
    res = await fetchRetry(url, { headers, redirect: 'follow', signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) throw new Error('已取消');
    const msg = String(err && err.message ? err.message : err || '');
    if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) {
      throw new Error('下载失败：网络请求失败，请检查系统代理或稍后重试');
    }
    throw err;
  }
  if (!res.ok) throw new Error('下载失败 HTTP ' + res.status);
  const total = Number(res.headers.get('content-length')) || 0;
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
  if (/^text\/html/i.test(type)) throw new Error('下载链接返回了网页而不是媒体文件，可能链接已失效或需要登录');
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const handle = await fsp.open(tmp, 'w');
  let received = 0;
  try {
    for await (const chunk of res.body) {
      if (controller.signal.aborted) throw new Error('已取消');
      await handle.write(chunk);
      received += chunk.length;
      if (options.onProgress) options.onProgress(received, total);
    }
  } catch (err) {
    await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
  await handle.close();
  await fsp.rename(tmp, dest);
  return { bytes: received, type, total };
}

export function uniquePath(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, base + ' (' + index + ')' + ext);
    index += 1;
  }
  return candidate;
}
