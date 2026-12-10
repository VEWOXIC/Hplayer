/* HolyPlayer 媒体归拢 - MV3 service worker */
const PORTS = [43110, 43111, 43112, 43113, 43114, 43115, 43116, 43117, 43118, 43119];
const SERVER_CACHE_MS = 8000;
let cachedServer = null;
let cachedAt = 0;

async function fetchJson(url, options = {}, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (err) { data = null; }
    if (!response.ok) {
      const message = (data && (data.error || data.message)) || ('HTTP ' + response.status);
      throw new Error(message);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function findServer(force = false) {
  if (!force && cachedServer && Date.now() - cachedAt < SERVER_CACHE_MS) return cachedServer;
  for (const port of PORTS) {
    const base = 'http://127.0.0.1:' + port;
    try {
      const status = await fetchJson(base + '/api/status', {}, 600);
      if (status && status.version) {
        cachedServer = { base, port, status };
        cachedAt = Date.now();
        await chrome.storage.local.set({ lastServerPort: port });
        return cachedServer;
      }
    } catch (err) { /* try next port */ }
  }
  const stored = await chrome.storage.local.get(['lastServerPort']);
  const port = Number(stored.lastServerPort);
  if (port) {
    const base = 'http://127.0.0.1:' + port;
    try {
      const status = await fetchJson(base + '/api/status', {}, 900);
      if (status && status.version) {
        cachedServer = { base, port, status };
        cachedAt = Date.now();
        return cachedServer;
      }
    } catch (err) { /* offline */ }
  }
  cachedServer = null;
  throw new Error('没有找到正在运行的 HolyPlayer，请先打开 HolyPlayer.exe');
}

async function getSources(base) {
  const data = await fetchJson(base + '/api/sources');
  return Array.isArray(data.sources) ? data.sources : [];
}

const CAPTURE_KEY = 'telegramDownloadCapture';
const CAPTURE_QUEUE_KEY = 'telegramDownloadQueue';
const CAPTURE_TTL_MS = 20 * 60 * 1000;
let captureFlushTimer = 0;
let captureFlushing = false;

function downloadPathOf(item) {
  return String((item && item.filename) || '').trim();
}

function isMediaDownload(item) {
  return /\.(jpe?g|png|gif|webp|avif|bmp|mp4|m4v|webm|mov|ogv|mkv|avi|wmv|flv|ts|m2ts)$/i.test(downloadPathOf(item));
}

function isTelegramDownload(item) {
  const url = String((item && (item.finalUrl || item.url)) || '');
  const referrer = String((item && item.referrer) || '');
  if (/^blob:https:\/\/web\.telegram\.org\//i.test(url)) return true;
  if (/web\.telegram\.org|(^|\.)t\.me\//i.test(referrer)) return true;
  if (/telesco\.pe|telegram-cdn|cdn-telegram/i.test(url)) return true;
  return false;
}

async function readCapture() {
  const data = await chrome.storage.local.get([CAPTURE_KEY]);
  const capture = data[CAPTURE_KEY];
  if (!capture) return null;
  if (Date.now() > Number(capture.expiresAt || 0)) {
    await chrome.storage.local.remove([CAPTURE_KEY, CAPTURE_QUEUE_KEY]);
    return null;
  }
  return capture;
}

async function readCaptureQueue() {
  const data = await chrome.storage.local.get([CAPTURE_QUEUE_KEY]);
  return Array.isArray(data[CAPTURE_QUEUE_KEY]) ? data[CAPTURE_QUEUE_KEY] : [];
}

async function writeCaptureQueue(queue) {
  await chrome.storage.local.set({ [CAPTURE_QUEUE_KEY]: Array.isArray(queue) ? queue : [] });
}

async function notifyCapture(capture, text, error = false) {
  if (!capture || !capture.tabId) return;
  try {
    await chrome.tabs.sendMessage(capture.tabId, {
      type: 'hplayer-capture-status',
      text: String(text || ''),
      error: Boolean(error)
    });
  } catch (err) { /* tab closed or page reloaded */ }
}

async function startDownloadCapture(message, tabId) {
  const now = Date.now();
  await chrome.storage.local.set({
    [CAPTURE_KEY]: {
      sourceId: String(message.sourceId || ''),
      tabId: Number(tabId) || 0,
      auto: Boolean(message.auto),
      hold: Boolean(message.hold),
      startedAt: now,
      expiresAt: now + CAPTURE_TTL_MS
    },
    [CAPTURE_QUEUE_KEY]: []
  });
  if (tabId) {
    await chrome.tabs.sendMessage(tabId, {
      type: 'hplayer-capture-status',
      text: message.auto
        ? '已开启 Telegram 原生下载，完成后会自动入库。'
        : '监听已开启：在 Telegram 里点击视频的下载按钮，完成后会自动入库。'
    }).catch(() => {});
  }
  return { ok: true, expiresAt: now + CAPTURE_TTL_MS };
}

async function enqueueCapturedDownload(item) {
  const capture = await readCapture();
  if (!capture) return;
  const path = downloadPathOf(item);
  if (!path || !isMediaDownload(item) || !isTelegramDownload(item)) return;
  const startedAt = Date.parse(String(item.startTime || ''));
  if (Number.isFinite(startedAt) && startedAt < Number(capture.startedAt || 0) - 5000) return;
  const queue = await readCaptureQueue();
  if (queue.some((entry) => String(entry.path).toLowerCase() === path.toLowerCase())) return;
  const name = path.split(/[\\/]/).pop() || '媒体';
  queue.push({ path, name, size: Number(item.fileSize) || Number(item.totalBytes) || 0 });
  await writeCaptureQueue(queue);
  await notifyCapture(capture, '检测到下载，正在入库：' + name);
  if (!capture.hold) scheduleCaptureFlush(1200);
}

function scheduleCaptureFlush(delay) {
  if (captureFlushTimer) clearTimeout(captureFlushTimer);
  captureFlushTimer = setTimeout(() => {
    captureFlushTimer = 0;
    drainCaptureQueue();
  }, Math.max(500, Number(delay) || 1200));
}

async function waitImportFinished(base, jobId, timeoutMs) {
  const deadline = Date.now() + (Number(timeoutMs) || 10 * 60 * 1000);
  for (;;) {
    const data = await fetchJson(base + '/api/import/status', {}, 15000);
    const job = data && data.job;
    if (!job || job.status !== 'running') return job;
    if (Date.now() > deadline) throw new Error('入库超时，请稍后在任务中心查看');
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

async function drainCaptureQueue() {
  if (captureFlushing) return;
  captureFlushing = true;
  try {
    for (;;) {
      const capture = await readCapture();
      if (!capture) {
        await writeCaptureQueue([]);
        break;
      }
      let queue = await readCaptureQueue();
      if (!queue.length) break;
      const batch = queue.slice(0, 40);
      const server = await findServer();
      const { source } = await pickSource(capture.sourceId, server);
      const picked = await fetchJson(server.base + '/api/local-import/pick', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths: batch.map((entry) => entry.path) })
      }, 60000);
      const files = Array.isArray(picked && picked.files) ? picked.files : [];
      const paths = files.map((file) => String(file.path || '')).filter(Boolean);
      if (!paths.length) throw new Error('下载文件不存在或不是媒体文件');
      const payload = {
        sourceId: source.id,
        paths,
        removeSource: true,
        dedupe: true
      };
      if (paths.length >= 2) {
        payload.groups = [{
          label: 'Telegram 下载 ' + new Date().toLocaleString('zh-CN'),
          paths
        }];
      }
      const started = await fetchJson(server.base + '/api/local-import/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }, 60000);
      const jobId = started && started.job ? started.job.id : '';
      const job = jobId ? await waitImportFinished(server.base, jobId, 10 * 60 * 1000) : started.job;
      const finishedPaths = new Set(paths.map((value) => value.toLowerCase()));
      queue = (await readCaptureQueue()).filter((entry) => !finishedPaths.has(String(entry.path).toLowerCase()));
      await writeCaptureQueue(queue);
      const imported = job && Number(job.imported);
      const skipped = job && Number(job.skipped);
      let text = '已入库 ' + (Number.isFinite(imported) ? imported : paths.length) + ' 个下载文件';
      if (skipped) text += ' · 跳过重复 ' + skipped;
      await notifyCapture(capture, text);
      await chrome.storage.local.set({
        [CAPTURE_KEY]: Object.assign({}, capture, { expiresAt: Date.now() + CAPTURE_TTL_MS })
      });
    }
  } catch (err) {
    const capture = await readCapture();
    await notifyCapture(capture, '下载入库失败：' + (err.message || err), true);
  } finally {
    captureFlushing = false;
    if ((await readCaptureQueue()).length) scheduleCaptureFlush(5000);
  }
}

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta || !delta.state || delta.state.current !== 'complete') return;
  chrome.downloads.search({ id: delta.id }).then((items) => {
    const item = items && items[0];
    if (item) enqueueCapturedDownload(item).catch(() => {});
  }).catch(() => {});
});


function gofileTokenFromStorage(raw) {
  if (!raw) return '';
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (parsed && typeof parsed.token === 'string') return parsed.token;
    const accounts = parsed && parsed.accounts;
    if (accounts && typeof accounts === 'object') {
      const activeId = parsed.activeId;
      if (activeId && accounts[activeId] && typeof accounts[activeId].token === 'string') return accounts[activeId].token;
      for (const value of Object.values(accounts)) {
        if (value && typeof value.token === 'string') return value.token;
      }
    }
  } catch (err) { /* ignore malformed storage */ }
  return '';
}

async function readGofileToken(tabId) {
  if (!tabId) return '';
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        try { return localStorage.getItem('gofile.accounts') || ''; } catch (err) { return ''; }
      }
    });
    const raw = results && results[0] ? results[0].result : '';
    return gofileTokenFromStorage(raw);
  } catch (err) {
    return '';
  }
}

async function runImport(message) {
  const urls = (Array.isArray(message.urls) ? message.urls : [message.url])
    .filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
    .map((url) => url.trim())
    .slice(0, 20);
  if (!urls.length) throw new Error('没有可导入的链接');
  const server = await findServer();
  const { source } = await pickSource(message.sourceId, server);
  let token = message.gofileToken || '';
  if (!token && urls.some((url) => /gofile\.io/i.test(url)) && message.tabId) {
    token = await readGofileToken(message.tabId);
  }
  const resolved = await fetchJson(server.base + '/api/import/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls, gofileToken: token || undefined })
  }, 45000);
  const groups = Array.isArray(resolved.groups) ? resolved.groups : [];
  if (!groups.length) throw new Error('没有解析到可下载的媒体');
  const started = await fetchJson(server.base + '/api/import/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      resolveId: resolved.resolveId,
      sourceId: source.id,
      stack: message.stack !== false
    })
  }, 20000);
  await chrome.storage.local.set({ importSourceId: source.id, lastImportAt: Date.now() });
  return {
    ok: true,
    base: server.base,
    source: { id: source.id, name: source.name, path: source.path },
    groups: groups.map((group) => ({ title: group.title, kind: group.kind, files: (group.files || []).length })),
    fileCount: groups.reduce((sum, group) => sum + (group.files ? group.files.length : 0), 0),
    job: started.job
  };
}

async function pickSource(requested, existingServer) {
  const server = existingServer || await findServer();
  const sources = await getSources(server.base);
  const enabled = sources.filter((source) => source.enabled);
  if (!enabled.length) throw new Error('HolyPlayer 里还没有启用的媒体源');
  const stored = await chrome.storage.local.get(['importSourceId']);
  const source = enabled.find((item) => item.id === requested)
    || enabled.find((item) => item.id === stored.importSourceId)
    || enabled[0];
  return { server, source };
}

function normalizeImportGroups(groups) {
  const out = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    const files = [];
    for (const file of Array.isArray(group && group.files) ? group.files : []) {
      const url = String((file && (file.url || file.src)) || '').trim();
      if (!/^https?:\/\//i.test(url)) continue;
      files.push({
        url,
        name: String(file.name || 'media'),
        size: Number(file.size) || 0,
        type: String(file.type || '')
      });
    }
    if (!files.length) continue;
    out.push({
      title: String(group.title || 'Telegram'),
      kind: String(group.kind || 'telegram'),
      pageUrl: String(group.pageUrl || ''),
      files
    });
  }
  return out;
}

async function resolveImportOnly(message) {
  const urls = (Array.isArray(message.urls) ? message.urls : [message.url])
    .filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
    .map((url) => url.trim())
    .slice(0, 20);
  if (!urls.length) throw new Error('没有可解析的链接');
  const server = await findServer();
  const { source } = await pickSource(message.sourceId, server);
  const resolved = await fetchJson(server.base + '/api/import/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ urls, gofileToken: message.gofileToken || undefined })
  }, 45000);
  const groups = normalizeImportGroups(resolved.groups);
  if (!groups.length) throw new Error('没有解析到可下载的媒体');
  return {
    ok: true,
    base: server.base,
    source: { id: source.id, name: source.name, path: source.path },
    groups,
    fileCount: groups.reduce((sum, group) => sum + group.files.length, 0)
  };
}

async function importSelectedGroups(message) {
  const groups = normalizeImportGroups(message.groups);
  if (!groups.length) throw new Error('请至少选择一个媒体');
  if (groups.reduce((sum, group) => sum + group.files.length, 0) > 40) {
    throw new Error('一次最多导入 40 个媒体');
  }
  const { server, source } = await pickSource(message.sourceId);
  const started = await fetchJson(server.base + '/api/import/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      groups,
      sourceId: source.id,
      stack: message.stack !== false
    })
  }, 20000);
  await chrome.storage.local.set({ importSourceId: source.id, lastImportAt: Date.now() });
  return {
    ok: true,
    base: server.base,
    source: { id: source.id, name: source.name, path: source.path },
    fileCount: groups.reduce((sum, group) => sum + group.files.length, 0),
    job: started.job
  };
}

async function beginTelegramUpload(message) {
  const groups = Array.isArray(message.groups) ? message.groups : [];
  if (!groups.length) throw new Error('没有要上传的媒体');
  const { server, source } = await pickSource(message.sourceId);
  const data = await fetchJson(server.base + '/api/import/upload/begin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ groups, sourceId: source.id, stack: message.stack !== false })
  }, 20000);
  await chrome.storage.local.set({ importSourceId: source.id, lastImportAt: Date.now() });
  return {
    ok: true,
    uploadId: data.uploadId,
    base: server.base,
    source: { id: source.id, name: source.name, path: source.path }
  };
}

async function uploadMediaBytes(uploadId, gi, fi, offset, bytes) {
  const server = await findServer();
  const url = server.base + '/api/import/upload/chunk?uploadId=' + encodeURIComponent(uploadId) +
    '&gi=' + gi + '&fi=' + fi + '&offset=' + offset;
  const data = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes
  }, 180000);
  return { received: data.received, size: data.size };
}

async function sendTelegramChunk(message) {
  const uploadId = String(message.uploadId || '');
  if (!uploadId) throw new Error('上传任务缺少 id');
  const gi = Number(message.gi);
  const fi = Number(message.fi);
  const offset = Number(message.offset);
  if (!Number.isInteger(gi) || !Number.isInteger(fi) || !Number.isInteger(offset) || offset < 0) {
    throw new Error('上传位置不合法');
  }
  const binary = atob(String(message.data || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const data = await uploadMediaBytes(uploadId, gi, fi, offset, bytes);
  return { ok: true, received: data.received, size: data.size };
}

async function fetchTelegramMedia(message) {
  const uploadId = String(message.uploadId || '');
  if (!uploadId) throw new Error('上传任务缺少 id');
  const gi = Number(message.gi);
  const fi = Number(message.fi);
  const url = String(message.url || '').trim();
  if (!Number.isInteger(gi) || !Number.isInteger(fi)) throw new Error('媒体位置不合法');
  if (!/^https?:\/\//i.test(url)) throw new Error('媒体地址不是 http(s)');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10 * 60 * 1000);
  try {
    const response = await fetch(url, {
      credentials: 'include',
      cache: 'force-cache',
      signal: controller.signal
    });
    if (!response.ok) throw new Error('读取媒体失败：HTTP ' + response.status);
    const type = String(response.headers.get('content-type') || '');
    if (/^text\/html/i.test(type)) throw new Error('媒体地址返回了网页，可能登录已过期');
    const reader = response.body.getReader();
    let offset = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const value = step.value;
      for (let p = 0; p < value.length; p += 256 * 1024) {
        const slice = value.subarray(p, Math.min(p + 256 * 1024, value.length));
        await uploadMediaBytes(uploadId, gi, fi, offset, slice);
        offset += slice.length;
      }
    }
    return { ok: true, size: offset, type };
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('读取媒体超时');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function resolveTelegramDoc(tabId, docId) {
  const id = String(docId || '').trim();
  if (!tabId || !id) throw new Error('缺少 Telegram 文档信息');
  let frames;
  try {
    frames = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: async (targetDocId) => {
        try {
          const scope = window.rootScope;
          const docs = scope && scope.managers && scope.managers.appDocsManager;
          if (!docs) return { error: 'Telegram 文档管理器尚未就绪，请刷新页面后重试' };
          let doc = null;
          try { doc = docs.getDocById(targetDocId); } catch (err) { doc = null; }
          if (!doc && typeof docs.getDoc === 'function') doc = docs.getDoc(targetDocId);
          if (!doc) return { error: 'Telegram 还没有缓存这个视频，请先点开它再试' };
          const downloader = window.appDownloadManager;
          if (!downloader || typeof downloader.downloadMediaURL !== 'function') {
            return { error: 'Telegram 下载器尚未就绪，请刷新页面后重试' };
          }
          const url = await downloader.downloadMediaURL({ media: doc });
          if (!url) return { error: 'Telegram 没有返回媒体地址' };
          return {
            url: String(url),
            name: String(doc.file_name || doc.fileName || ''),
            mime: String(doc.mime_type || doc.mimeType || ''),
            size: Number(doc.size) || 0
          };
        } catch (err) {
          return { error: (err && err.message) || 'Telegram 下载失败' };
        }
      },
      args: [id]
    });
  } catch (err) {
    throw new Error((err && err.message) || '无法调用 Telegram 页面脚本');
  }
  const result = frames && frames[0] && frames[0].result;
  if (!result || result.error) throw new Error((result && result.error) || 'Telegram 没有返回媒体');
  return { ok: true, ...result };
}

async function finishTelegramUpload(message) {
  const uploadId = String(message.uploadId || '');
  if (!uploadId) throw new Error('上传任务缺少 id');
  const server = await findServer();
  const data = await fetchJson(server.base + '/api/import/upload/finish', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId })
  }, 180000);
  return { ok: true, base: server.base, job: data.job };
}

async function skipTelegramUpload(message) {
  const uploadId = String(message.uploadId || '');
  if (!uploadId) throw new Error('上传任务缺少 id');
  const gi = Number(message.gi);
  const fi = Number(message.fi);
  if (!Number.isInteger(gi) || !Number.isInteger(fi) || gi < 0 || fi < 0) {
    throw new Error('上传文件位置不合法');
  }
  const server = await findServer();
  const data = await fetchJson(server.base + '/api/import/upload/skip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadId, gi, fi, error: String(message.error || '读取失败') })
  }, 15000);
  return { ok: true, base: server.base, job: data.job };
}

async function abortTelegramUpload(message) {
  const uploadId = String(message.uploadId || '');
  if (!uploadId) return { ok: true };
  try {
    const server = await findServer();
    await fetchJson(server.base + '/api/import/upload/abort', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId })
    }, 15000);
  } catch (err) { /* 任务可能已经结束 */ }
  return { ok: true };
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== 'hplayer-upload') return;
  port.onMessage.addListener((message) => {
    const replyTo = message && message.replyTo;
    const reply = (payload) => {
      try { port.postMessage(Object.assign({ replyTo }, payload)); } catch (err) { /* port closed */ }
    };
    if (!message || !message.cmd) {
      reply({ ok: false, error: '未知的上传指令' });
      return;
    }
    let task;
    const tabId = port.sender && port.sender.tab ? port.sender.tab.id : 0;
    if (message.cmd === 'ping') task = Promise.resolve({ ok: true });
    else if (message.cmd === 'begin') task = beginTelegramUpload(message);
    else if (message.cmd === 'chunk') task = sendTelegramChunk(message);
    else if (message.cmd === 'fetch') task = fetchTelegramMedia(message);
    else if (message.cmd === 'resolve-doc') task = resolveTelegramDoc(tabId, message.docId);
    else if (message.cmd === 'finish') task = finishTelegramUpload(message);
    else if (message.cmd === 'skip') task = skipTelegramUpload(message);
    else if (message.cmd === 'abort') task = abortTelegramUpload(message);
    else {
      reply({ ok: false, error: '未知的上传指令' });
      return;
    }
    task.then(reply).catch((err) => {
      cachedServer = null;
      reply({ ok: false, error: err.message || '上传失败' });
    });
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'telegram-capture-start') {
    const tabId = message.tabId || (sender.tab ? sender.tab.id : 0);
    startDownloadCapture(message, tabId)
      .then((result) => sendResponse(result))
      .catch((err) => sendResponse({ ok: false, error: err.message || '无法启动下载监听' }));
    return true;
  }
  if (message.type === 'telegram-capture-status') {
    readCapture()
      .then((capture) => sendResponse({ ok: true, active: Boolean(capture), expiresAt: capture ? capture.expiresAt : 0 }))
      .catch(() => sendResponse({ ok: true, active: false }));
    return true;
  }
  if (message.type === 'telegram-capture-release') {
    (async () => {
      const capture = await readCapture();
      if (!capture) return sendResponse({ ok: true });
      await chrome.storage.local.set({
        [CAPTURE_KEY]: Object.assign({}, capture, { hold: false, expiresAt: Date.now() + CAPTURE_TTL_MS })
      });
      scheduleCaptureFlush(50);
      sendResponse({ ok: true });
    })().catch((err) => sendResponse({ ok: false, error: err.message || '无法释放下载队列' }));
    return true;
  }
  if (message.type === 'ping') {
    findServer(true)
      .then(async (server) => {
        const sources = await getSources(server.base);
        sendResponse({
          ok: true,
          base: server.base,
          version: server.status.version,
          count: server.status.count || 0,
          sources: sources.filter((source) => source.enabled)
        });
      })
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  if (message.type === 'telegram-collect') {
    const tabId = message.tabId || (sender.tab ? sender.tab.id : 0);
    if (!tabId) {
      sendResponse({ ok: false, error: '无法定位当前标签页' });
      return false;
    }
    chrome.tabs.sendMessage(tabId, { type: 'hplayer-collect-current', stack: message.stack !== false })
      .then((result) => sendResponse(result || { ok: false, error: '页面没有响应' }))
      .catch((err) => sendResponse({ ok: false, error: '无法在当前页面收集媒体，请刷新页面后重试（' + (err.message || err) + '）' }));
    return true;
  }
  if (message.type === 'telegram-resolve') {
    const tabId = message.tabId || (sender.tab ? sender.tab.id : 0);
    resolveImportOnly({ ...message, tabId })
      .then((result) => sendResponse(result))
      .catch((err) => {
        cachedServer = null;
        sendResponse({ ok: false, error: err.message || '解析失败' });
      });
    return true;
  }
  if (message.type === 'telegram-import-selected') {
    importSelectedGroups(message)
      .then((result) => sendResponse(result))
      .catch((err) => {
        cachedServer = null;
        sendResponse({ ok: false, error: err.message || '导入失败' });
      });
    return true;
  }
  if (message.type === 'grab') {
    chrome.action.setBadgeText({ text: '…' });
    chrome.action.setBadgeBackgroundColor({ color: '#6f86ff' });
    const tabId = message.tabId || (sender.tab ? sender.tab.id : 0);
    runImport({ ...message, tabId })
      .then((result) => {
        chrome.action.setBadgeText({ text: '✓' });
        chrome.action.setBadgeBackgroundColor({ color: '#3fbf8f' });
        setTimeout(() => chrome.action.setBadgeText({ text: '' }), 3500);
        sendResponse(result);
      })
      .catch((err) => {
        chrome.action.setBadgeText({ text: '!' });
        chrome.action.setBadgeBackgroundColor({ color: '#e06060' });
        setTimeout(() => chrome.action.setBadgeText({ text: '' }), 5000);
        cachedServer = null;
        sendResponse({ ok: false, error: err.message || '导入失败' });
      });
    return true;
  }
  return false;
});
