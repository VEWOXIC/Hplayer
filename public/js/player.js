import {
  $, icon, clamp, formatBytes, formatDate, formatDuration, formatDurationShort,
  formatRelative, isVideo, mediaUrl, toast, canPlayHevc, isHevcItem
} from './core.js';
import { getVideoPoster } from './thumbs.js';

function byId(id) { return document.getElementById(id); }

function setIcon(button, name) {
  if (!button) return;
  button.replaceChildren(icon(name));
}

export class Player {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.root = byId('player');
    this.stage = byId('playerStage');
    this.errorBox = byId('playerError');
    this.errorText = byId('playerErrorText');
    this.edgeBtn = byId('playerEdgeBtn');
    this.backdrop = byId('playerBackdrop');
    this.controls = byId('playerControls');
    this.progress = byId('playerProgress');
    this.progressFill = byId('progressFill');
    this.timeLabel = byId('playerTime');
    this.durationLabel = byId('playerDuration');
    this.playBtn = byId('playerPlayBtn');
    this.titleLabel = byId('playerTitle');
    this.indexLabel = byId('playerIndex');
    this.sourceLabel = byId('playerSourceLabel');
    this.likeBtn = byId('playerLikeBtn');
    this.blockBtn = byId('playerBlockBtn');
    this.trashBtn = byId('playerTrashBtn');
    this.infoPanel = byId('playerInfo');
    this.randomPanel = byId('playerRandom');
    this.tagPanel = byId('playerTags');
    this.tagBtn = byId('playerTagBtn');
    this.tagList = byId('playerTagList');
    this.tagEmpty = byId('playerTagEmpty');
    this.tagQuickForm = byId('playerTagQuickForm');
    this.tagQuickInput = byId('playerTagQuickInput');
    this.tagManageBtn = byId('playerTagManageBtn');
    this.similarBtn = byId('playerSimilarBtn');
    this.infoBtn = byId('playerInfoBtn');
    this.randomBtn = byId('playerRandomBtn');
    this.volume = byId('playerVolume');
    this.muteBtn = byId('playerMuteBtn');
    this.speed = byId('playerSpeed');
    this.playerFullscreenBtns = [byId('playerFullscreenBtn'), byId('playerFullscreenBtn2')];

    this.items = [];
    this.index = -1;
    this.item = null;
    this.media = null;
    this.isOpen = false;
    this.isPaused = false;
    this.imageTimer = 0;
    this.imageStartedAt = 0;
    this.imageElapsed = 0;
    this.imageDuration = 5;
    this.hideTimer = 0;
    this.source = '';
    this.settings = null;
    this.likes = {};
    this.blocks = {};
    this.stats = {};
    this.tags = [];
    this.itemTags = {};
    this.showBlocked = false;
    this.playToken = 0;
    this.itemCompleted = false;

    this.bind();
  }

  bind() {
    byId('playerCloseBtn').addEventListener('click', () => this.close());
    this.playBtn.addEventListener('click', () => this.togglePlay());
    byId('playerPrevBtn').addEventListener('click', () => this.prev());
    byId('playerNextBtn').addEventListener('click', () => this.next());
    this.likeBtn.addEventListener('click', () => this.toggleLike());
    this.blockBtn.addEventListener('click', () => this.toggleBlock());
    if (this.trashBtn) this.trashBtn.addEventListener('click', (event) => { event.stopPropagation(); this.trash(); });
    byId('playerInfoBtn').addEventListener('click', () => this.togglePanel('info'));
    byId('playerRandomBtn').addEventListener('click', () => this.togglePanel('random'));
    if (this.tagBtn) this.tagBtn.addEventListener('click', () => this.togglePanel('tags'));
    if (this.tagQuickForm) this.tagQuickForm.addEventListener('submit', (event) => this.quickAddTag(event));
    if (this.tagManageBtn) this.tagManageBtn.addEventListener('click', () => {
      if (this.callbacks.onManageTags) this.callbacks.onManageTags();
    });
    if (this.similarBtn) this.similarBtn.addEventListener('click', () => {
      if (this.item && this.callbacks.onSimilar) this.callbacks.onSimilar(this.item);
    });
    byId('playerShuffleBtn').addEventListener('click', () => {
      if (this.callbacks.onShuffle) this.callbacks.onShuffle();
    });
    this.playerFullscreenBtns.forEach((button) => {
      if (button) button.addEventListener('click', () => this.toggleFullscreen());
    });
    byId('playerMuteBtn').addEventListener('click', () => this.toggleMute());
    this.volume.addEventListener('input', () => {
      const value = clamp(Number(this.volume.value) || 0, 0, 1);
      if (this.media && this.media.tagName === 'VIDEO') this.media.volume = value;
      this.updateVolumeUI(value);
      if (this.callbacks.onSetting) this.callbacks.onSetting('volume', value);
    });
    this.speed.addEventListener('change', () => {
      const value = Number(this.speed.value) || 1;
      if (this.media && this.media.tagName === 'VIDEO') this.media.playbackRate = value;
      if (this.callbacks.onSetting) this.callbacks.onSetting('speed', value);
    });
    this.progress.addEventListener('click', (event) => this.seekFromEvent(event));
    this.stage.addEventListener('click', () => this.togglePlay());
    this.stage.addEventListener('dblclick', () => this.toggleFullscreen());
    this.likeBtn.addEventListener('click', (event) => event.stopPropagation());
    document.querySelectorAll('[data-close-panel]').forEach((button) => {
      button.addEventListener('click', () => this.togglePanel(button.getAttribute('data-close-panel'), false));
    });
    byId('playerRevealBtn').addEventListener('click', () => { if (this.item && this.callbacks.onReveal) this.callbacks.onReveal(this.item); });
    byId('playerOpenBtn').addEventListener('click', () => { if (this.item && this.callbacks.onOpenExternal) this.callbacks.onOpenExternal(this.item); });
    byId('playerOpenExternalBtn').addEventListener('click', () => { if (this.item && this.callbacks.onOpenExternal) this.callbacks.onOpenExternal(this.item); });
    this.edgeBtn.addEventListener('click', () => { if (this.callbacks.onOpenEdge) this.callbacks.onOpenEdge(); });
    byId('playerSkipBtn').addEventListener('click', () => this.next());

    const rndType = byId('panelRandomType');
    const rndDuration = byId('panelRandomDuration');
    const rndRecency = byId('panelRandomRecency');
    const rndAffinity = byId('panelRandomAffinity');
    const rndStrength = byId('panelRandomStrength');
    const rndLiked = byId('panelRandomLikedOnly');
    const rndStack = byId('panelRandomStackMode');
    rndType.addEventListener('change', () => this.changeRandom('type', rndType.value));
    rndDuration.addEventListener('change', () => this.changeRandom('duration', rndDuration.value));
    rndRecency.addEventListener('change', () => this.changeRandom('recency', rndRecency.value));
    rndAffinity.addEventListener('change', () => this.changeRandom('affinity', rndAffinity.value));
    rndStrength.addEventListener('input', () => {
      const value = clamp(Number(rndStrength.value) || 0, 0, 1);
      const label = byId('panelRandomStrengthValue');
      if (label) label.textContent = Math.round(value * 100) + '%';
    });
    rndStrength.addEventListener('change', () => this.changeRandom('strength', clamp(Number(rndStrength.value) || 0, 0, 1)));
    rndLiked.addEventListener('change', () => this.changeRandom('likedOnly', rndLiked.checked));
    rndStack.addEventListener('change', () => this.changeRandom('stackMode', rndStack.value));

    this.root.addEventListener('pointermove', () => this.showUi());
    this.root.addEventListener('pointerdown', () => this.showUi());
    this.root.addEventListener('mouseleave', () => this.scheduleHide());
    document.addEventListener('fullscreenchange', () => this.updateFullscreenUi());
  }

  configure({ settings, likes, blocks, stats, tags, itemTags, showBlocked }) {
    if (settings) this.settings = settings;
    if (likes) this.likes = likes;
    if (blocks) this.blocks = blocks;
    if (stats) this.stats = stats;
    if (Array.isArray(tags)) this.tags = tags;
    if (itemTags && typeof itemTags === 'object') this.itemTags = itemTags;
    this.showBlocked = !!showBlocked;
    this.imageDuration = clamp(Number(settings && settings.imageDuration) || 5, 1, 120);
    this.syncSettings();
    this.refreshFlags();
    if (this.item) {
      this.renderInfo();
      this.renderTags();
    }
  }

  syncSettings() {
    if (!this.settings) return;
    this.volume.value = String(clamp(Number(this.settings.volume) || 0, 0, 1));
    this.updateVolumeUI(Number(this.settings.volume) || 0);
    if (this.media && this.media.tagName === 'VIDEO') {
      this.media.volume = clamp(Number(this.settings.volume) || 0, 0, 1);
      this.media.muted = !!this.settings.muted;
    }
    const random = this.settings.random || {};
    const type = byId('panelRandomType');
    const duration = byId('panelRandomDuration');
    const recency = byId('panelRandomRecency');
    const affinity = byId('panelRandomAffinity');
    const strength = byId('panelRandomStrength');
    const liked = byId('panelRandomLikedOnly');
    const stack = byId('panelRandomStackMode');
    if (type) type.value = random.type || 'all';
    if (duration) duration.value = random.duration || 'any';
    if (recency) recency.value = random.recency || 'random';
    if (affinity) affinity.value = random.affinity || 'random';
    if (strength) strength.value = String(random.strength === undefined ? 0.55 : random.strength);
    if (liked) liked.checked = !!random.likedOnly;
    if (stack) stack.value = random.stackMode || 'group';
    const label = byId('panelRandomStrengthValue');
    if (label) label.textContent = Math.round((Number(random.strength) || 0) * 100) + '%';
    this.updateVolumeUI(Number(this.settings.volume) || 0);
  }

  open(items, startIndex, options = {}) {
    if (!Array.isArray(items) || !items.length) return;
    if (this.isOpen && this.item) this.recordSkip();
    this.items = items.slice();
    this.index = clamp(Number(startIndex) || 0, 0, this.items.length - 1);
    this.source = options.source || '播放列表';
    this.sourceLabel.textContent = this.source;
    this.isOpen = true;
    this.root.hidden = false;
    this.isPaused = false;
    this.closePanels();
    this.render();
    this.recordPlay();
    this.showUi();
    try { this.root.focus({ preventScroll: true }); } catch (err) { /* ignore */ }
  }

  close(reason = 'user') {
    if (!this.isOpen) return;
    if (reason === 'user') this.recordSkip();
    this.isOpen = false;
    this.pauseMedia();
    this.clearImageTimer();
    this.playToken += 1;
    this.stage.replaceChildren();
    this.backdrop.style.backgroundImage = '';
    this.root.hidden = true;
    this.root.classList.remove('ui-hidden');
    this.closePanels();
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    if (this.callbacks.onClose) this.callbacks.onClose();
  }

  render() {
    this.clearImageTimer();
    this.pauseMedia();
    this.stage.replaceChildren();
    this.errorBox.hidden = true;
    this.root.classList.remove('error');
    const item = this.items[this.index];
    this.item = item;
    if (this.callbacks.onItem) this.callbacks.onItem(item);
    this.itemCompleted = false;
    if (!item) { this.close('auto'); return; }
    this.imageElapsed = 0;
    this.isPaused = false;
    this.playToken += 1;
    const token = this.playToken;
    this.indexLabel.textContent = String(this.index + 1).padStart(2, '0') + ' / ' + String(this.items.length).padStart(2, '0');
    const poolCount = byId('playerPoolCount');
    if (poolCount) poolCount.textContent = '当前队列 ' + this.items.length + ' 项';
    this.titleLabel.textContent = item.name;
    this.refreshFlags();
    this.renderInfo();
    this.renderTags();
    this.renderBackdrop(item, token);
    this.progressFill.style.width = '0%';
    this.timeLabel.textContent = '0:00';
    this.durationLabel.textContent = item.kind === 'image' ? formatDuration(this.imageDuration) : (formatDuration(item.duration) || '0:00');

    if (item.kind === 'image') {
      const image = document.createElement('img');
      image.alt = item.name;
      image.decoding = 'async';
      image.src = mediaUrl(item);
      image.addEventListener('error', () => this.showError(item, '图片加载失败，文件可能已移动或格式不受支持。'));
      image.addEventListener('load', () => { if (token === this.playToken) this.scheduleHide(); });
      this.stage.append(image);
      this.media = image;
      this.updatePlayButton(true);
      const autoplay = !this.settings || this.settings.autoplay !== false;
      if (autoplay) this.startImageTimer();
      else { this.isPaused = true; this.updatePlayButton(false); }
    } else if (item.kind === 'video') {
      if (!canPlayHevc && isHevcItem(item)) {
        this.showError(item, '当前浏览器不支持 HEVC/H.265 解码，这个视频无法在这里播放。用 Microsoft Edge 打开 HolyPlayer 即可原样播放，不需要转换文件。', { edge: true });
        this.media = null;
        return;
      }
      if (item.playable === false) {
        const reason = item.playbackNote || '这种视频格式暂时无法在浏览器中直接播放。';
        const tail = /[。.!?]$/.test(reason) ? ' ' : '。';
        this.showError(item, reason + tail + '可以用系统播放器打开，或转换为 MP4 / WebM。');
        this.media = null;
        return;
      }
      const video = document.createElement('video');
      video.src = mediaUrl(item);
      video.playsInline = true;
      video.preload = 'metadata';
      video.volume = clamp(Number(this.settings && this.settings.volume) || 0, 0, 1);
      video.muted = !!(this.settings && this.settings.muted);
      video.playbackRate = Number(this.speed.value) || 1;
      this.media = video;
      this.stage.append(video);
      video.addEventListener('loadedmetadata', () => {
        if (token !== this.playToken) return;
        this.durationLabel.textContent = formatDuration(video.duration) || '0:00';
        this.updateProgress();
        if (this.callbacks.onMeta) this.callbacks.onMeta(item, { duration: video.duration, width: video.videoWidth, height: video.videoHeight });
      });
      video.addEventListener('timeupdate', () => { if (token === this.playToken) this.updateProgress(); });
      video.addEventListener('play', () => { if (token !== this.playToken) return; this.isPaused = false; this.updatePlayButton(true); this.scheduleHide(); });
      video.addEventListener('pause', () => { if (token !== this.playToken) return; this.isPaused = true; this.updatePlayButton(false); this.showUi(); });
      video.addEventListener('ended', () => { if (token === this.playToken) { this.itemCompleted = true; this.next('ended'); } });
      video.addEventListener('error', () => {
        if (token !== this.playToken) return;
        const codecNote = item.playbackNote
          || (item.videoCodec === 'hvc1' || item.videoCodec === 'hev1' ? 'HEVC/H.265 编码，当前浏览器缺少对应解码器。' : '')
          || (item.videoCodec === 'mp4v' ? 'MPEG-4 Part 2 编码，当前浏览器可能不支持。' : '');
        this.showError(item, '视频加载失败，文件可能已损坏或格式不受支持。' + (codecNote ? ' ' + codecNote : ''), { edge: isHevcItem(item) && !canPlayHevc });
      });
      const autoplay = !this.settings || this.settings.autoplay !== false;
      if (autoplay) {
        const promise = video.play();
        if (promise && promise.catch) promise.catch(() => { this.isPaused = true; this.updatePlayButton(false); });
      } else {
        this.isPaused = true;
        this.updatePlayButton(false);
      }
    }
  }

  renderBackdrop(item, token) {
    this.backdrop.style.backgroundImage = 'url("' + mediaUrl(item) + '")';
    if (item.kind !== 'video') return;
    getVideoPoster(item).then((url) => {
      if (url && token === this.playToken) this.backdrop.style.backgroundImage = 'url("' + url + '")';
    }).catch(() => {});
  }

  showError(item, message, options = {}) {
    this.clearImageTimer();
    this.pauseMedia();
    this.errorBox.hidden = false;
    if (this.edgeBtn) this.edgeBtn.hidden = !options.edge;
    this.errorText.textContent = message || '';
    this.progressFill.style.width = '0%';
    this.timeLabel.textContent = '0:00';
    this.durationLabel.textContent = '0:00';
    this.updatePlayButton(false);
  }

  pauseMedia() {
    if (this.media && this.media.tagName === 'VIDEO') {
      try { this.media.pause(); } catch (err) { /* ignore */ }
    }
  }

  resumeMedia() {
    if (!this.media) return;
    if (this.media.tagName === 'VIDEO') {
      const promise = this.media.play();
      if (promise && promise.catch) promise.catch(() => {});
    }
  }

  togglePlay() {
    const item = this.item;
    if (!item) return;
    if (this.errorBox && !this.errorBox.hidden) return;
    if (item.kind === 'image') {
      if (this.isPaused) {
        this.isPaused = false;
        this.startImageTimer(true);
        this.updatePlayButton(true);
        this.scheduleHide();
      } else {
        this.isPaused = true;
        this.clearImageTimer();
        this.updatePlayButton(false);
        this.showUi();
      }
      return;
    }
    if (!this.media || this.media.tagName !== 'VIDEO') return;
    if (this.media.paused) {
      const promise = this.media.play();
      if (promise && promise.catch) promise.catch(() => {});
    } else {
      this.media.pause();
    }
  }

  startImageTimer(resume = false) {
    this.clearImageTimer();
    const duration = clamp(Number(this.imageDuration) || 5, 1, 120);
    this.imageDuration = duration;
    if (!resume) this.imageElapsed = 0;
    this.imageStartedAt = performance.now() - this.imageElapsed * 1000;
    this.durationLabel.textContent = formatDuration(duration);
    this.updateImageProgress();
    this.imageTimer = setInterval(() => {
      if (this.isPaused) return;
      this.imageElapsed = (performance.now() - this.imageStartedAt) / 1000;
      if (this.imageElapsed >= duration) {
        this.imageElapsed = duration;
        this.updateImageProgress();
        this.itemCompleted = true;
        this.next('auto');
      } else {
        this.updateImageProgress();
      }
    }, 80);
  }

  clearImageTimer() {
    if (this.imageTimer) {
      clearInterval(this.imageTimer);
      this.imageTimer = 0;
    }
  }

  updateImageProgress() {
    if (!this.item || this.item.kind !== 'image') return;
    const duration = clamp(Number(this.imageDuration) || 5, 1, 120);
    const ratio = clamp(this.imageElapsed / duration, 0, 1);
    this.progressFill.style.width = (ratio * 100) + '%';
    this.timeLabel.textContent = formatDuration(this.imageElapsed) || '0:00';
    this.durationLabel.textContent = formatDuration(duration);
  }

  updateProgress() {
    if (!this.media || this.media.tagName !== 'VIDEO') { this.updateImageProgress(); return; }
    const duration = this.media.duration;
    if (Number.isFinite(duration) && duration > 0) {
      const ratio = clamp(this.media.currentTime / duration, 0, 1);
      this.progressFill.style.width = (ratio * 100) + '%';
      this.timeLabel.textContent = formatDuration(this.media.currentTime) || '0:00';
      this.durationLabel.textContent = formatDuration(duration);
    }
  }

  seekFromEvent(event) {
    const rect = this.progress.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    if (this.item && this.item.kind === 'image') {
      this.imageElapsed = ratio * this.imageDuration;
      this.imageStartedAt = performance.now() - this.imageElapsed * 1000;
      this.updateImageProgress();
      return;
    }
    if (this.media && this.media.tagName === 'VIDEO' && Number.isFinite(this.media.duration)) {
      this.media.currentTime = ratio * this.media.duration;
      this.updateProgress();
    }
  }

  recordPlay() {
    if (!this.item || !this.callbacks.onStat) return;
    this.callbacks.onStat(this.item, 'play');
  }

  recordSkip() {
    if (!this.isOpen || !this.item || this.itemCompleted || !this.callbacks.onStat) return;
    let watched = 0;
    let duration = 0;
    if (this.item.kind === 'image') {
      watched = this.imageElapsed;
      duration = this.imageDuration;
    } else if (this.media && this.media.tagName === 'VIDEO') {
      watched = Number(this.media.currentTime) || 0;
      duration = Number(this.media.duration) || 0;
    }
    if (duration > 0) {
      const limit = this.item.kind === 'image'
        ? duration * 0.6
        : Math.min(10, Math.max(2, duration * 0.75));
      if (watched >= limit) return;
    } else if (watched >= 5) {
      return;
    }
    this.callbacks.onStat(this.item, 'skip');
  }

  seekBy(delta) {
    if (!this.item) return;
    if (this.item.kind === 'image') {
      const duration = clamp(Number(this.imageDuration) || 5, 1, 120);
      this.imageElapsed = clamp(this.imageElapsed + delta, 0, Math.max(0, duration - 0.05));
      this.imageStartedAt = performance.now() - this.imageElapsed * 1000;
      this.updateImageProgress();
      this.showUi();
      return;
    }
    if (this.media && this.media.tagName === 'VIDEO' && Number.isFinite(this.media.duration) && this.media.duration > 0) {
      this.media.currentTime = clamp(this.media.currentTime + delta, 0, Math.max(0, this.media.duration - 0.05));
      this.updateProgress();
      this.showUi();
    }
  }

  adjustImageDuration(delta) {
    const current = clamp(Number(this.imageDuration) || 5, 1, 120);
    const next = clamp(current + delta, 1, 120);
    if (next === current) return;
    const onImage = this.item && this.item.kind === 'image';
    const ratio = onImage ? clamp(this.imageElapsed / current, 0, 1) : 0;
    if (this.callbacks.onSetting) this.callbacks.onSetting('imageDuration', next);
    this.imageDuration = next;
    if (onImage) {
      this.imageElapsed = ratio * next;
      this.imageStartedAt = performance.now() - this.imageElapsed * 1000;
      if (this.isPaused) this.updateImageProgress();
      else this.startImageTimer(true);
    }
    toast('图片停留 ' + next + ' 秒', { duration: 1800 });
  }

  next(reason = 'user') {
    if (!this.items.length) return;
    if (reason === 'user') this.recordSkip();
    this.index = (this.index + 1) % this.items.length;
    this.render();
    this.recordPlay();
    this.showUi();
  }

  prev() {
    if (!this.items.length) return;
    this.recordSkip();
    this.index = (this.index - 1 + this.items.length) % this.items.length;
    this.render();
    this.recordPlay();
    this.showUi();
  }

  setPlaylist(items, startIndex, source) {
    if (!Array.isArray(items) || !items.length) return;
    const previous = this.item;
    this.items = items.slice();
    this.index = clamp(Number(startIndex) || 0, 0, this.items.length - 1);
    if (source) { this.source = source; this.sourceLabel.textContent = source; }
    this.render();
    if (this.isOpen && this.item && this.item !== previous) this.recordPlay();
  }

  updatePlayButton(playing) {
    setIcon(this.playBtn, playing ? 'pause' : 'play');
    this.playBtn.title = playing ? '暂停 (空格)' : '播放 (空格)';
  }

  updateVolumeUI(value) {
    const muted = !!(this.settings && this.settings.muted) || value <= 0;
    setIcon(this.muteBtn, muted ? 'volume-x' : 'volume');
    this.muteBtn.classList.toggle('active', muted);
    this.volume.value = String(clamp(value, 0, 1));
  }

  toggleMute() {
    const muted = !(this.settings && this.settings.muted);
    if (this.settings) this.settings.muted = muted;
    if (this.media && this.media.tagName === 'VIDEO') this.media.muted = muted;
    this.updateVolumeUI(Number(this.settings && this.settings.volume) || 0);
    if (this.callbacks.onSetting) this.callbacks.onSetting('muted', muted);
  }

  toggleLike() {
    if (!this.item) return;
    if (this.callbacks.onLike) this.callbacks.onLike(this.item);
  }

  toggleBlock() {
    if (!this.item) return;
    if (this.callbacks.onBlock) this.callbacks.onBlock(this.item, this);
  }

  trash() {
    if (!this.item) return;
    if (this.callbacks.onTrash) this.callbacks.onTrash(this.item, this);
  }

  refreshFlags() {
    if (!this.item) return;
    const liked = !!(this.likes && this.likes[this.item.id]);
    const blocked = !!(this.blocks && this.blocks[this.item.id]);
    this.likeBtn.classList.toggle('liked', liked);
    this.likeBtn.title = liked ? '取消喜欢 (L)' : '喜欢 (L)';
    this.blockBtn.classList.toggle('blocked', blocked);
    this.blockBtn.title = blocked ? '取消屏蔽 (X)' : '屏蔽 (X)';
  }

  renderInfo() {
    const item = this.item;
    if (!item) return;
    byId('infoName').textContent = item.name;
    byId('infoPath').textContent = item.path;
    byId('infoType').textContent = item.kind === 'image' ? '图片 · ' + String(item.ext || '').toUpperCase() : '视频 · ' + String(item.ext || '').toUpperCase() + (item.playable === false ? '（不支持播放）' : '');
    byId('infoSize').textContent = item.width && item.height ? item.width + ' × ' + item.height : '未知';
    byId('infoDuration').textContent = item.kind === 'video' ? (formatDuration(item.duration) || '未知') : '图片';
    byId('infoBytes').textContent = formatBytes(item.size);
    const stat = (this.stats && this.stats[item.id]) || {};
    byId('infoStats').textContent = '播放 ' + (stat.plays || 0) + ' · 主动打开 ' + (stat.opens || 0) + ' · 跳过 ' + (stat.skips || 0);
    const tagLine = byId('infoTags');
    if (tagLine) {
      const assigned = [];
      const map = this.itemTags[item.id] || {};
      for (const tag of this.tags) {
        if (map[tag.id] === 'manual') assigned.push(tag.name);
        else if (map[tag.id] === 'weak') assigned.push(tag.name + '（弱）');
      }
      tagLine.textContent = assigned.length ? assigned.join('、') : (this.tags.length ? '未打标签' : '还没有创建标签');
    }
    byId('infoDate').textContent = formatDate(item.birthtimeMs || item.mtimeMs) + '（' + formatRelative(item.birthtimeMs || item.mtimeMs) + '）';
    const stack = this.callbacks.getStack ? this.callbacks.getStack(item) : null;
    byId('infoStack').textContent = stack ? (stack.label || '分组') + ' · ' + stack.itemIds.length + ' 项' : '独立媒体';
  }

  renderTags() {
    if (!this.tagList || !this.item) return;
    const item = this.item;
    const map = this.itemTags[item.id] || {};
    const suggestion = this.callbacks.getTagSuggestions ? this.callbacks.getTagSuggestions(item) : null;
    const suggestedIds = suggestion && suggestion.ids ? suggestion.ids : null;
    this.tagList.replaceChildren();
    for (const tag of this.tags) {
      const mode = map[tag.id] || '';
      const isSuggested = mode !== 'manual' && !!(suggestedIds && suggestedIds.has(tag.id));
      const isWeak = mode === 'weak' || isSuggested;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tag-chip' + ((mode || isSuggested) ? ' on' : '') + (isWeak ? ' weak' : '') + (isSuggested ? ' is-suggested' : '');
      button.style.setProperty('--tag-color', tag.color);
      button.title = mode === 'manual'
        ? '点击取消标签'
        : isSuggested
          ? '常与刚打的标签一起出现（临时建议，不保存）· 点击确认'
          : (mode === 'weak' ? '自动识别的弱标签，点击确认' : '给当前媒体打上标签');
      button.textContent = tag.name;
      if (isSuggested) {
        const mark = document.createElement('span');
        mark.className = 'tag-suggest-mark';
        mark.textContent = '建议';
        button.append(mark);
      }
      if (mode === 'manual') {
        const check = document.createElement('span');
        check.className = 'tag-check';
        check.textContent = '✓';
        button.append(check);
      }
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (this.callbacks.onTagToggle) this.callbacks.onTagToggle(item, tag, mode !== 'manual');
      });
      this.tagList.append(button);
    }
    if (this.tagEmpty) this.tagEmpty.hidden = this.tags.length > 0;
  }

  async quickAddTag(event) {
    if (event) { event.preventDefault(); event.stopPropagation(); }
    if (!this.tagQuickInput || !this.item) return;
    const name = this.tagQuickInput.value.trim();
    if (!name) { this.tagQuickInput.focus(); return; }
    if (!this.callbacks.onQuickTag) return;
    this.tagQuickInput.disabled = true;
    try {
      await this.callbacks.onQuickTag(this.item, name);
      this.tagQuickInput.value = '';
      if (this.tagQuickInput) this.tagQuickInput.focus({ preventScroll: true });
    } catch (err) {
      toast(err.message || '无法添加标签', { type: 'error' });
    } finally {
      if (this.tagQuickInput) this.tagQuickInput.disabled = false;
    }
  }

  togglePanel(name, force) {
    if (!name) return;
    const panels = { info: this.infoPanel, random: this.randomPanel, tags: this.tagPanel };
    const buttons = { info: this.infoBtn, random: this.randomBtn, tags: this.tagBtn };
    const panel = panels[name];
    if (!panel) return;
    const shouldOpen = force === undefined ? panel.hidden : !!force;
    if (shouldOpen) {
      if (this.callbacks.onPanel) this.callbacks.onPanel(name);
      this.closePanels();
      panel.hidden = false;
      if (buttons[name]) buttons[name].classList.add('active');
      this.showUi();
      if (name === 'info') this.renderInfo();
      if (name === 'random') this.syncSettings();
      if (name === 'tags') this.renderTags();
    } else {
      panel.hidden = true;
      if (buttons[name]) buttons[name].classList.remove('active');
      if (name === 'tags' && this.callbacks.onTagSessionEnd) this.callbacks.onTagSessionEnd();
      this.scheduleHide();
    }
  }

  closePanels() {
    const tagsWereOpen = !!(this.tagPanel && !this.tagPanel.hidden);
    this.infoPanel.hidden = true;
    this.randomPanel.hidden = true;
    if (this.tagPanel) this.tagPanel.hidden = true;
    if (tagsWereOpen && this.callbacks.onTagSessionEnd) this.callbacks.onTagSessionEnd();
    this.infoBtn.classList.remove('active');
    this.randomBtn.classList.remove('active');
    if (this.tagBtn) this.tagBtn.classList.remove('active');
  }

  changeRandom(key, value) {
    if (this.callbacks.onRandomChange) this.callbacks.onRandomChange(key, value);
  }

  showUi() {
    this.root.classList.remove('ui-hidden');
    this.scheduleHide();
  }

  scheduleHide() {
    clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      if (!this.isOpen || this.isPaused) return;
      if (!this.infoPanel.hidden || !this.randomPanel.hidden || (this.tagPanel && !this.tagPanel.hidden)) return;
      if (this.errorBox && !this.errorBox.hidden) return;
      this.root.classList.add('ui-hidden');
    }, 2800);
  }

  toggleFullscreen() {
    if (!document.fullscreenElement) {
      this.root.requestFullscreen().catch(() => toast('当前环境不允许全屏'));
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }

  updateFullscreenUi() {
    const active = !!document.fullscreenElement;
    this.playerFullscreenBtns.forEach((button) => {
      if (!button) return;
      setIcon(button, active ? 'fullscreen-exit' : 'fullscreen');
      button.title = active ? '退出全屏 (F)' : '全屏 (F)';
    });
  }

  handleKey(event) {
    if (!this.isOpen) return false;
    if (event.target && (event.target.tagName === 'INPUT' || event.target.tagName === 'SELECT' || event.target.tagName === 'TEXTAREA')) return false;
    const key = event.key;
    if (key === 'Escape') {
      if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return true; }
      if (!this.infoPanel.hidden || !this.randomPanel.hidden || (this.tagPanel && !this.tagPanel.hidden)) { this.closePanels(); return true; }
      this.close(); return true;
    }
    if (key === ' ' || key === 'k' || key === 'K') { event.preventDefault(); this.togglePlay(); return true; }
    if (key === 'ArrowRight') { event.preventDefault(); this.seekBy(event.shiftKey ? 15 : 5); return true; }
    if (key === 'ArrowLeft') { event.preventDefault(); this.seekBy(event.shiftKey ? -15 : -5); return true; }
    if (key === 'PageDown' || key === 'n' || key === 'N') { event.preventDefault(); this.next(); return true; }
    if (key === 'PageUp' || key === 'p' || key === 'P') { event.preventDefault(); this.prev(); return true; }
    if (key === 'ArrowUp' || key === ']' || key === '+' || key === '=') { event.preventDefault(); this.adjustImageDuration(1); return true; }
    if (key === 'ArrowDown' || key === '[' || key === '-' || key === '_') { event.preventDefault(); this.adjustImageDuration(-1); return true; }
    if (key === '?') { toast('← → 快退/快进 5 秒 · Shift 15 秒 · PageUp/PageDown 上下一个 · +/- 图片停留 · T 标签 · S 找相似', { duration: 4200 }); return true; }
    if (key === 's' || key === 'S') { if (this.item && this.callbacks.onSimilar) this.callbacks.onSimilar(this.item); return true; }
    if (key === 'l' || key === 'L') { this.toggleLike(); return true; }
    if (key === 'x' || key === 'X') { this.toggleBlock(); return true; }
    if (key === 'm' || key === 'M') { this.toggleMute(); return true; }
    if (key === 'i' || key === 'I') { this.togglePanel('info'); return true; }
    if (key === 'r' || key === 'R') { this.togglePanel('random'); return true; }
    if (key === 't' || key === 'T') { this.togglePanel('tags'); return true; }
    if (key === 'f' || key === 'F') { this.toggleFullscreen(); return true; }
    return false;
  }
}