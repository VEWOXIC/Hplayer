// HolyPlayer 浏览器插件页面脚本：Gofile / X / Twiclip / Telegram
(() => {
  if (document.getElementById('hplayer-grab-root')) return;

  const host = location.hostname;
  const isGofile = host === 'gofile.io' || host.endsWith('.gofile.io');
  const isTwitter = host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com');
  const isTwiclip = host === 'twiclip.app' || host.endsWith('.twiclip.app');
  const isTme = host === 't.me' || host === 'telegram.me' || host === 'telegram.dog';
  const isTelegramWeb = host === 'web.telegram.org';
  // Direct media links (for example video.twimg.com/...mp4) are a single file,
  // not a feed page. They need the same floating import button as X/Twitter.
  const isDirectMedia = (host === 'video.twimg.com' || host === 'pbs.twimg.com')
    && /\.(?:jpe?g|png|gif|webp|avif|bmp|mp4|m4v|webm|mov|ogv|mkv|avi|wmv|flv|ts|m2ts)$/i.test(location.pathname);

  const tmePath = location.pathname;
  const tmeSupported = isTme && (
    /^\/s\/[A-Za-z0-9_]{2,}\/?$/.test(tmePath) ||
    /^\/[A-Za-z0-9_]{2,}\/\d+\/?$/.test(tmePath) ||
    (/^\/[A-Za-z0-9_]{2,}\/?$/.test(tmePath) && !/^\/(?:s|iv|c|joinchat|addstickers|share|proxy)\/?$/.test(tmePath))
  );

  if (!isGofile && !isTwitter && !isTwiclip && !isTelegramWeb && !tmeSupported && !isDirectMedia) return;

  const TELEGRAM_MAIN_FILE = 'telegram-main.js';
  const pending = new Map();
  let mainReady = false;
  let mainInjected = false;
  let activeUpload = null;
  const TG_NOISE = /avatar|emoji|sticker|profile|icon|logo|reaction|badge|qrcode/i;

  const root = document.createElement('div');
  root.id = 'hplayer-grab-root';
  // 零尺寸容器：避免在 Telegram 页面上多出一个全屏合成层，减少滚动/动画卡顿。
  // 原生媒体页的 0x0 宿主会把 fixed 子元素裁掉，这里换成全屏透明层。
  root.style.cssText = isDirectMedia
    ? 'position:fixed;top:70px;right:18px;z-index:2147483647;pointer-events:auto;'
    : 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
  const shadow = root.attachShadow({ mode: 'open' });
  shadow.innerHTML = [
    '<style>',
    ':host { all: initial; }',
    '.wrap { position: fixed; right: 18px; bottom: 18px; z-index: 2147483647; pointer-events: auto; font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }',
    '.panel { display: none; max-width: 300px; margin-bottom: 10px; padding: 12px 14px; border-radius: 12px; background: #11141c; color: #e8ebf5; font-size: 12px; line-height: 1.6; box-shadow: 0 12px 30px rgba(0,0,0,.45); border: 1px solid rgba(255,255,255,.12); white-space: pre-line; word-break: break-word; }',
    '.panel.show { display: block; }',
    '.panel.error { border-color: rgba(255,107,107,.65); color: #ffb4b4; }',
    '.btn { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border: 0; border-radius: 999px; color: #fff; font-size: 13px; font-weight: 600; cursor: pointer; background: linear-gradient(135deg, #6f86ff, #8f6bff); box-shadow: 0 8px 24px rgba(111,134,255,.4); }',
    '.btn:disabled { opacity: .6; cursor: default; }',
    '.dot { width: 7px; height: 7px; border-radius: 50%; background: #7dffa1; }',
    '.tg-menu { position: fixed; pointer-events: auto; z-index: 2147483647; min-width: 196px; padding: 6px; border-radius: 11px; background: #11141c; color: #e8ebf5; border: 1px solid rgba(255,255,255,.14); box-shadow: 0 16px 46px rgba(0,0,0,.55); font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; }',
    '.tg-menu[hidden] { display: none; }',
    '.tg-menu button { display: block; width: 100%; padding: 9px 11px; border: 0; border-radius: 7px; background: transparent; color: #e8ebf5; font-size: 12.5px; text-align: left; cursor: pointer; }',
    '.tg-menu button:hover { background: rgba(127,147,255,.16); }',
    '.picker { position: fixed; inset: 0; z-index: 2147483647; pointer-events: auto; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(3,6,12,.84); }',
    '.picker[hidden] { display: none; }',
    '.picker-card { width: min(940px, 100%); max-height: min(860px, calc(100vh - 32px)); display: flex; flex-direction: column; overflow: hidden; border-radius: 16px; background: #0e121b; color: #e8ebf5; border: 1px solid rgba(255,255,255,.14); box-shadow: 0 24px 80px rgba(0,0,0,.6); }',
    '.picker-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; padding: 18px 20px 12px; }',
    '.picker-head strong { display: block; font-size: 16px; letter-spacing: .01em; }',
    '.picker-sub { margin: 5px 0 0; color: #98a3bb; font-size: 12px; line-height: 1.55; }',
    '.picker-x { width: 30px; height: 30px; border: 0; border-radius: 50%; background: rgba(255,255,255,.08); color: #cfd6e8; font-size: 20px; line-height: 1; cursor: pointer; }',
    '.picker-x:hover { background: rgba(255,255,255,.16); }',
    '.picker-source { margin: 0 20px 8px; padding: 8px 10px; border-radius: 8px; background: rgba(255,255,255,.04); color: #aab5cc; font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.picker-source:empty { display: none; }',
    '.picker-tools { display: flex; align-items: center; gap: 12px; padding: 0 20px 10px; color: #b8c2d8; font-size: 12px; }',
    '.picker-check { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }',
    '.picker-check input, .picker-row input, .picker-group input { accent-color: #7f93ff; }',
    '.picker-link { border: 0; padding: 0; background: transparent; color: #9fb1ff; font-size: 12px; cursor: pointer; }',
    '.picker-count { margin-left: auto; color: #8c99b3; }',
    '.picker-list { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 0 14px 10px; scrollbar-width: thin; }',
    '.picker-group { margin: 6px 0 12px; border: 1px solid rgba(255,255,255,.08); border-radius: 12px; overflow: hidden; background: rgba(255,255,255,.025); }',
    '.picker-group-head { display: flex; align-items: center; gap: 9px; padding: 10px 12px; background: rgba(255,255,255,.045); cursor: pointer; }',
    '.picker-group-title { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 600; color: #dce3f4; }',
    '.picker-group-meta { flex: none; color: #8794ad; font-size: 11px; }',
    '.picker-rows { display: flex; flex-direction: column; }',
    '.picker-row { display: grid; grid-template-columns: 22px 112px minmax(0,1fr) auto; align-items: center; gap: 12px; padding: 10px 12px; border-top: 1px solid rgba(255,255,255,.055); cursor: pointer; }',
    '.picker-row:hover { background: rgba(127,147,255,.08); }',
    '.picker-row.is-off { opacity: .48; }',
    '.picker-thumb { position: relative; width: 112px; height: 112px; border-radius: 10px; overflow: hidden; background: #1a2030; display: flex; align-items: center; justify-content: center; color: #91a0bd; font-size: 10px; font-weight: 600; }',
    '.picker-thumb img, .picker-thumb video { width: 100%; height: 100%; object-fit: cover; display: block; }',
    '.picker-play { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: none; }',
    '.picker-play span { width: 34px; height: 34px; padding-left: 3px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: rgba(8,12,20,.68); color: #fff; font-size: 15px; box-shadow: 0 2px 10px rgba(0,0,0,.4); }',
    '.picker-name { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; color: #e1e7f5; }',
    '.picker-meta { display: block; margin-top: 3px; color: #8592aa; font-size: 11.5px; }',
    '.picker-badge { color: #9fb1ff; font-size: 11px; white-space: nowrap; }',
    '.picker-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 20px 16px; border-top: 1px solid rgba(255,255,255,.08); }',
    '.picker-hint { color: #8794ad; font-size: 11px; line-height: 1.45; }',
    '.picker-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; flex: none; }',
    '.picker-btn { border: 1px solid rgba(255,255,255,.14); border-radius: 9px; padding: 8px 13px; background: rgba(255,255,255,.06); color: #dfe5f2; font-size: 12px; font-weight: 600; cursor: pointer; }',
    '.picker-btn:hover { background: rgba(255,255,255,.12); }',
    '.picker-btn.primary { border-color: transparent; background: linear-gradient(135deg, #6f86ff, #8f6bff); color: #fff; }',
    '.picker-btn:disabled { opacity: .45; cursor: default; }',
    '@media (max-width: 520px) { .picker { padding: 8px; } .picker-card { max-height: calc(100vh - 16px); } .picker-head { padding: 14px 14px 10px; } .picker-source, .picker-tools { margin-left: 14px; margin-right: 14px; padding-left: 0; padding-right: 0; } .picker-list { padding-left: 10px; padding-right: 10px; } .picker-foot { padding: 10px 14px 12px; } .picker-hint { display: none; } .picker-row { grid-template-columns: 22px 80px minmax(0,1fr); } .picker-thumb { width: 80px; height: 80px; } .picker-badge { display: none; } }',
    '</style>',
    '<div class="tg-menu" hidden><button type="button" data-act="download">下载这条消息的媒体</button><button type="button" data-act="copy">复制媒体链接</button></div>',
    '<div class="wrap">',
    '  <div class="picker" hidden>',
    '    <div class="picker-card" role="dialog" aria-modal="true" aria-label="选择 Telegram 媒体">',
    '      <div class="picker-head"><div><strong>选择要导入的媒体</strong><p class="picker-sub">只下载勾选的条目，不会把整个频道批量导入。</p></div><button class="picker-x" type="button" aria-label="关闭">×</button></div>',
    '      <div class="picker-source"></div>',
    '      <div class="picker-tools"><label class="picker-check"><input class="picker-all" type="checkbox"><span>全选</span></label><button class="picker-none picker-link" type="button">全不选</button><span class="picker-count"></span></div>',
    '      <div class="picker-list"></div>',
    '      <div class="picker-foot"><span class="picker-hint">最多 40 项。读取失败时，可以改用 Telegram 自带的下载。</span><div class="picker-actions"><button class="picker-download picker-btn" type="button" title="关闭选择器并在 Telegram 里点击下载，完成后自动入库">用 Telegram 下载</button><button class="picker-cancel picker-btn" type="button">取消</button><button class="picker-go picker-btn primary" type="button" disabled>导入选中</button></div></div>',
    '    </div>',
    '  </div>',
    '  <div class="panel"></div>',
    '  <button class="btn" type="button"><span class="dot"></span><span class="label">发送到 HolyPlayer</span></button>',
    '</div>'
  ].join('');

  let panel = shadow.querySelector('.panel');
  const wrap = shadow.querySelector('.wrap');
  // Chrome's native media document reports a taller CSS viewport than the
  // visible window, so a bottom-anchored button lands off-screen. Anchor the
  // direct-media button to the top-right instead.
  if (isDirectMedia) {
    // The shadow host is still clipped on native media documents. Hide its
    // button entirely so only the light-DOM popover button is visible.
    wrap.style.display = 'none';
  }
  let btn = shadow.querySelector('.btn');
  let label = shadow.querySelector('.label');
  let panelIsPopover = false;
  const picker = shadow.querySelector('.picker');
  const pickerSource = shadow.querySelector('.picker-source');
  const pickerList = shadow.querySelector('.picker-list');
  const pickerAll = shadow.querySelector('.picker-all');
  const pickerNone = shadow.querySelector('.picker-none');
  const pickerCount = shadow.querySelector('.picker-count');
  const pickerGo = shadow.querySelector('.picker-go');
  const pickerCancel = shadow.querySelector('.picker-cancel');
  const pickerDownload = shadow.querySelector('.picker-download');
  const pickerCloseBtn = shadow.querySelector('.picker-x');
  const pickerHint = shadow.querySelector('.picker-hint');
  const tgMenu = shadow.querySelector('.tg-menu');
  const pickerState = { groups: [], selected: new Set(), resolve: null };

  function show(text, isError = false) {
    panel.textContent = String(text || '');
    panel.classList.add('show');
    panel.classList.toggle('error', Boolean(isError));
    if (panelIsPopover) {
      try { panel.showPopover(); } catch (err) { /* already open */ }
    } else {
      panel.style.display = 'block';
    }
  }

  function hide() {
    panel.classList.remove('show');
    if (panelIsPopover) {
      try { panel.hidePopover(); } catch (err) { /* already closed */ }
    } else {
      panel.style.display = 'none';
    }
  }

  function pickerKey(gi, fi) {
    return gi + ':' + fi;
  }

  function pickerCleanGroups(groups) {
    const out = [];
    for (const group of Array.isArray(groups) ? groups : []) {
      const files = [];
      for (const file of Array.isArray(group && group.files) ? group.files : []) {
        const src = String((file && (file.src || file.url)) || '').trim();
        // Telegram Web K video messages arrive as document ids without a URL;
        // background.js asks Telegram's own downloader for the blob later.
        if (!src && !(file && file.docId)) continue;
        files.push(Object.assign({}, file, { pickerSrc: src }));
      }
      if (!files.length) continue;
      out.push(Object.assign({}, group, { files }));
    }
    return out;
  }

  function pickerSelectedGroups() {
    const groups = [];
    pickerState.groups.forEach((group, gi) => {
      const files = group.files
        .filter((file, fi) => pickerState.selected.has(pickerKey(gi, fi)))
        .map((file) => {
          const copy = Object.assign({}, file);
          delete copy.pickerSrc;
          return copy;
        });
      if (files.length) groups.push(Object.assign({}, group, { files }));
    });
    return groups;
  }

  function pickerSync() {
    const total = pickerState.groups.reduce((sum, group) => sum + group.files.length, 0);
    const count = pickerState.selected.size;
    pickerCount.textContent = '已选 ' + count + ' / ' + total;
    pickerGo.disabled = count === 0 || count > 40;
    pickerGo.textContent = count ? '导入选中 ' + count + ' 项' : '导入选中';
    pickerAll.checked = total > 0 && count === total;
    pickerAll.indeterminate = count > 0 && count < total;
    pickerHint.textContent = count > 40 ? '一次最多 40 项，请减少选择。' : '最多 40 项。确认后写入 HolyPlayer 目标媒体源。';
    pickerList.querySelectorAll('.picker-row').forEach((row) => {
      const key = row.getAttribute('data-key');
      const checked = pickerState.selected.has(key);
      const input = row.querySelector('input');
      if (input) input.checked = checked;
      row.classList.toggle('is-off', !checked);
    });
    pickerList.querySelectorAll('.picker-group').forEach((card, gi) => {
      const group = pickerState.groups[gi];
      if (!group) return;
      const input = card.querySelector('.picker-group-head input');
      if (!input) return;
      const selectedCount = group.files.filter((file, fi) => pickerState.selected.has(pickerKey(gi, fi))).length;
      input.checked = selectedCount > 0 && selectedCount === group.files.length;
      input.indeterminate = selectedCount > 0 && selectedCount < group.files.length;
    });
  }

  let pickerVideoObserver = null;

  function loadPickerVideo(video) {
    if (!video.dataset.src) return;
    const src = video.dataset.src;
    delete video.dataset.src;
    // preload=none 时只设 src 不会触发元数据加载，缩略图会一直空白。
    // 进入可视区后再用 metadata 模式真正拉流，并 seek 到第一帧。
    video.preload = 'metadata';
    video.src = src;
    try { video.load(); } catch (err) { /* ignore */ }
  }

  function observePickerVideo(video) {
    if (!('IntersectionObserver' in window)) {
      loadPickerVideo(video);
      return;
    }
    if (!pickerVideoObserver) {
      pickerVideoObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          loadPickerVideo(entry.target);
          pickerVideoObserver.unobserve(entry.target);
        }
      }, { root: pickerList, rootMargin: '240px' });
    }
    pickerVideoObserver.observe(video);
  }

  function addPlayBadge(thumb) {
    if (thumb.querySelector('.picker-play')) return;
    const play = document.createElement('span');
    play.className = 'picker-play';
    const dot = document.createElement('span');
    dot.textContent = '▶';
    play.appendChild(dot);
    thumb.appendChild(play);
  }

  function pickerVideoThumb(thumb, src) {
    if (!src) { thumb.textContent = '视频'; return; }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'none';
    video.dataset.src = src;
    video.addEventListener('loadedmetadata', () => {
      try { video.currentTime = Math.min(0.2, (video.duration || 1) * 0.1); } catch (err) { /* ignore */ }
    }, { once: true });
    video.addEventListener('error', () => {
      video.remove();
      if (!thumb.querySelector('img')) thumb.textContent = '视频';
    }, { once: true });
    observePickerVideo(video);
    thumb.appendChild(video);
    addPlayBadge(thumb);
  }

  function pickerThumb(file) {
    const thumb = document.createElement('span');
    thumb.className = 'picker-thumb';
    const src = file.pickerSrc || file.src || file.url || '';
    const isVideo = /^video\//i.test(String(file.type || '')) || /\.(mp4|m4v|webm|mov|ogv|mkv)(\?|#|$)/i.test(src);
    if (isVideo) {
      const poster = String(file.poster || '').trim();
      if (poster) {
        // Telegram 视频消息本身带封面图，优先用封面，省掉解码视频元数据。
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';
        img.alt = '';
        img.src = poster;
        img.addEventListener('error', () => {
          img.remove();
          pickerVideoThumb(thumb, src);
        }, { once: true });
        thumb.appendChild(img);
        addPlayBadge(thumb);
      } else {
        pickerVideoThumb(thumb, src);
      }
    } else {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
      img.alt = '';
      img.src = src;
      img.addEventListener('error', () => {
        img.remove();
        thumb.textContent = '图片';
      }, { once: true });
      thumb.appendChild(img);
    }
    return thumb;
  }

  function pickerRender() {
    if (pickerVideoObserver) pickerVideoObserver.disconnect();
    pickerList.replaceChildren();
    pickerState.groups.forEach((group, gi) => {
      const card = document.createElement('div');
      card.className = 'picker-group';
      const head = document.createElement('label');
      head.className = 'picker-group-head';
      const groupCheck = document.createElement('input');
      groupCheck.type = 'checkbox';
      groupCheck.setAttribute('data-group', String(gi));
      const title = document.createElement('span');
      title.className = 'picker-group-title';
      title.textContent = group.title || 'Telegram';
      const meta = document.createElement('span');
      meta.className = 'picker-group-meta';
      meta.textContent = group.files.length + ' 项';
      head.append(groupCheck, title, meta);
      const rows = document.createElement('div');
      rows.className = 'picker-rows';
      group.files.forEach((file, fi) => {
        const key = pickerKey(gi, fi);
        const row = document.createElement('label');
        row.className = 'picker-row';
        row.setAttribute('data-key', key);
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.setAttribute('data-gi', String(gi));
        check.setAttribute('data-fi', String(fi));
        check.checked = pickerState.selected.has(key);
        const body = document.createElement('span');
        const name = document.createElement('span');
        name.className = 'picker-name';
        name.textContent = file.name || '媒体';
        name.title = file.name || '';
        const sub = document.createElement('span');
        sub.className = 'picker-meta';
        const isVideo = /^video\//i.test(String(file.type || ''));
        const size = Number(file.size) || 0;
        sub.textContent = (isVideo ? '视频' : '图片') + (size ? ' · ' + (size > 1024 * 1024 ? (size / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(size / 1024)) + ' KB') : '');
        body.append(name, sub);
        const badge = document.createElement('span');
        badge.className = 'picker-badge';
        badge.textContent = isVideo ? '视频' : '图片';
        row.append(check, pickerThumb(file), body, badge);
        row.classList.toggle('is-off', !check.checked);
        rows.appendChild(row);
      });
      card.append(head, rows);
      pickerList.appendChild(card);
    });
    pickerSync();
  }

  function pickerOpen(groups, options) {
    syncGrabRoot();
    return new Promise((resolve, reject) => {
      const clean = pickerCleanGroups(groups);
      if (!clean.length) {
        reject(new Error('没有找到可导入的图片或视频'));
        return;
      }
      const total = clean.reduce((sum, group) => sum + group.files.length, 0);
      const defaultMode = (options && options.defaultMode) || 'none';
      pickerState.groups = clean;
      pickerState.selected = new Set();
      if (defaultMode === 'all' && total <= 40) {
        clean.forEach((group, gi) => group.files.forEach((file, fi) => pickerState.selected.add(pickerKey(gi, fi))));
      }
      pickerState.resolve = resolve;
      pickerSource.textContent = options && options.sourceName
        ? '目标媒体源：' + options.sourceName + (options.sourcePath ? ' · ' + options.sourcePath : '')
        : '目标媒体源：HolyPlayer 当前媒体源';
      pickerRender();
      picker.hidden = false;
      if (defaultMode === 'all' && total > 40) pickerHint.textContent = '候选超过 40 项，请手动选择要导入的媒体。';
    });
  }

  function closePicker(result) {
    if (picker.hidden) return;
    picker.hidden = true;
    const resolve = pickerState.resolve;
    pickerState.resolve = null;
    pickerState.groups = [];
    pickerState.selected = new Set();
    if (pickerVideoObserver) pickerVideoObserver.disconnect();
    pickerList.replaceChildren();
    if (resolve) resolve(result);
  }

  pickerAll.addEventListener('change', () => {
    pickerState.selected = new Set();
    if (pickerAll.checked) {
      pickerState.groups.forEach((group, gi) => group.files.forEach((file, fi) => pickerState.selected.add(pickerKey(gi, fi))));
    }
    pickerSync();
  });
  pickerNone.addEventListener('click', () => {
    pickerState.selected = new Set();
    pickerSync();
  });
  pickerList.addEventListener('change', (event) => {
    const input = event.target;
    if (!input || input.tagName !== 'INPUT') return;
    if (input.hasAttribute('data-group')) {
      const gi = Number(input.getAttribute('data-group'));
      const group = pickerState.groups[gi];
      if (!group) return;
      group.files.forEach((file, fi) => {
        const key = pickerKey(gi, fi);
        if (input.checked) pickerState.selected.add(key);
        else pickerState.selected.delete(key);
      });
    } else if (input.hasAttribute('data-gi')) {
      const gi = Number(input.getAttribute('data-gi'));
      const fi = Number(input.getAttribute('data-fi'));
      const key = pickerKey(gi, fi);
      if (input.checked) pickerState.selected.add(key);
      else pickerState.selected.delete(key);
    }
    pickerSync();
  });
  pickerGo.addEventListener('click', () => {
    if (pickerGo.disabled) return;
    const groups = pickerSelectedGroups();
    if (!groups.length) return;
    closePicker(groups);
  });
  pickerDownload.addEventListener('click', () => {
    const groups = pickerSelectedGroups();
    if (!groups.length) {
      closePicker({ capture: true });
      return;
    }
    groups.capture = true;
    closePicker(groups);
  });
  pickerCancel.addEventListener('click', () => closePicker(null));
  pickerCloseBtn.addEventListener('click', () => closePicker(null));
  picker.addEventListener('click', (event) => {
    if (event.target === picker) closePicker(null);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !picker.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closePicker(null);
    }
    if (event.key === 'Escape' && !tgMenu.hidden) hideTelegramMenu();
  }, true);

  tgMenu.addEventListener('click', (event) => {
    const button = event.target && event.target.closest ? event.target.closest('button[data-act]') : null;
    if (!button) return;
    const action = button.getAttribute('data-act');
    const context = tgMenuContext;
    hideTelegramMenu();
    if (!context || !context.mid) return;
    if (action === 'download') downloadMessageMedia(context.mid);
    else if (action === 'copy') copyMessageMedia(context.mid);
  });

  document.addEventListener('contextmenu', (event) => {
    if (!isTelegramWeb) return;
    // Keep Telegram's native context menu for a plain right-click. Only take
    // over when the user holds Ctrl (or Cmd on macOS) so both menus coexist.
    if (!(event.ctrlKey || event.metaKey)) return;
    const context = telegramMessageContext(event.target);
    if (!context || !context.mid || !hasMessageMedia(context.node)) return;
    lastTelegramMid = context.mid;
    event.preventDefault();
    event.stopPropagation();
    showTelegramMenu(event.clientX, event.clientY, context);
  }, true);

  document.addEventListener('pointerdown', (event) => {
    if (isTelegramWeb && event.target && event.target.closest) {
      const msgNode = event.target.closest('[data-mid]');
      if (msgNode) lastTelegramMid = msgNode.getAttribute('data-mid') || lastTelegramMid;
    }
    if (tgMenu.hidden) return;
    const path = event.composedPath ? event.composedPath() : [];
    // Clicks inside the shadow UI are retargeted to the host when observed
    // from the document, so composedPath() may only contain `root`.
    if (path.includes(tgMenu) || path.includes(root) || root.contains(event.target)) return;
    const rect = tgMenu.getBoundingClientRect();
    const x = Number(event.clientX) || 0;
    const y = Number(event.clientY) || 0;
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return;
    hideTelegramMenu();
  }, true);

  document.addEventListener('scroll', () => {
    if (!tgMenu.hidden) hideTelegramMenu();
  }, true);

  function setBusy(busy, text) {
    btn.disabled = busy;
    label.textContent = text || (busy ? '处理中…' : '发送到 HolyPlayer');
  }

  function detectLabel() {
    if (isTelegramWeb) return '选择当前媒体';
    if (isTme) return '选择 Telegram 媒体';
    if (isGofile) return '发送到 HolyPlayer';
    if (isTwiclip) return '收集 Twiclip 视频';
    if (isTwitter) return '收集推文媒体';
    return '发送到 HolyPlayer';
  }

  label.textContent = detectLabel();

  // Chrome's native media document clips fixed elements that live inside a
  // shadow host. Use a plain light-DOM button/toast for those pages instead.
  if (isDirectMedia) {
    const directToast = document.createElement('div');
    directToast.setAttribute('popover', 'manual');
    directToast.style.cssText = 'position:fixed!important;top:124px!important;left:18px!important;right:auto!important;bottom:auto!important;margin:0!important;max-width:min(460px,calc(100vw - 220px));padding:10px 14px;border-radius:10px;background:rgba(17,20,28,.96);color:#e8ebf5;border:1px solid rgba(255,255,255,.12);box-shadow:0 12px 30px rgba(0,0,0,.45);font:12px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:pre-line;pointer-events:none;';
    document.body.appendChild(directToast);
    const directButton = document.createElement('button');
    directButton.type = 'button';
    directButton.setAttribute('popover', 'manual');
    directButton.textContent = '发送到 HolyPlayer';
    directButton.style.cssText = 'position:fixed!important;top:70px!important;left:18px!important;right:auto!important;bottom:auto!important;margin:0!important;display:inline-flex;align-items:center;justify-content:center;padding:10px 16px;border:0;border-radius:999px;color:#fff;font:600 13px -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer;background:linear-gradient(135deg,#6f86ff,#8f6bff);box-shadow:0 8px 24px rgba(111,134,255,.4);';
    document.body.appendChild(directButton);
    try { directButton.showPopover(); } catch (err) { /* ignore */ }
    panel = directToast;
    btn = directButton;
    label = directButton;
    panelIsPopover = true;
  }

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
    if (isDirectMedia) return [location.href];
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
      const queued = response.job && response.job.status === 'queued';
      const queueText = queued
        ? '前面的导入完成后会自动开始' + (response.job.queuePosition ? '（排在第 ' + response.job.queuePosition + ' 位）' : '')
        : '下载和扫描在 HolyPlayer 后台继续。';
      show((queued ? '已加入 HolyPlayer 导入队列\n' : '已发送到 HolyPlayer\n') + response.fileCount + ' 个文件' + (names ? '\n' + names : '') + '\n' + queueText);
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
    // Chrome 116+ lets an idle extension service worker die even while a port
    // is open. Resolving a large Telegram video can take longer than that idle
    // timeout, which used to disconnect the port and leave the server-side
    // upload job stuck at 0 bytes forever. Ping while the port is needed.
    const keepalive = setInterval(() => {
      try { port.postMessage({ replyTo: 0, cmd: 'ping' }); } catch (err) { /* port closed */ }
    }, 10000);
    port.onMessage.addListener((message) => {
      if (!message || !message.replyTo) return;
      const entry = waiting.get(message.replyTo);
      if (!entry) return;
      waiting.delete(message.replyTo);
      entry(message);
    });
    port.onDisconnect.addListener(() => {
      clearInterval(keepalive);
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
        clearInterval(keepalive);
        try { port.disconnect(); } catch (err) { /* ignore */ }
      }
    };
  }

  function requestMidCandidates(mid, timeout = 30000, single = false) {
    return new Promise((resolve, reject) => {
      const requestId = 'mid_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('读取这条消息超时，请刷新 Telegram 页面后重试'));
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
      postMain('collect-mid', { requestId, mid, single: Boolean(single) });
    });
  }

  function requestDoc(docId, timeout = 600000) {
    return new Promise((resolve, reject) => {
      const requestId = 'doc_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('Telegram 准备媒体超时'));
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
      postMain('resolve-doc', { requestId, docId });
    });
  }

  function requestDiscDownload(files, timeout = 1800000) {
    return new Promise((resolve, reject) => {
      const requestId = 'disc_' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error('Telegram 下载超时，请稍后在任务中心查看'));
      }, timeout);
      pending.set(requestId, {
        handler: (data) => {
          if (data.type === 'disc-progress') {
            show('Telegram 正在下载 ' + data.done + '/' + data.total + ' · ' + (data.name || '媒体'));
            return;
          }
          if (data.type === 'disc-done') {
            clearTimeout(timer);
            pending.delete(requestId);
            resolve(Array.isArray(data.results) ? data.results : []);
            return;
          }
          if (data.type === 'error') {
            clearTimeout(timer);
            pending.delete(requestId);
            reject(new Error(data.error || 'Telegram 原生下载失败'));
          }
        }
      });
      postMain('download-disc', { requestId, files });
    });
  }

  function requestCandidates(timeout = 30000, viewerOnly = false) {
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
      postMain('collect', { requestId, viewerOnly: Boolean(viewerOnly) });
    });
  }

  function streamAndUpload(port, uploadId, files, total, initialDone = 0, initialErrors = []) {
    return new Promise((resolve, reject) => {
      const requestId = 'str_' + Math.random().toString(36).slice(2);
      const state = { requestId, done: initialDone, errors: initialErrors.slice(), failedFiles: [] };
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
            const message = data.error || '未知错误';
            state.errors.push(message);
            state.failedFiles.push({
              file: { gi: data.gi, fi: data.fi, name: data.name || '' },
              error: message
            });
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

  function needsBackgroundFetch(src) {
    try {
      const url = new URL(String(src || ''), location.href);
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin;
    } catch (err) {
      return false;
    }
  }

  async function prepareTelegramDocs(files) {
    const usable = [];
    const failed = [];
    let prepared = 0;
    const docTotal = files.filter((file) => file.docId && !file.src).length;
    for (const file of files) {
      if (!file.docId || file.src) {
        usable.push(file);
        continue;
      }
      prepared += 1;
      show('正在让 Telegram 准备视频 ' + prepared + '/' + docTotal + '…');
      let resolved = null;
      let lastError = '';
      try {
        // The page already owns the document and its download manager. Asking
        // it directly avoids a second MAIN-world injection and works with the
        // current Web K session even when chrome.scripting is unavailable.
        resolved = await requestDoc(file.docId);
      } catch (err) {
        lastError = err.message || String(err);
      }
      if (!resolved || !resolved.url) {
        // Do not fall back to the background downloadMediaURL path: that URL is
        // Telegram's progressive /stream endpoint and returns a repeated 512 KB
        // prefix for Range requests. Skip this file instead of importing
        // garbage, but keep importing the rest of the album.
        failed.push({ file, error: lastError || 'Telegram 没有返回完整的视频文件，请刷新页面后重试' });
        continue;
      }
      file.src = resolved.url;
      if (resolved.mime) file.mime = resolved.mime;
      if (resolved.name) file.resolvedName = resolved.name;
      usable.push(file);
    }
    return { usable, failed };
  }

  async function uploadTelegramFiles(port, uploadId, files, total) {
    const prepared = await prepareTelegramDocs(files);
    const remote = [];
    const local = [];
    for (const file of prepared.usable) {
      if (needsBackgroundFetch(file.src)) remote.push(file);
      else local.push(file);
    }
    let done = 0;
    const errors = [];
    const failed = prepared.failed.slice();
    for (const file of remote) {
      show('正在读取 ' + Math.min(done + 1, total) + '/' + total + ' · ' + (file.name || '媒体'));
      const reply = await port.request({
        cmd: 'fetch',
        uploadId,
        gi: file.gi,
        fi: file.fi,
        url: file.src
      }, 600000);
      if (!reply || !reply.ok) {
        const error = (reply && reply.error) || '读取媒体失败';
        errors.push(error);
        failed.push({ file, error });
        continue;
      }
      done += 1;
    }
    if (!local.length) return { done, errors, failed };
    const streamed = await streamAndUpload(port, uploadId, local, total, done + prepared.failed.length, errors);
    return {
      done: streamed.done,
      errors: streamed.errors,
      failed: failed.concat(streamed.failedFiles || [])
    };
  }

  async function skipTelegramFile(port, uploadId, file, error) {
    if (!file || !Number.isInteger(file.gi) || !Number.isInteger(file.fi)) return;
    const reply = await port.request({
      cmd: 'skip',
      uploadId,
      gi: file.gi,
      fi: file.fi,
      error: String(error || '读取失败')
    }, 15000);
    if (!reply || !reply.ok) console.warn('[HolyPlayer] 跳过失败文件时出错：', (reply && reply.error) || '未知错误');
  }

  async function uploadTelegramGroups(groups, stack, sourceId) {
    const total = groups.reduce((sum, group) => sum + group.files.length, 0);
    if (!total) throw new Error('没有要导入的媒体');
    if (total > 40) throw new Error('一次最多导入 40 个媒体，请减少选择');
    const metaGroups = groups.map((group) => ({
      title: group.title,
      kind: 'telegram',
      pageUrl: location.href,
      files: group.files.map((file) => ({ name: file.name, type: file.type, size: 0 }))
    }));
    const port = connectUpload();
    try {
      const begin = await port.request({ cmd: 'begin', groups: metaGroups, stack: stack !== false, sourceId }, 20000);
      if (!begin || !begin.ok) throw new Error((begin && begin.error) || 'HolyPlayer 没有开始上传任务');
      const uploadId = begin.uploadId;
      show('正在读取 ' + total + ' 个媒体…');
      const files = [];
      groups.forEach((group, gi) => {
        group.files.forEach((file, fi) => {
          files.push({ gi, fi, src: file.src, name: file.name, docId: file.docId || '', kind: file.kind || '', size: Number(file.size) || 0 });
        });
      });
      const state = await uploadTelegramFiles(port, uploadId, files, total);
      // A single broken video must not throw away the rest of an album. Mark
      // every failed file as skipped on the server, then finish the job so all
      // successfully uploaded files are still imported.
      for (const item of state.failed) {
        await skipTelegramFile(port, uploadId, item.file, item.error);
      }
      if (state.failed.length) {
        show('有 ' + state.failed.length + ' 个媒体读取失败，已跳过，继续导入其余…');
      }
      const finish = await port.request({ cmd: 'finish', uploadId }, 180000);
      if (!finish || !finish.ok) throw new Error((finish && finish.error) || '保存媒体失败');
      return finish.job || {};
    } finally {
      port.close();
    }
  }

  function telegramMessageContext(target) {
    if (!isTelegramWeb || !target || !target.closest) return null;
    if (target.closest('#MediaViewer, .media-viewer-whole')) return null;
    const item = target.closest('[data-mid]');
    if (!item) return null;
    const bubble = item.closest('.bubble[data-mid], .message[data-mid], .Message[data-mid]');
    return {
      node: bubble || item,
      mid: (bubble || item).getAttribute('data-mid') || ''
    };
  }

  function hasMessageMedia(node) {
    if (!node || !node.querySelector) return false;
    if (node.querySelector('[data-doc-id], video, .media-poster, .media-gif-wrapper, .media-video-container')) return true;
    for (const img of node.querySelectorAll('img')) {
      const meta = String(img.className || '') + ' ' + String(img.alt || '');
      if (TG_NOISE.test(meta)) continue;
      if (img.closest('.avatar, .Avatar, .emoji, .Emoji, .sticker, .Sticker, .reactions, .Reactions, .peer-avatar, .PeerAvatar')) continue;
      if (img.naturalWidth && img.naturalWidth < 120) continue;
      if (img.closest('[data-doc-id], .attachment, .media-container, .photo, .video, .bubble, .message')) return true;
    }
    return false;
  }

  function telegramMessageLink(mid) {
    const messageId = String(mid || '');
    if (!/^\d+$/.test(messageId)) return location.href;
    let channel = '';
    try { channel = decodeURIComponent(location.hash.replace(/^#/, '')).split(/[/?]/)[0].replace(/^@/, ''); } catch (err) { channel = ''; }
    if (!channel) return location.href;
    if (/^-100\d+$/.test(channel)) return 'https://t.me/c/' + channel.slice(4) + '/' + messageId;
    if (/^[A-Za-z0-9_]{3,}$/.test(channel)) return 'https://t.me/' + channel + '/' + messageId;
    return location.href;
  }

  async function copyText(text) {
    const value = String(text || '');
    if (!value) throw new Error('没有可复制的链接');
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch (err) { /* fall through to execCommand */ }
    const area = document.createElement('textarea');
    area.value = value;
    area.style.cssText = 'position:fixed;left:-9999px;top:0;';
    document.body.appendChild(area);
    area.focus();
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) throw new Error('复制失败，请手动复制：' + value);
  }

  let tgMenuContext = null;
  let lastTelegramMid = '';

  function hideTelegramMenu() {
    tgMenu.hidden = true;
    tgMenuContext = null;
  }

  function showTelegramMenu(x, y, context) {
    tgMenuContext = context;
    tgMenu.hidden = false;
    tgMenu.style.left = '0px';
    tgMenu.style.top = '0px';
    const rect = tgMenu.getBoundingClientRect();
    const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    tgMenu.style.left = left + 'px';
    tgMenu.style.top = top + 'px';
  }

  async function downloadMessageMedia(mid) {
    if (activeUpload) {
      show('正在读取媒体，请稍候…');
      return;
    }
    setBusy(true, '读取中…');
    show('正在读取这条消息的媒体…');
    try {
      if (!(await ensureMain())) throw new Error('无法连接页面脚本，请刷新 web.telegram.org 后重试');
      const result = await requestMidCandidates(mid, 30000, false);
      const groups = (result && result.groups ? result.groups : []).filter((group) => group.files && group.files.length);
      if (!groups.length) throw new Error('这条消息里没有找到可导入的图片或视频');
      const total = groups.reduce((sum, group) => sum + group.files.length, 0);
      if (total > 40) throw new Error('这条消息包含 ' + total + ' 个媒体，超过一次 40 个的限制');
      // Import the whole message through the same upload path as the viewer
      // button. Telegram's native downloadToDisc() reports complete for files
      // that no longer exist on disk, so it can never reliably enter the queue.
      const job = await uploadTelegramGroups(groups, true, '');
      const imported = Number(job.imported) || 0;
      const skipped = Number(job.skipped) || 0;
      const failed = Number(job.failed) || 0;
      const parts = [];
      if (imported) parts.push('已导入 ' + imported + ' 个媒体');
      if (skipped) parts.push('跳过 ' + skipped + ' 个重复文件');
      if (failed) parts.push(failed + ' 个媒体读取失败');
      show((parts.length ? parts.join('，') : '没有写入新文件') + '\n下载与扫描在后台继续。');
      setTimeout(hide, 9000);
    } catch (err) {
      show(err.message || '导入失败', true);
    } finally {
      setBusy(false, detectLabel());
    }
  }

  async function copyMessageMedia(mid) {
    try {
      const link = telegramMessageLink(mid);
      if (!link || link === location.href) throw new Error('无法识别这条消息的频道链接');
      await copyText(link);
      show('已复制消息链接：\n' + link + '\nTelegram 的媒体直链只在当前登录的浏览器里有效，下载请用「下载这条消息的媒体」。');
      setTimeout(hide, 9000);
    } catch (err) {
      show(err.message || '复制失败', true);
    }
  }

  async function downloadViewerMedia() {
    if (activeUpload) {
      show('正在读取媒体，请稍候…');
      return;
    }
    setBusy(true, '读取中…');
    show('正在读取当前查看器里的媒体…');
    try {
      if (!(await ensureMain())) throw new Error('无法连接页面脚本，请刷新 web.telegram.org 后重试');
      // The viewer's <video> uses a MediaSource blob URL, which cannot be
      // fetched and has no document id in the DOM. Reuse the message that the
      // user clicked to open this viewer instead: collect that one message
      // (single=true) so albums still yield only the selected item.
      const clickedMid = lastTelegramMid;
      const result = clickedMid
        ? await requestMidCandidates(clickedMid, 30000, true)
        : await requestCandidates(30000, true);
      const groups = (result && result.groups ? result.groups : []).filter((group) => group.files && group.files.length);
      if (!groups.length) throw new Error('当前查看器里没有找到可导入的媒体');
      const total = groups.reduce((sum, group) => sum + group.files.length, 0);
      if (total > 40) throw new Error('当前查看器包含 ' + total + ' 个媒体，超过一次 40 个的限制');
      // Keep a unique name so a stale/truncated file with the same name can never
      // hide the new bytes. Content dedupe still runs on the server.
      const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
      let seq = 0;
      groups.forEach((group) => group.files.forEach((file) => {
        seq += 1;
        file.name = 'telegram-viewer-' + stamp + '-' + seq + (file.ext || '.mp4');
      }));
      show('正在导入 ' + total + ' 个媒体…');
      // The viewer path must not use Telegram's native downloadToDisc(): Edge
      // reports those downloads as complete but the files are gone by the time
      // chrome.downloads fires (exists=false), so the import queue can never
      // pick them up. Stream the document through the existing upload channel
      // instead, which resolves the doc to a Blob and imports it immediately.
      const job = await uploadTelegramGroups(groups, true, '');
      const imported = Number(job.imported) || 0;
      const skipped = Number(job.skipped) || 0;
      const failed = Number(job.failed) || 0;
      if (imported > 0) {
        show('已导入 ' + imported + ' 个媒体到 HolyPlayer' + (failed ? '，' + failed + ' 个读取失败' : '') + '\n下载与扫描在后台继续。');
      } else if (skipped > 0) {
        show('这条媒体已经在库里，跳过了 ' + skipped + ' 个重复文件。');
      } else if (failed > 0) {
        show('有 ' + failed + ' 个媒体读取失败，请稍后重试。', true);
      } else {
        show('没有写入新文件，请查看任务日志。', true);
      }
      setTimeout(hide, 9000);
    } catch (err) {
      show(err.message || '导入失败', true);
    } finally {
      setBusy(false, detectLabel());
    }
  }

  function ensureViewerButton() {
    if (!isTelegramWeb) return;
    const bar = document.querySelector('.media-viewer-buttons');
    if (!bar || bar.querySelector('.hplayer-viewer-download')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'hplayer-viewer-download';
    button.title = '导入当前媒体到 HolyPlayer';
    button.textContent = 'H';
    button.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;min-width:30px;height:30px;margin:0 5px;padding:0 9px;border:0;border-radius:8px;background:linear-gradient(135deg,#6f86ff,#8f6bff);color:#fff;font:700 12px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25);';
    button.addEventListener('pointerdown', (event) => event.stopPropagation());
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      downloadViewerMedia();
    });
    bar.insertBefore(button, bar.firstChild);
  }

  async function startDownloadCapture(sourceId, auto = false, hold = false) {
    const response = await chrome.runtime.sendMessage({
      type: 'telegram-capture-start',
      sourceId: sourceId || '',
      auto: Boolean(auto),
      hold: Boolean(hold)
    });
    if (!response || !response.ok) {
      throw new Error((response && response.error) || '无法启动下载监听');
    }
    show(auto
      ? '已开启 Telegram 原生下载，完成后会自动入库。\n下载期间请保持此页面打开。'
      : '已开始监听 Telegram 下载。\n在 Telegram 里点击视频的下载按钮，完成后会自动入库。\n监听 20 分钟；读取成功时也可以直接「导入选中」。');
    setTimeout(hide, auto ? 8000 : 12000);
  }

  function splitTelegramGroups(groups) {
    const docs = [];
    const rest = [];
    (groups || []).forEach((group, gi) => {
      const keep = [];
      (group.files || []).forEach((file, fi) => {
        if (file && file.docId) {
          docs.push({ docId: file.docId, name: file.name || '', gi, fi });
        } else {
          keep.push(file);
        }
      });
      if (keep.length) rest.push({ title: group.title, mid: group.mid, files: keep });
    });
    return { docs, rest };
  }

  async function downloadTelegramGroups(groups, stack, sourceId) {
    const { docs, rest } = splitTelegramGroups(groups);
    let captured = 0;
    let imported = 0;
    let skipped = 0;
    // 先走上传路径（图片等没有 docId 的媒体），等它的导入任务结束，再启动
    // 原生下载。两条路径都会占用服务端唯一的导入任务槽位，同时开始会互相
    // 打断（表现为「已有导入任务正在进行」）。
    if (rest.length) {
      try {
        const job = await uploadTelegramGroups(rest, stack, sourceId);
        imported = Number(job.imported) || 0;
        skipped = Number(job.skipped) || 0;
      } catch (err) {
        show('部分非文档媒体导入失败：' + (err.message || err), true);
      }
    }
    if (docs.length) {
      // hold=true：先只把下载完成事件排进队列，等这一批全部结束再一次性入库，
      // 避免每个文件各起一个导入任务/各建一个文件夹。
      await startDownloadCapture(sourceId, true, true);
      show('已交给 Telegram 下载 ' + docs.length + ' 个媒体…');
      try {
        const results = await requestDiscDownload(docs);
        const failed = results.filter((item) => !item.ok);
        captured = results.length - failed.length;
        if (!captured && failed.length) {
          throw new Error('Telegram 原生下载失败：' + (failed[0].error || '未知错误'));
        }
        if (failed.length) {
          show('有 ' + failed.length + ' 个媒体没有开始下载，请查看 Telegram 下载列表。', true);
        }
      } finally {
        // 等 chrome.downloads 的 complete 事件把路径写进队列后再放行。
        await new Promise((resolve) => setTimeout(resolve, 1200));
        await chrome.runtime.sendMessage({ type: 'telegram-capture-release' }).catch(() => {});
      }
    }
    return { captured, imported, skipped };
  }

  async function openTmePicker(sourceId, stack = true) {
    if (activeUpload) {
      show('正在读取媒体，请稍候…');
      return;
    }
    setBusy(true, '解析中…');
    show('正在解析 Telegram 页面…');
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'telegram-resolve',
        urls: [location.href],
        sourceId
      });
      if (!response || !response.ok) throw new Error(response && response.error ? response.error : '解析失败');
      const isPost = /^\/[A-Za-z0-9_]{2,}\/\d+\/?$/.test(location.pathname);
      const picked = await pickerOpen(response.groups, {
        defaultMode: isPost ? 'all' : 'none',
        sourceName: response.source && response.source.name,
        sourcePath: response.source && response.source.path
      });
      if (!picked) {
        hide();
        return;
      }
      if (picked.capture) {
        const groups = Array.isArray(picked) ? picked : [];
        if (!groups.length) {
          await startDownloadCapture(sourceId);
          return;
        }
        setBusy(true, '下载中…');
        const summary = await downloadTelegramGroups(groups, stack, sourceId);
        if (summary.captured) {
          show('已交给 Telegram 下载 ' + summary.captured + ' 个媒体，完成后自动入库。\n下载期间请保持此页面打开。');
        } else {
          show('已导入 ' + (summary.imported || 0) + ' 个媒体到 HolyPlayer\n下载与扫描在后台继续。');
        }
        setTimeout(hide, 9000);
        return;
      }
      const count = picked.reduce((sum, group) => sum + group.files.length, 0);
      setBusy(true, '导入中…');
      show('正在导入 ' + count + ' 个媒体…');
      const result = await chrome.runtime.sendMessage({
        type: 'telegram-import-selected',
        groups: picked,
        sourceId,
        stack
      });
      if (!result || !result.ok) throw new Error(result && result.error ? result.error : '导入失败');
      show('已导入 ' + (result.fileCount || count) + ' 个媒体到 HolyPlayer\n下载与扫描在后台继续。');
      setTimeout(hide, 9000);
    } catch (err) {
      show(err.message || '导入失败', true);
      throw err;
    } finally {
      setBusy(false, detectLabel());
    }
  }

  async function collectTelegramMedia(stack = true, sourceId = '') {
    if (activeUpload) {
      show('正在读取媒体，请稍候…');
      return;
    }
    setBusy(true, '读取中…');
    show('正在读取当前 Telegram 页面的媒体…');
    try {
      if (!(await ensureMain())) throw new Error('无法连接页面脚本，请刷新 web.telegram.org 后重试');
      let result = await requestCandidates();
      let groups = (result && result.groups ? result.groups : []).filter((group) => group.files && group.files.length);
      if (!groups.length) {
        await new Promise((resolve) => setTimeout(resolve, 420));
        result = await requestCandidates();
        groups = (result && result.groups ? result.groups : []).filter((group) => group.files && group.files.length);
      }
      if (!groups.length) {
        throw new Error('当前页面没有找到已经加载的图片或视频。\n如果是视频消息，请先点开视频让它开始加载；如果是图片，请打开图片查看器后再点「选择当前媒体」。');
      }
      const total = groups.reduce((sum, group) => sum + group.files.length, 0);
      if (total > 40) throw new Error('一次最多导入 40 个媒体，请先只保留当前查看器里的媒体');
      const picked = await pickerOpen(groups, {
        defaultMode: result && result.viewer ? 'all' : 'none'
      });
      if (!picked) {
        hide();
        return;
      }
      if (picked.capture) {
        const groups = Array.isArray(picked) ? picked : [];
        if (!groups.length) {
          await startDownloadCapture(sourceId);
          return;
        }
        setBusy(true, '下载中…');
        const summary = await downloadTelegramGroups(groups, stack, sourceId);
        if (summary.captured) {
          show('已交给 Telegram 下载 ' + summary.captured + ' 个媒体，完成后自动入库。\n下载期间请保持此页面打开。');
        } else {
          show('已导入 ' + (summary.imported || 0) + ' 个媒体到 HolyPlayer\n下载与扫描在后台继续。');
        }
        setTimeout(hide, 9000);
        return;
      }
      const pickedTotal = picked.reduce((sum, group) => sum + group.files.length, 0);
      const job = await uploadTelegramGroups(picked, stack, sourceId);
      show('已导入 ' + (job.imported || pickedTotal) + ' 个媒体到 HolyPlayer\n下载与扫描在后台继续，按 U 打开「从链接导入」可查看进度。');
      setTimeout(hide, 9000);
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
    if (data.type === 'candidates' || data.type === 'doc-resolved') {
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
    if (isTme) {
      openTmePicker('', true).catch(() => {});
      return;
    }
    sendGrab();
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.type === 'hplayer-capture-status') {
      show(message.text || '', Boolean(message.error));
      if (!message.error) setTimeout(hide, 7000);
      sendResponse({ ok: true });
      return false;
    }
    if (!message || (message.type !== 'hplayer-collect-current' && message.type !== 'hplayer-open-telegram-picker')) return;
    if (activeUpload) {
      sendResponse({ ok: true, started: false, error: '正在读取媒体，请稍候' });
      return false;
    }
    const stack = message.stack !== false;
    if (isTme) openTmePicker(message.sourceId || '', stack).catch(() => {});
    else if (isTelegramWeb) collectTelegramMedia(stack, message.sourceId || '').catch(() => {});
    else sendGrab().catch(() => {});
    sendResponse({ ok: true, started: true });
    return false;
  });

  function viewerRectOk(node) {
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 50 && rect.height > 50;
  }

  function visibleViewerHost() {
    // 快路径：Telegram Web K 的查看器固定是 #MediaViewer。避免每次点击都
    // 在巨大的消息 DOM 上做多轮 querySelector。
    const direct = document.getElementById('MediaViewer');
    if (viewerRectOk(direct)) return direct;
    const shell = document.querySelector('.media-viewer-whole, .media-viewer-container, .MediaViewer, .media-viewer');
    if (viewerRectOk(shell)) return shell;
    const slide = document.querySelector('.MediaViewerSlide--active, .media-viewer-movers, .media-viewer-content, .media-viewer');
    if (viewerRectOk(slide)) return slide;
    return null;
  }

  function syncGrabRoot() {
    const parent = visibleViewerHost() || document.documentElement;
    if (root.parentElement !== parent) parent.appendChild(root);
    ensureViewerButton();
  }

  let syncRootTimer = 0;
  function scheduleSyncGrabRoot(delay = 80) {
    if (syncRootTimer) return;
    syncRootTimer = setTimeout(() => {
      syncRootTimer = 0;
      syncGrabRoot();
    }, delay);
  }

  syncGrabRoot();
  if (isTelegramWeb) setInterval(ensureViewerButton, 1200);
  // Telegram mutates its DOM constantly (messages, animations). Observing the
  // whole tree made the extension feel laggy, so only re-check after a user
  // action that can open or close the media viewer.
  document.addEventListener('pointerdown', () => scheduleSyncGrabRoot(80), true);
  document.addEventListener('keydown', () => scheduleSyncGrabRoot(80), true);
  document.addEventListener('fullscreenchange', () => scheduleSyncGrabRoot(60), true);
  window.addEventListener('focus', () => scheduleSyncGrabRoot(60));
})();
