// HolyPlayer Telegram Web 采集脚本（MAIN world）
// 在 web.telegram.org 页面上下文中运行，负责读取当前媒体查看器 / 最近消息里的
// 图片与视频，并把 blob: 或带登录凭据的媒体流分块交给 content script。
(() => {
  if (window.__hplayerTelegramMain) return;
  window.__hplayerTelegramMain = true;

  const CHUNK_SIZE = 256 * 1024;
  const MAX_FILES = 40;
  const MAX_MESSAGES = 12;
  const NOISE = /avatar|emoji|sticker|profile|icon|logo|reaction|badge|qrcode/i;
  const waiters = new Map();
  const cancelled = new Set();
  let busy = false;

  function send(type, extra) {
    window.postMessage(Object.assign({ __hplayer: 'main', type }, extra || {}), '*');
  }

  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return false;
    const style = window.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  }

  function isNoise(img) {
    const meta = String(img.className || '') + ' ' + String(img.id || '') + ' ' + String(img.alt || '');
    if (NOISE.test(meta)) return true;
    return Boolean(img.closest('.avatar, .Avatar, .emoji, .Emoji, .sticker, .Sticker, .reactions, .Reactions, .peer-avatar, .PeerAvatar'));
  }

  function chatTitle() {
    const selectors = [
      '.chat-info .peer-title',
      '.topbar .peer-title',
      '.ChatInfo .peer-title',
      '.chat .peer-title',
      '.peer-title'
    ];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        const text = (node.textContent || '').trim();
        if (text && isVisible(node)) return text;
      }
    }
    const title = String(document.title || '').replace(/^Telegram\s*[:\-–—·]?\s*/i, '').trim();
    return title || 'Telegram';
  }

  function findViewer() {
    const selectors = ['#MediaViewer', '.media-viewer-whole', '.MediaViewer', '.media-viewer-container', '.media-viewer-content', '.media-viewer-movers', '.MediaViewerSlide--active', '.MediaViewerSlide', '.media-viewer', '[class*="MediaViewer"]', '[class*="media-viewer"]'];
    for (const selector of selectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (isVisible(node)) return node;
      }
    }
    return null;
  }

  function mediaExt(url, kind) {
    let ext = '';
    try {
      const parsed = new URL(url, location.href);
      const match = parsed.pathname.match(/\.([A-Za-z0-9]{2,5})$/);
      if (match) ext = '.' + match[1].toLowerCase();
    } catch (err) { ext = ''; }
    const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp'];
    const videoExts = ['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.mkv'];
    if (kind === 'video') return videoExts.includes(ext) ? ext : '.mp4';
    return imageExts.includes(ext) ? ext : '.jpg';
  }

  function mediaType(kind, ext) {
    if (kind === 'video') return ext === '.webm' ? 'video/webm' : 'video/mp4';
    if (ext === '.png') return 'image/png';
    if (ext === '.gif') return 'image/gif';
    if (ext === '.webp') return 'image/webp';
    return 'image/jpeg';
  }

  function slug(text) {
    const value = String(text || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
    return value || 'telegram';
  }

  function activeMid() {
    const selectors = ['.Message.active[data-mid]', '.message.active[data-mid]', '[data-mid].is-selected', '[data-mid].selected'];
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && node.getAttribute('data-mid')) return node.getAttribute('data-mid');
    }
    return '';
  }

  function midFor(el) {
    const node = el && el.closest ? el.closest('[data-mid]') : null;
    return node ? node.getAttribute('data-mid') || '' : '';
  }

  function videoDocId(el) {
    const holder = el && el.closest ? el.closest('[data-doc-id]') : null;
    return holder ? holder.getAttribute('data-doc-id') || '' : '';
  }

  function isVideoPoster(img, videoParents) {
    const parent = img.parentElement;
    if (parent && videoParents.has(parent)) return true;
    const docHost = img.closest('[data-doc-id]');
    if (docHost && docHost.querySelector('video, .video-thumb')) return true;
    const holder = img.closest('.VideoPlayer, .video-player, .ckin__player');
    const video = holder ? holder.querySelector('video') : null;
    return Boolean(video && (video.currentSrc || video.src));
  }

  function collectFrom(root, requireVisible, seen, kindHint) {
    const items = [];
    const videoParents = new Set();
    const docIds = new Set();
    const push = (src, kind, width, height, poster, docId) => {
      const key = docId ? 'doc:' + docId : src;
      if (!key || seen.has(key) || seen.size >= MAX_FILES) return;
      seen.add(key);
      const ext = docId ? (kind === 'video' ? '.mp4' : '.jpg') : mediaExt(src, kind);
      items.push({
        src: src || '',
        kind,
        ext,
        docId: docId || '',
        width: width || 0,
        height: height || 0,
        type: mediaType(kind, ext),
        poster: poster || ''
      });
    };
    // Web K renders a video message as a still cover (<img> inside
    // [data-doc-id]) until the video is played. The cover is not the media;
    // keep the document id and let Telegram's own download manager fetch the
    // real file instead of importing a thumbnail as an image.
    for (const holder of root.querySelectorAll('[data-doc-id]')) {
      if (kindHint === 'image') break;
      const docId = holder.getAttribute('data-doc-id');
      if (!docId || docIds.has(docId)) continue;
      if (requireVisible && !isVisible(holder)) continue;
      const video = holder.querySelector('video');
      const thumb = holder.querySelector('.video-thumb');
      if (!video && !thumb) continue;
      const cover = holder.querySelector('.video-thumb img, img');
      const poster = cover && !isNoise(cover) ? (cover.currentSrc || cover.src || cover.getAttribute('src') || '') : '';
      push('', 'video', video ? video.videoWidth : 0, video ? video.videoHeight : 0, poster, docId);
      docIds.add(docId);
      if (video && video.parentElement) videoParents.add(video.parentElement);
    }
    for (const video of root.querySelectorAll('video')) {
      if (requireVisible && !isVisible(video)) continue;
      if (kindHint === 'image') continue;
      const docId = videoDocId(video);
      if (docId && docIds.has(docId)) continue;
      const source = video.querySelector('source');
      const src = video.currentSrc || video.src || (source ? source.src : '');
      if (src && video.parentElement) videoParents.add(video.parentElement);
      let poster = '';
      try {
        // 空 poster 属性会被浏览器解析成当前页面 URL，必须先用 attribute 判断。
        const posterAttr = video.getAttribute('poster') || '';
        poster = posterAttr ? (video.poster || posterAttr) : '';
      } catch (err) { poster = ''; }
      if (!poster) {
        const holder = video.closest('.video-thumb, .VideoPlayer, .video-player, .ckin__player, .bubble, .message, .Message');
        // A bubble/album can contain several videos but only one shared cover.
        // Reusing that cover makes every file look identical; use the video's
        // own first frame instead when the holder is a multi-video album.
        const holderVideos = holder ? holder.querySelectorAll('video').length : 0;
        const cover = holder ? holder.querySelector('img') : null;
        if (holderVideos <= 1 && cover && !isNoise(cover)) poster = cover.currentSrc || cover.src || cover.getAttribute('src') || '';
      }
      push(src, 'video', video.videoWidth, video.videoHeight, poster, docId);
    }
    for (const img of root.querySelectorAll('img')) {
      if (kindHint === 'video') continue;
      if (requireVisible && !isVisible(img)) continue;
      if (isNoise(img)) continue;
      const docId = videoDocId(img);
      if (docId && (docIds.has(docId) || img.closest('[data-doc-id]').querySelector('video, .video-thumb'))) continue;
      if (isVideoPoster(img, videoParents)) continue;
      if (img.naturalWidth && img.naturalWidth < 120) continue;
      const src = img.currentSrc || img.src;
      push(src, 'image', img.naturalWidth, img.naturalHeight);
    }
    return items;
  }

  function recentMessages() {
    const nodes = Array.from(document.querySelectorAll('[data-mid]')).filter(isVisible);
    const out = [];
    const seen = new Set();
    for (const node of nodes) {
      const mid = node.getAttribute('data-mid');
      if (!mid || seen.has(mid)) continue;
      const parent = node.parentElement && node.parentElement.closest('[data-mid]');
      if (parent) continue;
      seen.add(mid);
      out.push({ mid, node });
    }
    return out.slice(-MAX_MESSAGES);
  }

  function fallbackBubbles() {
    const selectors = ['.bubble', '.message', '.Message', '.ChatMessage'];
    const nodes = [];
    for (const selector of selectors) {
      for (const node of document.querySelectorAll(selector)) {
        if (!isVisible(node)) continue;
        if (nodes.some((picked) => picked.contains(node))) continue;
        nodes.push(node);
      }
    }
    return nodes.slice(-MAX_MESSAGES);
  }

  function nameFor(chat, mid, index, ext) {
    return 'telegram-' + slug(chat) + '-' + (mid || 'viewer') + '-' + (index + 1) + ext;
  }

  function dropDuplicatePosters(groups) {
    const uses = new Map();
    for (const group of groups) {
      for (const file of group.files || []) {
        if (!file.poster) continue;
        uses.set(file.poster, (uses.get(file.poster) || 0) + 1);
      }
    }
    for (const group of groups) {
      for (const file of group.files || []) {
        if (file.poster && (uses.get(file.poster) || 0) > 1) file.poster = '';
      }
    }
  }

  function collectCandidates() {
    const result = collectCandidatesRaw();
    dropDuplicatePosters(result.groups || []);
    return result;
  }

  function collectCandidatesRaw() {
    const chat = chatTitle();
    const seen = new Set();
    const groups = [];
    const viewer = findViewer();
    if (viewer) {
      const items = collectFrom(viewer, true, seen);
      if (items.length) {
        const mid = activeMid() || midFor(viewer);
        groups.push({
          title: chat + (mid ? ' · ' + mid : '') + ' · 媒体查看器',
          mid,
          files: items.map((item, index) => Object.assign(item, { name: nameFor(chat, mid, index, item.ext) }))
        });
        return { chat, viewer: true, groups };
      }
    }
    const messages = recentMessages();
    for (const message of messages) {
      const items = collectFrom(message.node, false, seen);
      if (!items.length) continue;
      groups.push({
        title: chat + ' · ' + message.mid,
        mid: message.mid,
        files: items.map((item, index) => Object.assign(item, { name: nameFor(chat, message.mid, index, item.ext) }))
      });
      if (groups.length >= MAX_MESSAGES || seen.size >= MAX_FILES) break;
    }
    if (groups.length) return { chat, viewer: false, groups };
    const bubbles = fallbackBubbles();
    bubbles.forEach((node, index) => {
      if (seen.size >= MAX_FILES || groups.length >= MAX_MESSAGES) return;
      const items = collectFrom(node, false, seen);
      if (!items.length) return;
      const rawMid = node.getAttribute('data-mid') || (node.closest('[data-mid]') ? node.closest('[data-mid]').getAttribute('data-mid') : '');
      const mid = rawMid || ('msg' + (index + 1));
      groups.push({
        title: chat + ' · ' + mid,
        mid,
        files: items.map((item, itemIndex) => Object.assign(item, { name: nameFor(chat, mid, itemIndex, item.ext) }))
      });
    });
    if (!groups.length) {
      const areas = Array.from(document.querySelectorAll('.chat-container, #column-center, .bubbles, .chat, .Chat'));
      areas.push(document.body);
      for (const area of areas) {
        const items = collectFrom(area, true, seen);
        if (!items.length) continue;
        const mid = 'current';
        groups.push({
          title: chat + ' · 当前画面',
          mid,
          files: items.map((item, index) => Object.assign(item, { name: nameFor(chat, mid, index, item.ext) }))
        });
        break;
      }
    }
    return { chat, viewer: false, groups };
  }

  function toBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function waitAck(key, timeout) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(key);
        reject(new Error('HolyPlayer 响应超时'));
      }, timeout);
      waiters.set(key, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async function streamFiles(requestId, files) {
    busy = true;
    try {
      for (const item of files) {
        if (cancelled.has(requestId)) throw new Error('已取消');
        const gi = item.gi;
        const fi = item.fi;
        send('file-start', { requestId, gi, fi, name: item.name });
        let res;
        try {
          res = await fetch(item.src, { credentials: 'include', cache: 'force-cache' });
        } catch (err) {
          // Telegram sometimes swaps blob URLs while the viewer is still animating.
          await new Promise((resolve) => setTimeout(resolve, 300));
          try {
            res = await fetch(item.src, { credentials: 'include', cache: 'force-cache' });
          } catch (retryErr) {
            send('file-error', { requestId, gi, fi, error: '无法读取媒体：' + (retryErr.message || retryErr) });
            continue;
          }
        }
        if (!res.ok) {
          send('file-error', { requestId, gi, fi, error: '读取媒体失败：HTTP ' + res.status });
          continue;
        }
        const type = String(res.headers.get('content-type') || '');
        if (/^text\/html/i.test(type)) {
          send('file-error', { requestId, gi, fi, error: '媒体地址返回了网页，可能登录已过期' });
          continue;
        }
        let offset = 0;
        try {
          const reader = res.body.getReader();
          for (;;) {
            const step = await reader.read();
            if (step.done) break;
            const value = step.value;
            for (let p = 0; p < value.length; p += CHUNK_SIZE) {
              if (cancelled.has(requestId)) throw new Error('已取消');
              const slice = value.subarray(p, Math.min(p + CHUNK_SIZE, value.length));
              send('chunk', { requestId, gi, fi, offset, data: toBase64(slice) });
              const key = requestId + ':' + gi + ':' + fi + ':' + offset;
              await waitAck(key, 60000);
              offset += slice.length;
            }
          }
        } catch (err) {
          send('file-error', { requestId, gi, fi, error: '读取中断：' + (err.message || err) });
          continue;
        }
        send('file-done', { requestId, gi, fi, size: offset, type });
      }
      send('stream-done', { requestId });
    } catch (err) {
      send('error', { requestId, error: err.message || String(err) });
    } finally {
      busy = false;
      cancelled.delete(requestId);
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.__hplayer !== 'content') return;
    if (data.type === 'hello') {
      send('ready', {});
      return;
    }
    if (data.type === 'collect') {
      try {
        send('candidates', { requestId: data.requestId, result: collectCandidates() });
      } catch (err) {
        send('error', { requestId: data.requestId, error: err.message || '读取页面媒体失败' });
      }
      return;
    }
    if (data.type === 'stream') {
      if (busy) {
        send('error', { requestId: data.requestId, error: '正在读取上一批媒体，请稍候' });
        return;
      }
      streamFiles(data.requestId, Array.isArray(data.files) ? data.files : []);
      return;
    }
    if (data.type === 'ack') {
      const key = data.requestId + ':' + data.gi + ':' + data.fi + ':' + data.offset;
      const waiter = waiters.get(key);
      if (waiter) {
        waiters.delete(key);
        waiter.resolve();
      }
      return;
    }
    if (data.type === 'cancel') {
      cancelled.add(data.requestId);
      for (const [key, waiter] of waiters) {
        if (key.startsWith(data.requestId + ':')) {
          waiters.delete(key);
          waiter.reject(new Error('已取消'));
        }
      }
    }
  });

  send('ready', {});
})();
