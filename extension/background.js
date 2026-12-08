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
    if (message.cmd === 'begin') task = beginTelegramUpload(message);
    else if (message.cmd === 'chunk') task = sendTelegramChunk(message);
    else if (message.cmd === 'fetch') task = fetchTelegramMedia(message);
    else if (message.cmd === 'finish') task = finishTelegramUpload(message);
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
