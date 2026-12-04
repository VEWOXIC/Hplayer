// HolyPlayer 浏览器插件页面脚本：Gofile / X / Twiclip / Telegram
(() => {
  if (document.getElementById('hplayer-grab-root')) return;

  const host = location.hostname;
  const isGofile = host === 'gofile.io' || host.endsWith('.gofile.io');
  const isTwitter = host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com');
  const isTwiclip = host === 'twiclip.app' || host.endsWith('.twiclip.app');
  const isTme = host === 't.me' || host === 'telegram.me' || host === 'telegram.dog';
  const isTelegramWeb = host === 'web.telegram.org';

  const tmePath = location.pathname;
  const tmeSupported = isTme && (
    /^\/s\/[A-Za-z0-9_]{2,}\/?$/.test(tmePath) ||
    /^\/[A-Za-z0-9_]{2,}\/\d+\/?$/.test(tmePath) ||
    (/^\/[A-Za-z0-9_]{2,}\/?$/.test(tmePath) && !/^\/(?:s|iv|c|joinchat|addstickers|share|proxy)\/?$/.test(tmePath))
  );

  if (!isGofile && !isTwitter && !isTwiclip && !isTelegramWeb && !tmeSupported) return;

  const TELEGRAM_MAIN_FILE = 'telegram-main.js';
  const pending = new Map();
  let mainReady = false;
  let mainInjected = false;
  let activeUpload = null;

  const root = document.createElement('div');
  root.id = 'hplayer-grab-root';
  const shadow = root.attachShadow({ mode: 'open' });
  shadow.innerHTML = [
    '<style>',
    ':host { all: initial; }',
    '.wrap { position: fixed; right: 18px; bottom: 18px; z-index: 2147483647; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }',
    '.panel { display: none; max-width: 300px; margin-bottom: 10px; padding: 12px 14px; border-radius: 12px; background: #11141c; color: #e8ebf5; font-size: 12px; line-height: 1.6; box-shadow: 0 12px 30px rgba(0,0,0,.45); border: 1px solid rgba(255,255,255,.12); white-space: pre-line; word-break: break-word; }',
    '.panel.show { display: block; }',
    '.panel.error { border-color: rgba(255,107,107,.65); color: #ffb4b4; }',
    '.btn { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border: 0; border-radius: 999px; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; background: linear-gradient(135deg, #6f86ff, #8f6bff); box-shadow: 0 8px 24px rgba(111,134,255,.4); }',
    '.btn:disabled { opacity: .6; cursor: default; }',
    '.dot { width: 7px; height: 7px; border-radius: 50%; background: #7dffa1; }',
    '</style>',
    '<div class="wrap">',
    '  <div class="panel"></div>',
    '  <button class="btn" type="button"><span class="dot"></span><span class="label">发送到 HolyPlayer</span></button>',
    '</div>'
  ].join('');

  const panel = shadow.querySelector('.panel');
  const btn = shadow.querySelector('.btn');
  const label = shadow.querySelector('.label');

  function show(text, isError = false) {
    panel.textContent = String(text || '');
    panel.classList.add('show');
    panel.classList.toggle('error', Boolean(isError));
  }

  function hide() {
    panel.classList.remove('show');
  }

  function setBusy(busy, text) {
    btn.disabled = busy;
    label.textContent = text || (busy ? '处理中…' : '发送到 HolyPlayer');
  }

  function detectLabel() {
    if (isTelegramWeb) return '收集当前媒体';
    if (isTme) return '导入 Telegram 媒体';
    if (isGofile) return '发送到 HolyPlayer';
    if (isTwiclip) return '收集 Twiclip 视频';
    if (isTwitter) return '收集推文媒体';
    return '发送到 HolyPlayer';
  }

  label.textContent = detectLabel();

  function tweetUrl() {
    const match = location.pathname.match(/\/status\/(\d+)/);
    return match ? 'https://x.com/i/status/' + match[1] : '';
  }

  function gofileToken() {
    try {
      const raw = localStorage.getItem('gofile.accounts');
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'string') return parsed;
      return parsed && (parsed.token || parsed.accountToken) ? String(parsed.token || parsed.accountToken) : '';
    } catch (err) {
      return '';
    }
  }

  function urlsForPage() {
    if (isGofile) return [location.href];
    if (isTwiclip) return /[?&]clip=|^\/(?:clip|tweet|video|media\/video)\//.test(location.search + location.pathname) ? [location.href] : [];
    if (isTwitter) return tweetUrl() ? [tweetUrl()] : [];
    if (tmeSupported) return [location.href];
    return [];
  }

  async function sendGrab() {
    const urls = urlsForPage();
    if (!urls.length) {
      show('这个页面没有可导入的媒体。打开单条推文、Twiclip 视频或 Telegram 帖子再试。', true);
      return;
    }
    setBusy(true, '发送中…');
    show('正在解析页面…');
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'grab',
        urls,
        gofileToken: isGofile ? gofileToken() : '',
        stack: true
      });
      if (!response || !response.ok) throw new Error(response && response.error ? response.error : '导入失败');
      const names = (response.groups || []).map((group) => group.title).filter(Boolean).slice(0, 3).join('、');
      show('已发送到 HolyPlayer\n' + response.fileCount + ' 个文件' + (names ? '\n' + names : '') + '\n下载和扫描在 HolyPlayer 后台继续。');
      setTimeout(hide, 9000);
    } catch (err) {
      show(err.message || '导入失败', true);
    } finally {
      setBusy(false, detectLabel());
    }
  }

  function postMain(type, extra) {
    window.postMessage(Object.assign({ __hplayer: 'content', type }, extra || {}), '*');
  }

  function injectMainScript() {
    if (mainInjected) return;
    mainInjected = true;
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL(TELEGRAM_MAIN_FILE);
    script.onload = () => script.remove();
    script.onerror = () => { mainInjected = false; };
    (document.head || document.documentElement).appendChild(script);
  }

  function ensureMain(timeout = 6000) {
    injectMainScript();
    if (mainReady) return Promise.resolve(true);
    postMain('hello', {});
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (mainReady) {
          clearInterval(timer);
          resolve(true);
        } else if (Date.now() - started > timeout) {
          clearInterval(timer);
          resolve(false);
        }
      }, 120);
    });
  }

  function connectUpload() {
    const port = chrome.runtime.connect({ name: 'hplayer-upload' });
    const waiting = new Map();
    let seq = 0;
    port.onMessage.addListener((message) => {
      if (!message || !message.replyTo) return;
      const entry = waiting.get(message.replyTo);
      if (!entry) return;
      waiting.delete(message.replyTo);
      entry(message);
    });
    port.onDisconnect.addListener(() => {
      for (const entry of waiting.values()) entry({ ok: false, error: '与插件后台的连接断开了' });
      waiting.clear();
    });
    return {
      request(payload, timeout = 30000) {
        const replyTo = ++seq;
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            waiting.delete(replyTo);
            resolve({ ok: false, error: '插件后台响应超时' });
          }, timeout);
          waiting.set(replyTo, (message) => {
            clearTimeout(timer);
            resolve(message);
          });
          port.postMessage(Object.assign({ replyTo }, payload));
        });
      },
      close() {
        try { port.disconnect(); } catch (err) { /* ignore */ }
      }
    };
  }

  function requestCandidates(timeout = 30000) {
    return new Promise((resolve, reject) => {
      const requestId = 'req_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('读取页面媒体超时，请刷新 Telegram 页面后重试'));
      }, timeout);
      pending.set(requestId, {
        resolve: (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      postMain('collect', { requestId });
    });
  }

  function streamAndUpload(port, uploadId, files, total) {
    return new Promise((resolve, reject) => {
      const requestId = 'str_' + Math.random().toString(36).slice(2);
      const state = { requestId, done: 0, errors: [] };
      activeUpload = state;
      let failed = false;
      const fail = (err) => {
        if (failed) return;
        failed = true;
        pending.delete(requestId);
        activeUpload = null;
        postMain('cancel', { requestId });
        port.request({ cmd: 'abort', uploadId }, 5000);
        reject(err);
      };
      pending.set(requestId, {
        handler: (data) => {
          if (data.type === 'chunk') {
            port.request({
              cmd: 'chunk',
              uploadId,
              gi: data.gi,
              fi: data.fi,
              offset: data.offset,
              data: data.data
            }, 180000).then((reply) => {
              if (!reply || !reply.ok) throw new Error((reply && reply.error) || '上传分块失败');
              postMain('ack', { requestId, gi: data.gi, fi: data.fi, offset: data.offset });
            }).catch(fail);
            return;
          }
          if (data.type === 'file-start') {
            show('正在读取 ' + Math.min(state.done + 1, total) + '/' + total + ' · ' + (data.name || '媒体'));
            return;
          }
          if (data.type === 'file-error') {
            state.done += 1;
            state.errors.push(data.error || '未知错误');
            return;
          }
          if (data.type === 'file-done') {
            state.done += 1;
            return;
          }
          if (data.type === 'stream-done') {
            pending.delete(requestId);
            activeUpload = null;
            resolve(state);
            return;
          }
          if (data.type === 'error') {
            pending.delete(requestId);
            activeUpload = null;
            reject(new Error(data.error || '读取媒体失败'));
          }
        }
      });
      postMain('stream', { requestId, files });
    });
  }

  async function collectTelegramMedia(stack = true) {
    if (activeUpload) {
      show('正在读取媒体，请稍候…');
      return;
    }
    setBusy(true, '读取中…');
    show('正在读取当前 Telegram 页面的媒体…');
    try {
      if (!(await ensureMain())) throw new Error('无法连接页面脚本，请刷新 web.telegram.org 后重试');
      const result = await requestCandidates();
      const groups = (result && result.groups ? result.groups : []).filter((group) => group.files && group.files.length);
      if (!groups.length) {
        throw new Error('没有找到可导入的图片或视频。先点开一条消息的媒体查看器，或滚动到含媒体的消息再试。');
      }
      const total = groups.reduce((sum, group) => sum + group.files.length, 0);
      if (total > 40) throw new Error('一次最多导入 40 个媒体，请先只保留当前查看器里的媒体');
      const metaGroups = groups.map((group) => ({
        title: group.title,
        kind: 'telegram',
        pageUrl: location.href,
        files: group.files.map((file) => ({ name: file.name, type: file.type, size: 0 }))
      }));
      const port = connectUpload();
      try {
        const begin = await port.request({ cmd: 'begin', groups: metaGroups, stack: stack !== false }, 20000);
        if (!begin || !begin.ok) throw new Error((begin && begin.error) || 'HolyPlayer 没有开始上传任务');
        const uploadId = begin.uploadId;
        show('正在读取 ' + total + ' 个媒体…');
        const files = [];
        groups.forEach((group, gi) => {
          group.files.forEach((file, fi) => {
            files.push({ gi, fi, src: file.src, name: file.name });
          });
        });
        const state = await streamAndUpload(port, uploadId, files, total);
        if (state.errors.length) {
          await port.request({ cmd: 'abort', uploadId }, 10000);
          throw new Error('有媒体没有读取成功：' + state.errors.slice(0, 2).join('；'));
        }
        const finish = await port.request({ cmd: 'finish', uploadId }, 180000);
        if (!finish || !finish.ok) throw new Error((finish && finish.error) || '保存媒体失败');
        const job = finish.job || {};
        show('已导入 ' + (job.imported || total) + ' 个媒体到 HolyPlayer\n下载与扫描在后台继续，按 U 打开「从链接导入」可查看进度。');
        setTimeout(hide, 9000);
      } finally {
        port.close();
      }
    } catch (err) {
      show(err.message || '收集失败', true);
      throw err;
    } finally {
      setBusy(false, detectLabel());
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__hplayer !== 'main') return;
    if (data.type === 'ready') {
      mainReady = true;
      return;
    }
    const entry = pending.get(data.requestId);
    if (!entry) return;
    if (entry.handler) {
      entry.handler(data);
      return;
    }
    if (data.type === 'candidates') {
      pending.delete(data.requestId);
      entry.resolve(data.result);
    } else if (data.type === 'error') {
      pending.delete(data.requestId);
      entry.reject(new Error(data.error || '读取页面媒体失败'));
    }
  });

  btn.addEventListener('click', () => {
    if (isTelegramWeb) {
      collectTelegramMedia().catch(() => {});
      return;
    }
    sendGrab();
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.type !== 'hplayer-collect-current') return;
    if (activeUpload) {
      sendResponse({ ok: true, started: false, error: '正在读取媒体，请稍候' });
      return false;
    }
    collectTelegramMedia(message.stack !== false).catch(() => {});
    sendResponse({ ok: true, started: true });
    return false;
  });

  document.documentElement.appendChild(root);
})();
