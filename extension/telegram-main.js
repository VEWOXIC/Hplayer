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

  function isVideoDocHost(holder) {
    if (!holder || !holder.querySelector) return false;
    if (holder.querySelector('video, .media-poster, .video-time, .media-gif-wrapper, .media-video-container')) return true;
    const bubble = holder.closest('.bubble, .message, .Message');
    return Boolean(bubble && bubble.classList.contains('video'));
  }

  function isVideoPoster(img, videoParents) {
    const parent = img.parentElement;
    if (parent && videoParents.has(parent)) return true;
    if (img.classList.contains('media-poster')) return true;
    const docHost = img.closest('[data-doc-id]');
    if (docHost && isVideoDocHost(docHost)) return true;
    const holder = img.closest('.VideoPlayer, .video-player, .ckin__player');
    const video = holder ? holder.querySelector('video') : null;
    return Boolean(video && (video.currentSrc || video.src));
  }

  function appMessages() {
    const managers = window.rootScope && window.rootScope.managers;
    const api = managers && managers.appMessagesManager;
    if (!api || typeof api.getMessageByPeer !== 'function') {
      throw new Error('Telegram 消息接口尚未就绪，请刷新页面后重试');
    }
    return api;
  }

  function peerOf(node) {
    const holder = node && node.closest ? node.closest('[data-peer-id]') : null;
    return holder ? holder.getAttribute('data-peer-id') || '' : '';
  }

  function messageIdOf(node) {
    const holder = node && node.closest ? node.closest('[data-mid]') : null;
    return holder ? holder.getAttribute('data-mid') || '' : '';
  }

  function largestPhotoSize(photo) {
    const sizes = ((photo && photo.sizes) || []).filter((size) => size && (size.size || size.w));
    sizes.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));
    return sizes[sizes.length - 1] || null;
  }

  function documentName(doc, fallback) {
    const attrs = (doc && doc.attributes) || [];
    const named = attrs.find((attr) => attr && attr._ === 'documentAttributeFilename' && attr.file_name);
    return String((named && named.file_name) || (doc && (doc.file_name || doc.fileName)) || fallback || 'telegram-media');
  }

  function mediaExtFromName(name, mime, kind) {
    const match = String(name || '').match(/\.([A-Za-z0-9]{2,5})$/);
    if (match) return '.' + match[1].toLowerCase();
    if (kind === 'video') return '.mp4';
    if (/gif/i.test(mime || '')) return '.gif';
    if (/png/i.test(mime || '')) return '.png';
    if (/webp/i.test(mime || '')) return '.webp';
    return '.jpg';
  }

  async function mediaItemsForMessage(msg, node) {
    const media = msg && msg.media;
    if (!media) return [];
    const downloader = window.appDownloadManager;
    if (!downloader || typeof downloader.downloadMediaURL !== 'function') {
      throw new Error('Telegram 下载器尚未就绪，请刷新页面后重试');
    }
    if (media._ === 'messageMediaDocument' && media.document) {
      const doc = media.document;
      const attrs = doc.attributes || [];
      const videoAttr = attrs.find((attr) => attr && attr._ === 'documentAttributeVideo');
      const animated = attrs.find((attr) => attr && attr._ === 'documentAttributeAnimated');
      const mime = String(doc.mime_type || doc.mimeType || '');
      const isVideo = Boolean(videoAttr) || /^video\//i.test(mime) || Boolean(animated);
      const isImage = /^image\//i.test(mime) && !isVideo;
      if (!isVideo && !isImage) return [];
      const name = documentName(doc, 'video-' + (msg.id || '') + '.mp4');
      let url = '';
      try {
        url = await downloader.downloadMediaURL({ media: doc });
      } catch (err) {
        throw new Error('Telegram 没有返回媒体地址：' + (err.message || err));
      }
      if (!url) return [];
      const kind = isVideo ? 'video' : 'image';
      const ext = mediaExtFromName(name, mime, kind);
      return [{
        src: String(url),
        kind,
        ext,
        docId: String(doc.id || ''),
        name,
        mime: mime || mediaType(kind, ext),
        size: Number(doc.size) || 0,
        poster: ''
      }];
    }
    if (media._ === 'messageMediaPhoto' && media.photo) {
      const big = largestPhotoSize(media.photo);
      let url = '';
      try {
        url = await downloader.downloadMediaURL({ media: media.photo, thumb: big });
      } catch (err) {
        try {
          url = await downloader.downloadMediaURL({ media: media.photo });
        } catch (retryErr) {
          throw new Error('Telegram 没有返回图片地址：' + (retryErr.message || retryErr));
        }
      }
      if (!url) return [];
      const name = 'photo-' + (msg.id || Date.now()) + '.jpg';
      return [{
        src: String(url),
        kind: 'image',
        ext: '.jpg',
        docId: '',
        name,
        mime: 'image/jpeg',
        size: big && big.size ? Number(big.size) : 0,
        poster: ''
      }];
    }
    return [];
  }

  async function collectMessageFiles(mid, node, single) {
    const api = appMessages();
    const root = node || findMessageNode(mid);
    if (!root) throw new Error('没有找到这条消息，请滚动到它显示出来再试');
    const peerId = peerOf(root);
    const items = [];
    const album = Array.from(root.querySelectorAll('.album-item[data-mid]')).filter((item) => {
      const id = item.getAttribute('data-mid');
      return id && (!isVisible || isVisible(item));
    });
    if (album.length && !single) {
      for (const item of album) {
        if (items.length >= MAX_FILES) break;
        const itemMid = item.getAttribute('data-mid');
        const itemPeer = item.getAttribute('data-peer-id') || peerId;
        try {
          const msg = await api.getMessageByPeer(Number(itemPeer), Number(itemMid));
          items.push(...(await mediaItemsForMessage(msg, item)));
        } catch (err) { /* one broken album item must not drop the rest */ }
      }
    } else {
      const msg = await api.getMessageByPeer(Number(peerId), Number(mid || messageIdOf(root)));
      items.push(...(await mediaItemsForMessage(msg, root)));
    }
    return items.slice(0, MAX_FILES);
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
      // Web K always puts the document id on the video wrapper, but the
      // <video> element itself is created lazily. A video message can therefore
      // show only its .media-poster cover at first; treating that cover as an
      // image was the reason mp4 messages were imported as jpg files.
      if (!isVideoDocHost(holder)) continue;
      const video = holder.querySelector('video');
      const cover = holder.querySelector('.media-poster, img');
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
      if (docId && (docIds.has(docId) || isVideoDocHost(img.closest('[data-doc-id]')))) continue;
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

  const docCache = new Map();

  async function resolveDoc(docId) {
    const id = String(docId || '').trim();
    if (!id) throw new Error('缺少 Telegram 文档 id');
    if (docCache.has(id)) return docCache.get(id);
    const scope = window.rootScope;
    const docs = scope && scope.managers && scope.managers.appDocsManager;
    if (!docs) throw new Error('Telegram 文档管理器尚未就绪，请刷新页面后重试');
    let doc = null;
    try { doc = docs.getDocById(id); } catch (err) { doc = null; }
    if (!doc && typeof docs.getDoc === 'function') doc = docs.getDoc(id);
    if (!doc) throw new Error('Telegram 还没有缓存这个媒体，请先点开它再试');
    const downloader = window.appDownloadManager;
    if (!downloader || typeof downloader.downloadMediaURL !== 'function') {
      throw new Error('Telegram 下载器尚未就绪，请刷新页面后重试');
    }
    const url = await downloader.downloadMediaURL({ media: doc });
    if (!url) throw new Error('Telegram 没有返回媒体地址');
    const result = {
      url: String(url),
      name: String(doc.file_name || doc.fileName || ''),
      mime: String(doc.mime_type || doc.mimeType || ''),
      size: Number(doc.size) || 0
    };
    docCache.set(id, result);
    return result;
  }

  function findMessageNode(mid) {
    const wanted = String(mid || '');
    if (!wanted) return null;
    for (const node of document.querySelectorAll('[data-mid]')) {
      if (node.getAttribute('data-mid') !== wanted || !isVisible(node)) continue;
      const bubble = node.closest('.bubble[data-mid], .message[data-mid], .Message[data-mid]');
      return bubble || node;
    }
    return null;
  }

  async function collectMessage(mid, single) {
    const node = findMessageNode(mid);
    if (!node) throw new Error('没有找到这条消息，请滚动到它显示出来再试');
    const chat = chatTitle();
    const messageMid = node.getAttribute('data-mid') || String(mid || '');
    const items = await collectMessageFiles(messageMid, node, single);
    const groups = [];
    if (items.length) {
      groups.push({
        title: chat + ' · ' + messageMid + ' · 单条消息',
        mid: messageMid,
        files: items.map((item, index) => Object.assign(item, { name: nameFor(chat, messageMid, index, item.ext) }))
      });
    }
    dropDuplicatePosters(groups);
    return { chat, viewer: false, groups };
  }

  function collectViewerMedia() {
    const video = document.querySelector('video.ckin__video, .media-viewer-whole video, .media-viewer video, video');
    if (video) {
      const src = video.currentSrc || video.src || (video.querySelector('source') && video.querySelector('source').src) || '';
      if (src) {
        return [{ src, kind: 'video', ext: '.mp4', name: 'telegram-viewer.mp4', mime: 'video/mp4', size: 0, poster: '' }];
      }
    }
    const img = document.querySelector('.media-viewer-whole img, .media-viewer img, img.media-photo');
    if (img) {
      const src = img.currentSrc || img.src || '';
      if (src) {
        return [{ src, kind: 'image', ext: '.jpg', name: 'telegram-viewer.jpg', mime: 'image/jpeg', size: 0, poster: '' }];
      }
    }
    return [];
  }

  async function collectCandidates() {
    const chat = chatTitle();
    const seen = new Set();
    const groups = [];
    const take = (items, mid) => {
      const fresh = [];
      for (const item of items || []) {
        const key = item.docId ? 'doc:' + item.docId : item.src;
        if (!key || seen.has(key) || seen.size >= MAX_FILES) continue;
        seen.add(key);
        fresh.push(item);
      }
      if (!fresh.length) return;
      groups.push({
        title: chat + ' · ' + mid,
        mid,
        files: fresh.map((item, index) => Object.assign(item, { name: nameFor(chat, mid, index, item.ext) }))
      });
    };
    const viewer = findViewer();
    if (viewer) {
      const items = collectViewerMedia();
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
      if (groups.length >= MAX_MESSAGES || seen.size >= MAX_FILES) break;
      try {
        const items = await collectMessageFiles(message.mid, message.node);
        take(items, message.mid);
      } catch (err) { /* keep scanning the other visible messages */ }
    }
    if (groups.length) return { chat, viewer: false, groups };
    const bubbles = fallbackBubbles();
    for (let index = 0; index < bubbles.length; index += 1) {
      if (seen.size >= MAX_FILES || groups.length >= MAX_MESSAGES) break;
      const node = bubbles[index];
      const items = collectFrom(node, false, seen);
      if (!items.length) continue;
      const rawMid = node.getAttribute('data-mid') || (node.closest('[data-mid]') ? node.closest('[data-mid]').getAttribute('data-mid') : '');
      take(items, rawMid || ('msg' + (index + 1)));
    }
    if (!groups.length) {
      const areas = Array.from(document.querySelectorAll('.chat-container, #column-center, .bubbles, .chat, .Chat'));
      areas.push(document.body);
      for (const area of areas) {
        const items = collectFrom(area, true, seen);
        if (!items.length) continue;
        take(items, 'current');
        break;
      }
    }
    dropDuplicatePosters(groups);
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

  const RANGE_SIZE = 8 * 1024 * 1024;

  async function fetchMediaRange(url, start, end) {
    let lastErr = null;
    // Range is forbidden on blob:/data: URLs; browsers reject the whole fetch.
    // Those URLs already hand back the complete file, so read them in one go.
    const ranged = /^https?:/i.test(String(url || ''));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await fetch(url, {
          credentials: 'include',
          cache: 'no-store',
          headers: ranged ? { Range: 'bytes=' + start + '-' + end } : undefined
        });
        return res;
      } catch (err) {
        lastErr = err;
        // Telegram sometimes swaps blob URLs while the viewer is still animating.
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    throw lastErr || new Error('无法读取媒体');
  }

  async function streamFiles(requestId, files) {
    busy = true;
    try {
      for (const item of files) {
        if (cancelled.has(requestId)) throw new Error('已取消');
        const gi = item.gi;
        const fi = item.fi;
        // Telegram's /stream endpoint stops a plain response at 512 KB. Ask for
        // explicit byte ranges and keep going until the document's real size is
        // reached, otherwise every import silently becomes a broken 512 KB file.
        let total = Number(item.size) || 0;
        send('file-start', { requestId, gi, fi, name: item.name });
        let offset = 0;
        let type = '';
        try {
          for (;;) {
            if (cancelled.has(requestId)) throw new Error('已取消');
            const end = total > 0 ? Math.min(offset + RANGE_SIZE, total) - 1 : offset + RANGE_SIZE - 1;
            const res = await fetchMediaRange(item.src, offset, end);
            if (!res.ok) {
              throw new Error('读取媒体失败：HTTP ' + res.status);
            }
            const contentType = String(res.headers.get('content-type') || '');
            if (!type) type = contentType;
            if (/^text\/html/i.test(contentType)) {
              throw new Error('媒体地址返回了网页，可能登录已过期');
            }
            if (offset > 0 && res.status === 200) {
              throw new Error('Telegram 没有按字节范围返回媒体，请更新页面后重试');
            }
            const value = new Uint8Array(await res.arrayBuffer());
            if (!value.length) break;
            const range = String(res.headers.get('content-range') || '');
            const rangeTotal = range.match(/\/(\d+)$/);
            if (!total && rangeTotal) total = Number(rangeTotal[1]) || 0;
            for (let p = 0; p < value.length; p += CHUNK_SIZE) {
              if (cancelled.has(requestId)) throw new Error('已取消');
              const slice = value.subarray(p, Math.min(p + CHUNK_SIZE, value.length));
              send('chunk', { requestId, gi, fi, offset, data: toBase64(slice) });
              const key = requestId + ':' + gi + ':' + fi + ':' + offset;
              await waitAck(key, 60000);
              offset += slice.length;
            }
            if (total > 0 && offset >= total) break;
            if (!total) break;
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
      collectCandidates().then((result) => {
        send('candidates', { requestId: data.requestId, result });
      }).catch((err) => {
        send('error', { requestId: data.requestId, error: err.message || '读取页面媒体失败' });
      });
      return;
    }
    if (data.type === 'collect-mid') {
      collectMessage(data.mid, Boolean(data.single)).then((result) => {
        send('candidates', { requestId: data.requestId, result });
      }).catch((err) => {
        send('error', { requestId: data.requestId, error: err.message || '读取这条消息失败' });
      });
      return;
    }
    if (data.type === 'resolve-doc') {
      resolveDoc(data.docId).then((result) => {
        send('doc-resolved', { requestId: data.requestId, result });
      }).catch((err) => {
        send('error', { requestId: data.requestId, error: err.message || 'Telegram 下载失败' });
      });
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
