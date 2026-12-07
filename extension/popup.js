const els = {
  dot: document.getElementById('statusDot'),
  serverText: document.getElementById('serverText'),
  pageKind: document.getElementById('pageKind'),
  pageTitle: document.getElementById('pageTitle'),
  pageUrl: document.getElementById('pageUrl'),
  sourceSelect: document.getElementById('sourceSelect'),
  stackCheck: document.getElementById('stackCheck'),
  sendBtn: document.getElementById('sendBtn'),
  result: document.getElementById('result'),
  openBtn: document.getElementById('openBtn')
};
let server = null;
let tab = null;
let pageInfo = null;

function setResult(text, isError = false) {
  els.result.textContent = text;
  els.result.classList.toggle('error', isError);
  els.result.hidden = false;
}

function describe(tab) {
  const url = tab && tab.url ? tab.url : '';
  let type = 'other';
  let kind = '页面';
  let title = tab && tab.title ? tab.title : '当前页面';
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host === 'gofile.io' || host.endsWith('.gofile.io')) { type = 'gofile'; kind = 'Gofile'; }
    else if (host === 'twiclip.app' || host.endsWith('.twiclip.app')) {
      type = 'twiclip'; kind = 'Twiclip';
      if (!parsed.searchParams.get('clip') && !/^\/(?:clip|tweet|video|media\/video)\//.test(parsed.pathname)) type = 'twiclip-other';
    }
    else if (host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com')) {
      if (/\/status\/\d+/.test(parsed.pathname)) { type = 'tweet'; kind = '推文'; }
      else { type = 'twitter-other'; kind = 'X 页面'; }
    } else if (host === 't.me' || host === 'telegram.me' || host === 'telegram.dog') {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (parts[0] === 's' && parts[1]) {
        type = 'telegram'; kind = 'Telegram 频道';
        title = 'Telegram 频道 · ' + parts[1];
      } else if (parts[0] && /^\d+$/.test(parts[1] || '')) {
        type = 'telegram'; kind = 'Telegram 帖子';
        title = 'Telegram 帖子 · ' + parts[0] + ' #' + parts[1];
      } else if (parts[0] && !/^(c|joinchat|addstickers|share|s)$/.test(parts[0])) {
        type = 'telegram'; kind = 'Telegram 频道';
        title = 'Telegram 频道 · ' + parts[0];
      } else {
        type = 'telegram-other'; kind = 'Telegram';
      }
    } else if (host === 'web.telegram.org') {
      type = 'telegram-web'; kind = 'Telegram Web';
      title = tab && tab.title ? tab.title : 'Telegram Web';
    } else if (/\.(mp4|webm|mov|m4v|jpg|jpeg|png|webp|gif|avif|bmp)(\?|$)/i.test(parsed.pathname + parsed.search)) {
      type = 'direct'; kind = '直链';
    }
    const handle = parsed.pathname.split('/').filter(Boolean).pop() || host;
    if (type === 'gofile') title = 'Gofile 目录 · ' + (handle || '');
    if (type === 'twiclip') title = 'Twiclip 视频 · ' + (parsed.searchParams.get('clip') || handle || '');
    if (type === 'tweet') title = title.replace(/\s*\/\s*X$/, '');
  } catch (err) { /* keep defaults */ }
  return { url, type, kind, title };
}

async function loadServer() {
  const response = await chrome.runtime.sendMessage({ type: 'ping' });
  if (!response || !response.ok) throw new Error(response && response.error ? response.error : 'HolyPlayer 未运行');
  server = response;
  els.dot.className = 'status-dot on';
  const expected = chrome.runtime.getManifest().version;
  const suffix = response.version && response.version !== expected ? ' · 建议更新到 ' + expected : '';
  els.serverText.textContent = '已连接 HolyPlayer v' + response.version + ' · ' + response.count + ' 项' + suffix;
  els.sourceSelect.replaceChildren();
  if (!response.sources.length) {
    const option = new Option('没有启用的媒体源', '');
    els.sourceSelect.append(option);
    els.sourceSelect.disabled = true;
    els.sendBtn.disabled = true;
    setResult('请先在 HolyPlayer 里添加并启用一个媒体源。', true);
    return;
  }
  els.sourceSelect.disabled = false;
  const stored = await chrome.storage.local.get(['importSourceId']);
  for (const source of response.sources) {
    const option = new Option((source.name || source.path) + ' · ' + source.path, source.id);
    els.sourceSelect.append(option);
  }
  const wanted = stored.importSourceId;
  if (wanted && response.sources.some((source) => source.id === wanted)) els.sourceSelect.value = wanted;
  els.sendBtn.disabled = !canSend();
}

function canSend() {
  if (!server || !pageInfo) return false;
  if (pageInfo.type === 'other' || pageInfo.type === 'twitter-other' || pageInfo.type === 'twiclip-other' || pageInfo.type === 'telegram-other') return false;
  return Boolean(els.sourceSelect.value);
}

async function init() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  tab = tabs && tabs[0] ? tabs[0] : null;
  pageInfo = describe(tab);
  els.pageKind.textContent = pageInfo.kind;
  els.pageTitle.textContent = pageInfo.title;
  els.pageUrl.textContent = pageInfo.url || '无法读取当前页面';
  els.sendBtn.textContent = pageInfo.type === 'gofile' ? '收集 Gofile 目录'
    : pageInfo.type === 'twiclip' ? '收集 Twiclip 视频'
      : pageInfo.type === 'tweet' ? '收集推文媒体'
        : pageInfo.type === 'telegram' ? '选择 Telegram 媒体'
          : pageInfo.type === 'telegram-web' ? '选择当前媒体' : '发送当前页面';
  const stored = await chrome.storage.local.get(['stackDefault']);
  els.stackCheck.checked = stored.stackDefault !== false;
  try { await loadServer(); }
  catch (err) {
    els.dot.className = 'status-dot err';
    els.serverText.textContent = '未连接';
    els.sendBtn.disabled = true;
    setResult(err.message + '。先双击 HolyPlayer.exe，再回到这里。', true);
    return;
  }
  if (!canSend()) {
    els.sendBtn.disabled = true;
    if (pageInfo.type === 'twitter-other') setResult('这个 X 页面不是单条推文。打开推文详情页再发送，或复制媒体直链到 HolyPlayer。', true);
    else if (pageInfo.type === 'twiclip-other') setResult('这个 Twiclip 页面还没有选中视频。打开某个视频的播放页后再发送。', true);
    else if (pageInfo.type === 'telegram-other') setResult('这个 Telegram 页面暂不支持。可用公开频道页 t.me/s/<频道>、帖子页，或在 web.telegram.org 里点「收集当前媒体」。', true);
    else if (pageInfo.type === 'other') setResult('这个页面不是 Gofile 目录、Twiclip 视频、推文、Telegram 频道或媒体直链。也可以在 HolyPlayer 里按 U 粘贴链接。', true);
  }
}

els.sendBtn.addEventListener('click', async () => {
  if (!canSend()) return;
  const sourceId = els.sourceSelect.value;
  const stack = els.stackCheck.checked;
  await chrome.storage.local.set({ importSourceId: sourceId, stackDefault: stack });
  els.sendBtn.disabled = true;
  const label = els.sendBtn.textContent;
  els.sendBtn.textContent = '发送中…';
  setResult('正在解析，Gofile 目录和 Telegram 频道可能需要几秒…');
  try {
    if (pageInfo.type === 'telegram' || pageInfo.type === 'telegram-web') {
      if (!tab || !tab.id) throw new Error('无法定位当前标签页');
      const response = await chrome.tabs.sendMessage(tab.id, {
        type: 'hplayer-open-telegram-picker',
        sourceId,
        stack
      });
      if (!response || !response.ok) throw new Error(response && response.error ? response.error : '无法打开媒体选择器');
      const sourceName = els.sourceSelect.selectedOptions[0]
        ? els.sourceSelect.selectedOptions[0].textContent.split(' · ')[0]
        : '目标源';
      setResult(response.started
        ? '已在页面上打开媒体选择器。勾选具体视频或某条消息里的多个视频，再点「导入选中」写入「' + sourceName + '」。'
        : (response.error || '页面正在读取媒体，请稍候…'));
      return;
    }
    const response = await chrome.runtime.sendMessage({
      type: 'grab', urls: [pageInfo.url], sourceId, stack, tabId: tab ? tab.id : 0
    });
    if (!response || !response.ok) throw new Error(response && response.error ? response.error : '导入失败');
    const names = (response.groups || []).map((group) => group.title).filter(Boolean).slice(0, 2).join('、');
    setResult('已开始导入 ' + response.fileCount + ' 个文件到「' + response.source.name + '」' +
      (names ? '：' + names : '') + '。下载和扫描在 HolyPlayer 后台继续。');
  } catch (err) {
    setResult(err.message || '导入失败', true);
  } finally {
    els.sendBtn.disabled = false;
    els.sendBtn.textContent = label;
  }
});

els.openBtn.addEventListener('click', async () => {
  const url = server ? server.base : 'http://127.0.0.1:43110';
  await chrome.tabs.create({ url });
});

init();
