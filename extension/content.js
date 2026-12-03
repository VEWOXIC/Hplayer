/* HPlayer 媒体归拢 - 页面浮动入口 */
(() => {
  if (document.getElementById('hplayer-grab-root')) return;
  const host = location.hostname;
  const isGofile = host === 'gofile.io' || host.endsWith('.gofile.io');
  const isTwitter = host === 'x.com' || host === 'twitter.com' || host.endsWith('.twitter.com');
  const isTwiclip = host === 'twiclip.app' || host.endsWith('.twiclip.app');
  if (!isGofile && !isTwitter && !isTwiclip) return;

  function tweetUrl() {
    const match = location.pathname.match(/\/status\/(\d+)/);
    if (!match) return '';
    return 'https://x.com/i/status/' + match[1];
  }

  function gofileToken() {
    try {
      const raw = localStorage.getItem('gofile.accounts');
      if (!raw) return '';
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.token === 'string') return parsed.token;
      const accounts = parsed && parsed.accounts;
      if (accounts && typeof accounts === 'object') {
        const activeId = parsed.activeId;
        if (activeId && accounts[activeId] && typeof accounts[activeId].token === 'string') return accounts[activeId].token;
        for (const value of Object.values(accounts)) {
          if (value && typeof value.token === 'string') return value.token;
        }
      }
    } catch (err) { /* ignore */ }
    return '';
  }

  const root = document.createElement('div');
  root.id = 'hplayer-grab-root';
  root.style.cssText = 'position:fixed;right:22px;bottom:22px;z-index:2147483647;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;';
  const shadow = root.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap { display:flex; flex-direction:column; align-items:flex-end; gap:8px; }
      .panel { display:none; max-width:300px; padding:11px 13px; border-radius:12px; background:#11141c; color:#dfe4f2; border:1px solid rgba(255,255,255,.12); box-shadow:0 18px 50px rgba(0,0,0,.45); font-size:12px; line-height:1.6; }
      .panel.show { display:block; }
      .panel.error { border-color:rgba(255,110,110,.45); color:#ffb3b3; }
      .panel strong { color:#fff; font-weight:600; }
      .panel .muted { color:#8993a8; font-size:11px; }
      button { display:flex; align-items:center; gap:8px; border:0; border-radius:999px; padding:11px 17px; background:linear-gradient(135deg,#6f86ff,#8f6bff); color:#fff; font-size:13px; font-weight:600; cursor:pointer; box-shadow:0 10px 28px rgba(80,100,255,.38); font-family:inherit; }
      button:hover { filter:brightness(1.08); }
      button:disabled { opacity:.65; cursor:default; }
      .dot { width:7px; height:7px; border-radius:50%; background:#9ff0c8; box-shadow:0 0 8px #6ee7a8; }
    </style>
    <div class="wrap">
      <div class="panel" id="panel"></div>
      <button id="grab" type="button"><span class="dot"></span><span id="label">发送到 HPlayer</span></button>
    </div>
  `;
  document.documentElement.appendChild(root);

  const panel = shadow.getElementById('panel');
  const button = shadow.getElementById('grab');
  const label = shadow.getElementById('label');

  function show(html, isError = false) {
    panel.innerHTML = html;
    panel.classList.add('show');
    panel.classList.toggle('error', isError);
  }

  function urlsForPage() {
    if (isGofile) return { urls: [location.href], token: gofileToken() };
    if (isTwiclip) {
      const clip = new URLSearchParams(location.search).get('clip')
        || (location.pathname.match(/^\/(?:clip|tweet|video|media\/video)\/([^/?#]+)/) || [])[1];
      return { urls: clip ? [location.href] : [], token: '' };
    }
    const url = tweetUrl();
    return { urls: url ? [url] : [], token: '' };
  }

  button.addEventListener('click', () => {
    const { urls, token } = urlsForPage();
    if (!urls.length) {
      show(isTwiclip ? '这个 Twiclip 页面没有选中视频。打开某个视频的播放页后再发送。' : '这个页面不是单条推文。打开某条推文的详情页，或在 HPlayer 里直接粘贴媒体直链。', true);
      return;
    }
    button.disabled = true;
    label.textContent = '发送中…';
    show(isGofile ? '正在读取目录并交给 HPlayer 下载…' : isTwiclip ? '正在解析 Twiclip 视频…' : '正在解析推文里的媒体…');
    chrome.runtime.sendMessage({ type: 'grab', urls, gofileToken: token, stack: true }, (response) => {
      button.disabled = false;
      label.textContent = '发送到 HPlayer';
      if (chrome.runtime.lastError) {
        show('扩展连接失败：' + chrome.runtime.lastError.message, true);
        return;
      }
      if (!response || !response.ok) {
        const message = response && response.error ? response.error : '导入失败';
        show('<strong>没有发送成功</strong><br>' + message + '<br><span class="muted">Gofile 限流时可在 HPlayer 里稍后重试。</span>', true);
        return;
      }
      const names = (response.groups || []).map((group) => group.title).filter(Boolean).slice(0, 3).join('、');
      show('<strong>已发送到 HPlayer</strong><br>' + response.fileCount + ' 个文件' +
        (names ? '<br><span class="muted">' + names + '</span>' : '') +
        '<br><span class="muted">下载在 HPlayer 后台继续，完成后自动加入媒体库。</span>');
      setTimeout(() => panel.classList.remove('show'), 9000);
    });
  });
})();
