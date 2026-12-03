/* HPlayer 媒体归拢 - MV3 service worker */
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
  throw new Error('没有找到正在运行的 HPlayer，请先打开 HPlayer.exe');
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
  const sources = await getSources(server.base);
  const enabled = sources.filter((source) => source.enabled);
  if (!enabled.length) throw new Error('HPlayer 里还没有启用的媒体源');
  const wanted = message.sourceId || (await chrome.storage.local.get(['importSourceId'])).importSourceId;
  const source = enabled.find((item) => item.id === wanted) || enabled[0];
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
