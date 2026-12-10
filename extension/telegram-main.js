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
  let discBusy = false;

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

  // The message list is virtualized: opening the viewer can unmount the
  // message node that was just clicked, so findMessageNode() fails even though
  // we still have its mid. Ask Telegram for the message directly instead.
  function currentPeerId() {
    const chat = window.appImManager && window.appImManager.chat;
    const id = chat && chat.peerId;
    return id === undefined || id === null ? '' : String(id);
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
      if (doc && doc.id) docObjectCache.set(String(doc.id), doc);
      const attrs = doc.attributes || [];
      const videoAttr = attrs.find((attr) => attr && attr._ === 'documentAttributeVideo');
      const animated = attrs.find((attr) => attr && attr._ === 'documentAttributeAnimated');
      const mime = String(doc.mime_type || doc.mimeType || '');
      const isVideo = Boolean(videoAttr) || /^video\//i.test(mime) || Boolean(animated);
      const isImage = /^image\//i.test(mime) && !isVideo;
      if (!isVideo && !isImage) return [];
      const name = documentName(doc, 'video-' + (msg.id || '') + '.mp4');
      const kind = isVideo ? 'video' : 'image';
      const ext = mediaExtFromName(name, mime, kind);
      // Do NOT call downloadMediaURL here: for documents it returns Telegram's
      // progressive /stream URL, which returns the same 512 KB prefix for every
      // Range request. Leave src empty and let resolveDoc() fetch a real Blob
      // through downloadMedia() right before upload.
      return [{
        src: '',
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
      // Only expand a whole album for an explicit "this message" action.
      // The viewer H button passes single=true and must yield exactly the
      // message that was clicked, otherwise it imports the entire album.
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

  const docBlobCache = new Map();
  // appDocsManager.getDocById() is not available in current Web K builds
  // (it throws through the manager proxy). Keep the actual document object we
  // already received from getMessageByPeer, keyed by its id, and reuse it.
  const docObjectCache = new Map();

  async function docObjectForId(docId) {
    const id = String(docId || '').trim();
    if (!id) throw new Error('缺少 Telegram 文档 id');
    let doc = docObjectCache.get(id) || null;
    if (doc) return doc;
    const scope = window.rootScope;
    const docs = scope && scope.managers && scope.managers.appDocsManager;
    if (!docs) throw new Error('Telegram 文档管理器尚未就绪，请刷新页面后重试');
    if (typeof docs.getDocById === 'function') {
      try { doc = await Promise.resolve(docs.getDocById(id)); } catch (err) { doc = null; }
    }
    if (!doc && typeof docs.getDoc === 'function') {
      try { doc = await Promise.resolve(docs.getDoc(id)); } catch (err) { doc = null; }
    }
    if (!doc) throw new Error('Telegram 还没有缓存这个媒体，请先点开它再试');
    docObjectCache.set(id, doc);
    return doc;
  }

  async function resolveDoc(docId) {
    const id = String(docId || '').trim();
    if (!id) throw new Error('缺少 Telegram 文档 id');
    let cached = docBlobCache.get(id);
    if (!cached) {
      const doc = await docObjectForId(id);
      const downloader = window.appDownloadManager;
      if (!downloader || typeof downloader.downloadMedia !== 'function') {
        throw new Error('Telegram 下载器尚未就绪，请刷新页面后重试');
      }
      // downloadMedia() defaults to a Blob; downloadMediaURL() returns a
      // progressive /stream URL whose Range responses are broken. Only the
      // Blob path gives us the complete, playable file in one read.
      const blob = await downloader.downloadMedia({ media: doc });
      const real = blob && blob.blob instanceof Blob ? blob.blob : blob;
      if (!(real instanceof Blob)) throw new Error('Telegram 没有返回完整的媒体文件');
      cached = {
        blob: real,
        name: String(doc.file_name || doc.fileName || ''),
        mime: String(doc.mime_type || doc.mimeType || ''),
        size: Number(doc.size) || real.size || 0
      };
      docBlobCache.set(id, cached);
    }
    return {
      url: URL.createObjectURL(cached.blob),
      name: cached.name,
      mime: cached.mime,
      size: cached.size,
      objectUrl: true
    };
  }

  function releaseDoc(docId) {
    docBlobCache.delete(String(docId || ''));
  }

  function safeDownloadName(name) {
    return String(name || '')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
  }

  // A 方案：把文件交给 Telegram 自己的 downloadToDisc()。它会优先用
  // service worker/iframe 流式写盘，不经过本页的 Range 读取，也不会把
  // 大文件塞进内存。内容脚本已经开启 chrome.downloads 监听，下载完成后
  // 由后台按本地文件入库。
  async function downloadDiscFiles(files, requestId) {
    const downloader = window.appDownloadManager;
    if (!downloader || typeof downloader.downloadToDisc !== 'function') {
      throw new Error('当前 Telegram 页面不支持原生下载，请刷新页面后重试');
    }
    const results = [];
    for (const file of files) {
      const name = safeDownloadName(file.name || '');
      try {
        const doc = await docObjectForId(file.docId);
        const payload = { media: doc };
        if (name) payload.fileName = name;
        await downloader.downloadToDisc(payload);
        results.push({ ok: true, docId: String(file.docId || ''), name });
      } catch (err) {
        results.push({ ok: false, docId: String(file.docId || ''), name, error: err.message || String(err) });
      }
      send('disc-progress', { requestId, done: results.length, total: files.length, name });
    }
    send('disc-done', { requestId, results });
  }

  function findMessageNode(mid) {
    const wanted = String(mid || '');
    if (!wanted) return null;
    for (const node of document.querySelectorAll('[data-mid]')) {
      if (node.getAttribute('data-mid') !== wanted || !isVisible(node)) continue;
      // Album members carry their own data-mid and are nested inside the album
      // bubble, whose data-mid is the first member. Climbing to the bubble here
      // made H resolve the first album item instead of the clicked one.
      if (node.classList && node.classList.contains('album-item')) return node;
      const bubble = node.closest('.bubble[data-mid], .message[data-mid], .Message[data-mid]');
      return bubble || node;
    }
    return null;
  }

  async function collectMessageById(mid) {
    const api = appMessages();
    const peerId = currentPeerId();
    if (!peerId) throw new Error('无法确定当前频道，请刷新页面后重试');
    const chat = chatTitle();
    const messageMid = String(mid || '');
    // Right after the viewer opens, Telegram may resolve a grouped album to its
    // first message instead of the clicked member. Retry until the store returns
    // the exact mid we asked for, otherwise H imports the album cover item.
    let msg = null;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      msg = await api.getMessageByPeer(Number(peerId), Number(messageMid));
      if (!msg || String(msg.mid) === messageMid) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (!msg) throw new Error('没有找到这条消息，请滚动到它显示出来再试');
    const items = await mediaItemsForMessage(msg, null);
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

  async function collectMessage(mid, single) {
    const node = findMessageNode(mid);
    // The virtualized message list can unmount the clicked message as soon as
    // the viewer opens. Fall back to Telegram's own message store by peer/mid.
    if (!node) return collectMessageById(mid);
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

  function viewerVideo(viewer) {
    const selectors = 'video.ckin__video, .media-viewer-whole video, .media-viewer video, video';
    const scoped = viewer && viewer.querySelector ? viewer.querySelector(selectors) : null;
    return scoped || document.querySelector(selectors);
  }

  function viewerDocId(viewer) {
    if (!viewer || !viewer.querySelector) return '';
    const node = viewer.querySelector('[data-doc-id]');
    return node ? node.getAttribute('data-doc-id') || '' : '';
  }

  function viewerImage(viewer) {
    if (!viewer || !viewer.querySelector) return null;
    return viewer.querySelector('.media-viewer-whole img, .media-viewer img, img.media-photo');
  }

  async function viewerVideoFromDocId(docId) {
    const id = String(docId || '').trim();
    if (!id) return null;
    try {
      const doc = await docObjectForId(id);
      const items = await mediaItemsForMessage({
        media: { _: 'messageMediaDocument', document: doc }
      }, null);
      return items.find((item) => item.kind === 'video') || null;
    } catch (err) {
      return null;
    }
  }

  async function waitForViewerVideo(viewer, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const video = viewerVideo(viewer);
      const src = video && (video.currentSrc || video.src ||
        (video.querySelector('source') && video.querySelector('source').src));
      if (src) return video;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  }

  async function collectViewerMedia(viewer) {
    // The document id is present on the video host before the <video> element
    // finishes mounting. Resolve it first so a fast H click can never fall
    // through to the poster <img> and import a 148x320 JPEG instead of the mp4.
    const directDocId = viewerDocId(viewer);
    if (directDocId) {
      const docVideo = await viewerVideoFromDocId(directDocId);
      if (docVideo) return [docVideo];
    }

    let video = viewerVideo(viewer);
    if (!video) {
      const poster = viewerImage(viewer);
      const isPoster = Boolean(poster && (
        poster.classList.contains('media-poster') ||
        poster.closest('.media-poster, .ckin__player, .VideoPlayer, .video-player')
      ));
      if (isPoster) video = await waitForViewerVideo(viewer, 3000);
      if (!video && isPoster) return [];
    }

    if (video) {
      const holder = (video.closest && video.closest('[data-doc-id]')) ||
        (viewer && viewer.querySelector('[data-doc-id]'));
      const docId = holder ? holder.getAttribute('data-doc-id') : '';
      const src = video.currentSrc || video.src || (video.querySelector('source') && video.querySelector('source').src) || '';
      if (docId) {
        // Prefer the document id: resolveDoc() will fetch a complete Blob via
        // Telegram's downloadMedia(). currentSrc is a progressive /stream URL
        // whose Range responses repeat the first 512 KB and corrupt the file.
        return [{ src: '', kind: 'video', ext: '.mp4', docId, name: 'telegram-viewer.mp4', mime: 'video/mp4', size: 0, poster: '' }];
      }
      if (src) {
        return [{ src, kind: 'video', ext: '.mp4', name: 'telegram-viewer.mp4', mime: 'video/mp4', size: 0, poster: '' }];
      }
    }

    const lateDocId = viewerDocId(viewer);
    if (lateDocId) {
      const docVideo = await viewerVideoFromDocId(lateDocId);
      if (docVideo) return [docVideo];
    }

    const img = viewerImage(viewer);
    if (img) {
      // Never import a video poster as a standalone image. If this still looks
      // like a video, fail loudly instead of silently saving a tiny cover.
      if (isVideoPoster(img, new Set())) return [];
      const src = img.currentSrc || img.src || '';
      if (src) {
        return [{ src, kind: 'image', ext: '.jpg', name: 'telegram-viewer.jpg', mime: 'image/jpeg', size: 0, poster: '' }];
      }
    }
    return [];
  }

  async function collectCandidates(viewerOnly = false) {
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
      const items = await collectViewerMedia(viewer);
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
    if (viewerOnly) return { chat, viewer: false, groups: [] };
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
        let objectUrl = '';
        try {
          if (!item.src && item.docId) {
            const resolved = await resolveDoc(item.docId);
            item.src = resolved.url;
            objectUrl = resolved.url;
            total = Number(resolved.size) || total;
            if (resolved.name) item.name = resolved.name;
          }
          if (!item.src) throw new Error('没有可下载的媒体地址');
          let firstSignature = '';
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
            const range = String(res.headers.get('content-range') || '');
            const rangeMatch = range.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
            if (offset > 0) {
              if (res.status !== 206) {
                throw new Error('Telegram 没有按字节范围返回媒体（HTTP ' + res.status + '），已停止以免生成损坏文件');
              }
              if (!rangeMatch) {
                throw new Error('Telegram 没有返回有效的 Content-Range，已停止以免生成损坏文件');
              }
              if (Number(rangeMatch[1]) !== offset) {
                throw new Error('Telegram 返回的字节范围起点不对（请求 ' + offset + '，实际 ' + rangeMatch[1] + '），已停止以免生成损坏文件');
              }
            }
            const value = new Uint8Array(await res.arrayBuffer());
            if (!value.length) break;
            // Detect the exact failure that produced playable-looking files with
            // no moov box: every Range response is the same 512 KB prefix.
            let hash = 2166136261;
            const sample = Math.min(value.length, 4096);
            for (let h = 0; h < sample; h += 1) {
              hash ^= value[h];
              hash = Math.imul(hash, 16777619);
            }
            const signature = value.length + ':' + (hash >>> 0);
            if (offset === 0) firstSignature = signature;
            else if (signature === firstSignature) {
              throw new Error('Telegram 返回了重复的媒体片段，已停止以免生成损坏文件');
            }
            if (!total && rangeMatch) total = Number(rangeMatch[3]) || 0;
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
          send('file-error', { requestId, gi, fi, name: item.name, error: '读取中断：' + (err.message || err) });
          continue;
        } finally {
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          if (item.docId) releaseDoc(item.docId);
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
      collectCandidates(Boolean(data.viewerOnly)).then((result) => {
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
    if (data.type === 'download-disc') {
      if (busy || discBusy) {
        send('error', { requestId: data.requestId, error: '正在下载上一批媒体，请稍候' });
        return;
      }
      discBusy = true;
      downloadDiscFiles(Array.isArray(data.files) ? data.files : [], data.requestId)
        .catch((err) => send('error', { requestId: data.requestId, error: err.message || 'Telegram 原生下载失败' }))
        .finally(() => { discBusy = false; });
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