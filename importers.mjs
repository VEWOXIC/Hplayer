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

async function refreshGofileAccount(dataDir) {
  gofileAccount = null;
  try { await fsp.rm(gofileTokenFile(dataDir), { force: true }); } catch (err) { /* ignore */ }
  return createGofileAccount(dataDir);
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
  const wrongToken = data && (data.status === 'error-wrongToken' || data.status === 'error-tokenRequired');
  if (!retried && (res.status === 401 || wrongToken)) {
    // Guest tokens expire. Creating a new account must not fall back to the
    // saved token file, otherwise the retry repeats the same failure.
    const fresh = await refreshGofileAccount(dataDir);
    return gofileContents(dataDir, code, fresh.token, await generateGofileWt(dataDir, fresh.token), true);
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
    if (root.type === 'file' && root.link) {
      files.push({
        url: root.link,
        name: safeFilename(root.name || code, 'gofile-file'),
        size: Number(root.size) || 0,
        type: root.mimetype || root.mimeType || '',
        headers: { cookie: 'accountToken=' + token, 'user-agent': UA, referer: 'https://gofile.io/' }
      });
    } else {
      await collectGofileFiles(dataDir, root, token, wt, files);
    }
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

function twitterOriginalPhoto(url) {
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has('name')) parsed.searchParams.set('name', 'orig');
    return parsed.toString();
  } catch (err) {
    return url + (url.includes('?') ? '&' : '?') + 'name=orig';
  }
}

function twitterMediaFiles(id, mediaList) {
  const files = [];
  for (const media of mediaList || []) {
    const kind = String(media.type || '').toLowerCase();
    const mediaId = media.id || media.id_str || files.length;
    if (kind === 'photo' || kind === 'image') {
      const base = media.url || media.media_url_https || '';
      if (!base) continue;
      let ext = '.jpg';
      try { ext = path.extname(new URL(base).pathname) || '.jpg'; } catch (err) { /* keep default */ }
      files.push({ url: twitterOriginalPhoto(base), name: 'twitter-' + id + '-' + mediaId + ext, size: 0, type: 'image/jpeg' });
      continue;
    }
    if (kind === 'video' || kind === 'gif' || kind === 'animated_gif') {
      const formats = media.formats || (media.video_info && media.video_info.variants) || [];
      const mp4s = formats.filter((v) => /mp4/i.test(v.container || v.content_type || '') || /\.mp4(?:$|\?)/i.test(v.url || ''));
      mp4s.sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0));
      const best = mp4s[0] || (media.url ? { url: media.url } : null);
      if (best && best.url) files.push({ url: best.url, name: 'twitter-' + id + '-' + mediaId + '.mp4', size: 0, type: 'video/mp4' });
    }
  }
  return files;
}

async function fxTwitterStatus(id) {
  const api = 'https://api.fxtwitter.com/status/' + id;
  const res = await fetchRetry(api, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error('FxTwitter HTTP ' + res.status);
  const payload = await res.json();
  if (!payload || payload.code !== 200 || !payload.tweet) throw new Error('FxTwitter 没有返回这条推文');
  const tweet = payload.tweet;
  const files = twitterMediaFiles(id, (tweet.media && tweet.media.all) || []);
  if (!files.length) throw new Error('这条推文里没有找到媒体');
  return { text: tweet.text || '', files };
}

async function syndicationTwitterStatus(id) {
  const api = 'https://cdn.syndication.twimg.com/tweet-result?id=' + id + '&lang=en&token=a';
  const res = await fetchRetry(api, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error('X syndication HTTP ' + res.status);
  const data = await res.json();
  const files = twitterMediaFiles(id, data.mediaDetails || []);
  if (!files.length) throw new Error('这条推文里没有找到媒体');
  return { text: data.text || '', files };
}

function twitterDownloaderVideos(html, id) {
  const order = [];
  const best = new Map();
  const anchorRe = /<a\b[^>]*>/gi;
  let match;
  while ((match = anchorRe.exec(html))) {
    const tag = match[0];
    const hrefMatch = tag.match(/\bhref="([^"]+)"/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1].replace(/&amp;/g, '&');
    let parsed;
    try { parsed = new URL(href); } catch (err) { continue; }
    if (parsed.hostname !== 'video.twimg.com') continue;
    if (!/\.(?:mp4|m4v)$/i.test(parsed.pathname)) continue;
    const keyMatch = parsed.pathname.match(/\/(?:amplify_video|ext_tw_video)\/(\d+)\//) || parsed.pathname.match(/\/tweet_video\/([^/]+)\.(?:mp4|m4v)$/i);
    const key = keyMatch ? keyMatch[1] : parsed.pathname;
    const labelMatch = tag.match(/\bdata-filename="([^"]*)"/i);
    const label = labelMatch ? labelMatch[1] : '';
    const dim = label.match(/(\d+)\s*x\s*(\d+)/i);
    const score = dim ? Number(dim[1]) * Number(dim[2]) : 0;
    const previous = best.get(key);
    if (!previous) order.push(key);
    if (!previous || score > previous.score) best.set(key, { url: href, score });
  }
  return order.map((key, index) => {
    const item = best.get(key);
    const safeKey = String(key).replace(/[^A-Za-z0-9_-]/g, '') || String(index + 1);
    return { url: item.url, name: 'twitter-' + id + '-' + safeKey + '.mp4', size: 0, type: 'video/mp4' };
  });
}

function htmlInputValue(html, name) {
  const marker = 'name="' + name + '"';
  const index = html.indexOf(marker);
  if (index < 0) return '';
  const start = html.lastIndexOf('<', index);
  const end = html.indexOf('>', index);
  const tag = html.slice(start, end + 1);
  const found = tag.match(/\bvalue="([^"]*)"/i);
  return found ? found[1] : '';
}

async function twitterVideoDownloaderStatus(id, pageUrl) {
  const home = 'https://twittervideodownloader.com/en/';
  const getRes = await fetchRetry(home, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    redirect: 'follow',
    signal: AbortSignal.timeout(45000)
  });
  if (!getRes.ok) throw new Error('TwitterVideoDownloader HTTP ' + getRes.status);
  const page = await getRes.text();
  const csrf = htmlInputValue(page, 'csrfmiddlewaretoken');
  const gql = htmlInputValue(page, 'gql');
  if (!csrf || !gql) throw new Error('TwitterVideoDownloader 页面缺少表单令牌');
  const setCookies = typeof getRes.headers.getSetCookie === 'function'
    ? getRes.headers.getSetCookie()
    : [getRes.headers.get('set-cookie') || ''];
  const cookie = setCookies.map((line) => String(line).split(';')[0]).filter((part) => part.includes('=')).join('; ');
  const form = new URLSearchParams({ csrfmiddlewaretoken: csrf, tweet: pageUrl || ('https://x.com/i/status/' + id), gql });
  const postRes = await fetchRetry('https://twittervideodownloader.com/download', {
    method: 'POST',
    headers: {
      'user-agent': UA,
      accept: 'text/html,application/xhtml+xml',
      'content-type': 'application/x-www-form-urlencoded',
      'referer': home,
      'origin': 'https://twittervideodownloader.com',
      'x-csrftoken': csrf,
      'cookie': cookie
    },
    body: form.toString(),
    redirect: 'follow',
    signal: AbortSignal.timeout(60000)
  });
  if (!postRes.ok) throw new Error('TwitterVideoDownloader HTTP ' + postRes.status);
  const result = await postRes.text();
  const files = twitterDownloaderVideos(result, id);
  if (!files.length) throw new Error('TwitterVideoDownloader 没有返回这条推文的视频');
  return { text: '', files };
}

async function resolveTwitterStatus(url) {
  const id = twitterId(url);
  if (!id) return null;
  let result = null;
  let lastError = null;
  // X's old syndication endpoint now often returns 403. FxTwitter exposes the
  // same public media metadata keyed by tweet id, so try it first. When both
  // public metadata endpoints reject a tweet (for example age-gated or
  // multi-video posts), fall back to TwitterVideoDownloader's form endpoint
  // and only keep its direct video.twimg.com MP4 links.
  const readers = [fxTwitterStatus, syndicationTwitterStatus, (tweetId) => twitterVideoDownloaderStatus(tweetId, url)];
  for (const readStatus of readers) {
    try {
      result = await readStatus(id);
      break;
    } catch (err) {
      lastError = err;
    }
  }
  if (!result) throw new Error('无法读取推文（' + (lastError ? lastError.message : '没有找到媒体') + '），请在推文页面用插件发送');
  const text = String(result.text || '').replace(/https?:\/\/\S+/g, '').trim();
  return { title: 'Twitter ' + (text ? text.slice(0, 40) : id), kind: 'twitter', pageUrl: url, files: result.files };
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


const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
const TELEGRAM_MAX_POSTS = 20;
const TELEGRAM_MAX_FILES = 40;
const TELEGRAM_MAX_PAGE_BYTES = 4 * 1024 * 1024;

function isTelegramHost(host) {
  const value = String(host || '').toLowerCase().replace(/^www\./, '');
  return TELEGRAM_HOSTS.has(value);
}

function telegramChannelValid(name) {
  return /^[A-Za-z0-9_]{2,64}$/.test(String(name || ''));
}

export function telegramUrlInfo(input) {
  let parsed;
  try { parsed = new URL(String(input)); } catch (err) { return null; }
  if (!/^https?:$/.test(parsed.protocol)) return null;
  if (!isTelegramHost(parsed.hostname)) return null;
  let parts;
  try { parts = parsed.pathname.split('/').filter(Boolean).map((part) => decodeURIComponent(part)); }
  catch (err) { return null; }
  if (!parts.length) return { kind: 'unsupported', reason: 'empty' };
  const head = parts[0].toLowerCase();
  if (head === 's') {
    const channel = parts[1] || '';
    if (!telegramChannelValid(channel)) return { kind: 'unsupported', reason: 'channel' };
    const before = Number(parsed.searchParams.get('before')) || 0;
    return {
      kind: 'preview',
      channel,
      before: before > 0 ? before : 0,
      url: 'https://t.me/s/' + channel + (before > 0 ? '?before=' + before : '')
    };
  }
  if (head === 'c') return { kind: 'private' };
  if (head === 'joinchat' || head.startsWith('+')) return { kind: 'invite' };
  if (!telegramChannelValid(parts[0])) return { kind: 'unsupported', reason: 'channel' };
  const channel = parts[0];
  const idPart = parts[1] || '';
  if (idPart && !/^\d{1,15}$/.test(idPart)) return { kind: 'unsupported', reason: 'post' };
  const postId = Number(idPart) || 0;
  if (postId > 0) {
    return { kind: 'post', channel, postId, url: 'https://t.me/s/' + channel + '?before=' + (postId + 1) };
  }
  return { kind: 'preview', channel, before: 0, url: 'https://t.me/s/' + channel };
}

function htmlAttr(tag, name) {
  const pattern = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", 'i');
  const match = String(tag || '').match(pattern);
  if (!match) return '';
  return decodeEntities(match[1] !== undefined ? match[1] : match[2]);
}

function telegramMeta(html, name) {
  const tags = String(html || '').match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const key = htmlAttr(tag, 'property') || htmlAttr(tag, 'name');
    if (key && key.toLowerCase() === name.toLowerCase()) {
      const content = htmlAttr(tag, 'content').trim();
      if (content) return content;
    }
  }
  return '';
}

function absoluteTelegramMedia(value) {
  let url = decodeEntities(value).trim().replace(/\\\//g, '/');
  if (url.startsWith('//')) url = 'https:' + url;
  if (!/^https?:\/\//i.test(url)) return '';
  return url;
}

function telegramPhotoMedia(tag) {
  const style = htmlAttr(tag, 'style');
  const match = style.match(/background-image\s*:\s*url\(\s*(['"]?)(.*?)\1\s*\)/i);
  if (!match) return '';
  return absoluteTelegramMedia(match[2]);
}

function telegramOwnerName(html) {
  const match = String(html || '').match(/<a\b[^>]*class="[^"]*tgme_widget_message_owner_name[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
  if (!match) return '';
  return decodeEntities(String(match[1]).replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function parseTelegramMedia(chunk) {
  const media = [];
  const seen = new Set();
  const tagRe = /<a\b[^>]*>|<video\b[^>]*>/gi;
  let match;
  while ((match = tagRe.exec(chunk))) {
    const tag = match[0];
    if (/^<video/i.test(tag)) {
      const src = absoluteTelegramMedia(htmlAttr(tag, 'src') || htmlAttr(tag, 'data-src'));
      if (!src || seen.has(src)) continue;
      seen.add(src);
      media.push({ index: match.index, kind: 'video', url: src });
      continue;
    }
    const classes = htmlAttr(tag, 'class');
    if (!/\btgme_widget_message_photo_wrap\b/.test(classes)) continue;
    const src = telegramPhotoMedia(tag);
    if (!src || seen.has(src)) continue;
    seen.add(src);
    media.push({ index: match.index, kind: 'image', url: src });
  }
  media.sort((a, b) => a.index - b.index);
  return media.map((item) => ({ kind: item.kind, url: item.url }));
}

function telegramPostText(chunk) {
  const match = chunk.match(/<div[^>]+class="[^"]*tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  if (!match) return '';
  return decodeEntities(match[1].replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ').trim().slice(0, 80);
}

function telegramPreviewError(html) {
  const match = String(html || '').match(/<div[^>]+class="[^"]*tgme_widget_message_error[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  if (!match) return '';
  return decodeEntities(match[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function telegramPreviewReason(text) {
  const value = String(text || '').trim();
  if (!value) return '';
  if (/pornographic|adult|18\+|sensitive content/i.test(value)) return 'Telegram 已把该频道标记为成人内容，公开预览被禁用';
  if (/private|not accessible|login|sign in|join/i.test(value)) return '这个频道需要登录或加入后才能预览';
  if (/not found|deleted|doesn't exist|does not exist/i.test(value)) return '帖子不存在或已删除';
  return value;
}

export function parseTelegramPage(html, pageUrl = '') {
  const text = String(html || '');
  const marks = [];
  const markRe = /data-post="([^"]+)"/g;
  let match;
  while ((match = markRe.exec(text))) marks.push({ index: match.index, ref: match[1] });
  let channel = '';
  for (const mark of marks) {
    const refChannel = mark.ref.split('/')[0];
    if (refChannel) { channel = refChannel; break; }
  }
  if (!channel) {
    const info = telegramUrlInfo(pageUrl);
    channel = info && info.channel ? info.channel : '';
  }
  let channelName = (telegramOwnerName(text) || telegramMeta(text, 'og:title') || telegramMeta(text, 'twitter:title') || channel || 'Telegram').trim();
  channelName = channelName
    .replace(/^Telegram:\s*Contact\s*@/i, '')
    .replace(/\s*[–—-]\s*Telegram$/i, '')
    .trim() || channel || 'Telegram';
  const posts = [];
  const seen = new Set();
  for (let i = 0; i < marks.length; i += 1) {
    const start = marks[i].index;
    const end = i + 1 < marks.length ? marks[i + 1].index : text.length;
    const chunk = text.slice(start, end);
    const postId = Number(String(marks[i].ref).split('/').pop()) || 0;
    if (!postId || seen.has(postId)) continue;
    const media = parseTelegramMedia(chunk);
    if (!media.length) continue;
    seen.add(postId);
    posts.push({ postId, media, text: telegramPostText(chunk) });
  }
  return { channel, channelName, posts };
}

async function fetchTelegramPage(url) {
  let res;
  try {
    res = await fetchRetry(url, {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8'
      },
      redirect: 'follow'
    }, 2);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err || '');
    if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) {
      throw new Error('Telegram 网络请求失败（' + msg + '），请检查系统代理或稍后重试');
    }
    throw err;
  }
  if (!res.ok) throw new Error('Telegram 页面读取失败：HTTP ' + res.status);
  const type = String(res.headers.get('content-type') || '');
  if (type && !/text\/html|xhtml/i.test(type)) throw new Error('Telegram 返回的不是网页（' + type.split(';')[0] + '）');
  return readTextLimited(res, TELEGRAM_MAX_PAGE_BYTES);
}

function telegramMediaExt(url, kind) {
  let ext = '';
  try { ext = path.extname(new URL(url).pathname).toLowerCase(); } catch (err) { ext = ''; }
  if (kind === 'video' && VIDEO_EXT.has(ext)) return ext;
  if (kind === 'image' && IMAGE_EXT.has(ext)) return ext;
  return kind === 'video' ? '.mp4' : '.jpg';
}

function telegramMediaMime(kind, ext) {
  if (kind === 'video') return ext === '.webm' ? 'video/webm' : 'video/mp4';
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

function telegramGroupTitle(channelName, post) {
  const base = (channelName || 'Telegram') + ' · ' + post.postId;
  const snippet = String(post.text || '').replace(/\s+/g, ' ').trim();
  return snippet ? base + ' · ' + snippet.slice(0, 32) : base;
}

function telegramGroupsFromPosts(info, parsed, pageUrl) {
  const groups = [];
  let budget = TELEGRAM_MAX_FILES;
  for (const post of parsed.posts.slice(0, TELEGRAM_MAX_POSTS)) {
    if (budget <= 0) break;
    const media = post.media.slice(0, Math.min(10, budget));
    if (!media.length) continue;
    budget -= media.length;
    const channelSlug = info.channel || parsed.channel || 'channel';
    const files = media.map((item, index) => {
      const ext = telegramMediaExt(item.url, item.kind);
      return {
        url: item.url,
        name: safeFilename('telegram-' + channelSlug + '-' + post.postId + '-' + (index + 1) + ext, 'telegram-media'),
        size: 0,
        type: telegramMediaMime(item.kind, ext)
      };
    });
    groups.push({
      title: telegramGroupTitle(parsed.channelName, post),
      kind: 'telegram',
      pageUrl: 'https://t.me/' + channelSlug + '/' + post.postId,
      files
    });
  }
  return groups;
}

async function resolveTelegram(pageUrl) {
  const info = telegramUrlInfo(pageUrl);
  if (!info) throw new Error('无法识别这个 Telegram 链接');
  if (info.kind === 'private') {
    throw new Error('这个链接属于 Telegram 私有频道/群，公开预览页读不到。请打开 web.telegram.org 对应对话，用浏览器插件「收集当前媒体」导入。');
  }
  if (info.kind === 'invite') {
    throw new Error('这是 Telegram 邀请链接，不是频道预览页。请先加入该频道，再用 web.telegram.org + 浏览器插件导入。');
  }
  if (info.kind === 'unsupported') {
    throw new Error('无法识别这个 Telegram 链接，只支持 t.me/<频道>、t.me/s/<频道> 或 t.me/<频道>/<消息编号>');
  }
  let parsed = null;
  let posts = [];
  let previewError = '';
  if (info.kind === 'post') {
    // A single message link is much more reliable through Telegram's embed
    // page than through the channel preview, which may not include older posts.
    const embedUrl = 'https://t.me/' + info.channel + '/' + info.postId + '?embed=1&mode=tme';
    try {
      const embedHtml = await fetchTelegramPage(embedUrl);
      previewError = telegramPreviewError(embedHtml);
      const embedParsed = parseTelegramPage(embedHtml, pageUrl);
      const embedPosts = embedParsed.posts.filter((post) => post.postId === info.postId);
      if (embedPosts.length) { parsed = embedParsed; posts = embedPosts; }
    } catch (err) { /* fall back to the channel preview below */ }
  }
  if (!parsed) {
    const html = await fetchTelegramPage(info.url);
    previewError = previewError || telegramPreviewError(html);
    parsed = parseTelegramPage(html, pageUrl);
    posts = info.kind === 'post'
      ? parsed.posts.filter((post) => post.postId === info.postId)
      : parsed.posts;
  }
  if (info.kind === 'post' && !posts.length) {
    const reason = telegramPreviewReason(previewError);
    if (reason) {
      throw new Error(reason + '。请打开 web.telegram.org 对应消息，用浏览器插件「选择当前媒体」导入。');
    }
    throw new Error('没有在这个 Telegram 帖子里找到可下载的图片或视频（可能是纯文字、已删除、受保护，或需要登录）');
  }
  const groups = telegramGroupsFromPosts({ ...info, channel: info.channel || parsed.channel }, { ...parsed, posts }, pageUrl);
  if (!groups.length) {
    const reason = telegramPreviewReason(previewError);
    if (reason) {
      throw new Error(reason + '。请用已登录的 web.telegram.org + 浏览器插件「选择当前媒体」导入。');
    }
    throw new Error('这个 Telegram 频道页最近没有可下载的图片或视频' + (info.kind === 'preview' ? '。可以打开具体帖子再试，或用浏览器插件导入已登录的 Telegram Web。' : ''));
  }
  return groups;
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
    } else if (isTelegramHost(host)) {
      const telegramGroups = await resolveTelegram(url);
      groups.push(...telegramGroups);
      continue;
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

function isRetryableDownloadError(err) {
  const msg = String(err && err.message ? err.message : err || '');
  return /terminated|other side closed|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR|socket hang up|fetch failed|network|aborted/i.test(msg);
}

function contentRangeTotal(value) {
  const match = String(value || '').match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) || 0 : 0;
}

function contentRangeStart(value) {
  const match = String(value || '').match(/^bytes\s+(\d+)-/i);
  return match ? Number(match[1]) : -1;
}

export async function downloadToFile(url, dest, options = {}) {
  if (!isSafeRemoteUrl(url)) throw new Error('不允许下载这个地址');
  const controller = options.controller || new AbortController();
  const baseHeaders = { 'user-agent': UA, accept: '*/*', ...(options.headers || {}) };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  let received = 0;
  let total = 0;
  let type = '';
  let handle = null;
  let lastError = null;

  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (controller.signal.aborted) throw new Error('已取消');
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      const headers = { ...baseHeaders };
      if (received > 0) headers.range = 'bytes=' + received + '-';
      // A single stuck edge must not freeze the whole import. Each attempt is
      // capped; if it times out we reconnect with a Range request from the
      // bytes already written.
      const attemptSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);

      let res;
      try {
        res = await fetchRetry(url, { headers, redirect: 'follow', signal: attemptSignal }, 1);
      } catch (err) {
        if (controller.signal.aborted) throw new Error('已取消');
        lastError = err;
        if (isRetryableDownloadError(err) && attempt < 5) continue;
        const msg = String(err && err.message ? err.message : err || '');
        if (/fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg)) {
          throw new Error('下载失败：网络请求失败，请检查系统代理或稍后重试');
        }
        throw err;
      }

      if (res.status === 416 && received > 0 && total && received >= total) {
        if (handle) await handle.close().catch(() => {});
        handle = null;
        await fsp.rename(tmp, dest);
        return { bytes: received, type, total };
      }
      if (!res.ok && res.status !== 206) {
        lastError = new Error('下载失败 HTTP ' + res.status);
        if ((res.status === 429 || res.status >= 500) && attempt < 5) continue;
        throw lastError;
      }

      const nextType = String(res.headers.get('content-type') || '').split(';')[0].trim();
      if (/^text\/html/i.test(nextType)) {
        lastError = new Error('下载链接返回了网页而不是媒体文件，可能链接已失效或需要登录');
        throw lastError;
      }
      const rangeTotal = contentRangeTotal(res.headers.get('content-range'));
      if (rangeTotal) total = rangeTotal;
      else if (received === 0) total = Number(res.headers.get('content-length')) || 0;
      if (nextType) type = nextType;

      if (received > 0 && res.status === 200) {
        // The server ignored Range and sent the whole file again.
        received = 0;
        if (handle) { await handle.close().catch(() => {}); handle = null; }
        await fsp.rm(tmp, { force: true }).catch(() => {});
      } else if (received > 0 && res.status === 206) {
        const start = contentRangeStart(res.headers.get('content-range'));
        if (start >= 0 && start !== received) {
          lastError = new Error('下载断点不连续，请重试');
          throw lastError;
        }
      }
      if (!handle) handle = await fsp.open(tmp, received > 0 ? 'a' : 'w');

      try {
        for await (const chunk of res.body) {
          if (controller.signal.aborted) throw new Error('已取消');
          await handle.write(chunk);
          received += chunk.length;
          if (options.onProgress) options.onProgress(received, total);
        }
        await handle.close();
        handle = null;
        if (total && received < total) {
          lastError = new Error('下载连接提前结束');
          continue;
        }
        await fsp.rename(tmp, dest);
        return { bytes: received, type, total: total || received };
      } catch (err) {
        lastError = err;
        if (handle) { await handle.close().catch(() => {}); handle = null; }
        if (controller.signal.aborted) throw new Error('已取消');
        if (!isRetryableDownloadError(err) || attempt >= 5) throw err;
      }
    }
    throw lastError || new Error('下载失败');
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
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