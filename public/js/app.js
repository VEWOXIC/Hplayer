import {
  $, $$, el, icon, clamp, debounce, api, formatBytes, formatDate, formatDuration,
  formatDurationShort, formatRelative, baseName, isTypingTarget, mediaUrl, setTheme, toast,
  canPlayHevc, isHevcItem
} from './core.js';
import { Player } from './player.js';
import { getThumb, clearThumbCache } from './thumbs.js';

const DEFAULT_SETTINGS = {
  imageDuration: 5,
  hoverDelay: 260,
  autoplay: true,
  muted: false,
  volume: 0.75,
  speed: 1,
  gridSize: 'medium',
  gridLayout: 'grid',
  theme: 'dark',
  watchFolder: true,
  showBlocked: false,
  privacyMode: false,
  backgroundMode: true,
  random: {
    type: 'all',
    duration: 'any',
    recency: 'random',
    affinity: 'random',
    strength: 0.55,
    likedOnly: false,
    stackMode: 'group'
  },
  ai: {
    enabled: false,
    model: 'siglip2-so400m-patch14-224',
    indexImages: true,
    indexVideos: true
  }
};

const TYPE_LABELS = { image: '只看图片', video: '只看视频', all: '图片 + 视频' };
const DURATION_LABELS = { any: '不限时长', short: '15 秒以内', medium: '15 秒 – 1 分钟', long: '1 – 5 分钟', verylong: '5 分钟以上' };
const RECENCY_LABELS = { random: '完全随机', newer: '更新优先', older: '更旧优先' };
const AFFINITY_LABELS = { random: '不参考观看统计', favorite: '常看的优先', rare: '少看的优先', skipped: '常跳过的优先', avoidskipped: '避开常跳过的' };
const DURATION_RANGES = { short: [0, 15], medium: [15, 60], long: [60, 300], verylong: [300, Infinity] };
const COMPAT_DISMISS_KEY = 'hplayer.hevc-banner-dismissed';
const TAG_COLORS = ['#7c9cff', '#f0b45a', '#6ee7b7', '#f472b6', '#c084fc', '#fb7185', '#60a5fa', '#facc15'];
const TAG_FILTER_KEY = 'holyplayer.tag-filter';
const BLOCK_TAG_ID = '__blocked';
const BLOCK_TAG = { id: BLOCK_TAG_ID, name: '已屏蔽', color: '#ef5b72', system: true };

const state = {
  version: '0.1',
  ready: false,
  root: null,
  sources: [],
  library: null,
  itemMap: new Map(),
  stackMap: new Map(),
  likes: {},
  blocks: {},
  mediaStats: {},
  tags: [],
  itemTags: {},
  trash: [],
  tagFilterIds: [],
  tagFilterMode: 'or',
  tagColor: TAG_COLORS[0],
  tagColorCustom: false,
  featureJob: null,
  settings: JSON.parse(JSON.stringify(DEFAULT_SETTINGS)),
  recentRoots: [],
  query: '',
  type: 'all',
  sort: 'newest',
  entries: [],
  rendered: 0,
  selected: new Set(),
  selectMode: false,
  scanning: false,
  selfScan: false,
  lastLibraryAt: 0,
  lastSelfScanDone: 0,
  lastPlayedId: '',
  watchActive: false,
  scanTimer: 0,
  watcherTimer: 0,
  currentStackEntry: null,
  drag: null,
  dragDropped: false,
  groupBusy: false,
  sourceBusy: false,
  mergeJob: null,
  mergeTimer: 0,
  importResolve: null,
  importJob: null,
  importQueue: [],
  importTimer: 0,
  importPollBusy: false,
  importNotified: false,
  localImportMode: 'link',
  localImportFiles: [],
  localImportGroups: [],
  localImportSelected: new Set(),
  localImportBusy: false,
  metaQueue: new Map(),
  metaTimer: 0,
  aiStatus: null,
  aiWarming: false,
  aiWarmedAt: 0,
  aiModelStatusTimer: 0,
  aiInstalling: false,
  aiInstallTimer: 0,
  aiJob: null,
  aiPollTimer: 0,
  aiTagContext: null,
  aiTagPreview: null,
  aiTagVisualWeight: null,
  aiTagToken: 0,
  aiTagTimer: 0,
  aiSearchItems: [],
  aiSearchQuery: '',
  aiMapData: null,
  aiMapStamp: 0,
  aiMapSelected: null,
  mapScope: 'all',
  mapMode: '2d',
  mapScale: 1,
  mapPanX: 0,
  mapPanY: 0,
  mapHoverId: null,
  mapLoading: false,
  mapLoading3d: false,
  aiMapData3d: null,
  mapSearch: null,
  mapSearchPending: '',
  mapYaw: -0.52,
  mapPitch: 0.26,
  semantic: {
    active: false,
    loading: false,
    query: '',
    rows: [],
    all: new Map(),
    scanned: 0,
    total: 0,
    topScore: 0,
    cutoff: 0,
    threshold: 0.6,
    error: '',
    token: 0
  }
};

const els = {};
let thumbObserver = null;
let sentinelObserver = null;
let stackDialog = null;
let dragCloseHandler = null;
let stackRefs = null;
let stackPopover = null;
let stackPopoverRefs = null;
let stackPopoverEntry = null;
let stackPopoverSourceCard = null;
let stackPopoverPinned = false;
let stackPopoverLayout = null;
let stackPopoverTimer = 0;
let stackPopoverCloseTimer = 0;
let stackPopoverHideTimer = 0;
let dragHint = null;
let sse = null;
let searchTimer = 0;
let semanticStreamController = null;
let semanticRenderTimer = 0;
let searchSuggestState = { open: false, query: '', rows: [], active: -1 };
const SEMANTIC_MAX_CANDIDATES = 600;
const SEMANTIC_THRESHOLD_KEY = 'hplayer.semantic-threshold';
let tagPopover = null;
let tagPopoverList = null;
let tagPopoverEntry = null;
let tagPopoverCard = null;
let tagPopoverDialog = null;
let tagPopoverTimer = 0;
let tagPopoverCloseTimer = 0;
let tagPopoverContext = 'card';
let tagPopoverSide = 'auto';
let tagDockExpanded = false;
let tagDockInputActive = false;
// Transient, per-tagging-session suggestions. Never written to state or the API.
let tagSuggestionSession = null;
// Media touched by manual tagging in the current session. When the session ends
// we clear their weak tags but keep every manual tag.
let tagSessionTouched = new Set();
let hoverStage = null;
let hoverStageCard = null;
let hoverStageHideTimer = 0;
let hoverStageExitTimer = 0;
let hoverStageWatchTimer = 0;
let tagDockWatchTimer = 0;
let suppressHoverPreview = false;
let hoverSuppressArmed = false;
const mapDrag = { active: false, moved: false, startX: 0, startY: 0, panX: 0, panY: 0, pointerId: null };
let mapHoverRaf = 0;
let mapThumbRaf = 0;
let map3dFit = 1;
let map3dFitKey = '';
const mapThumbCache = new Map();
const mapThumbQueue = [];
let mapThumbLoading = 0;
let mapPreviewTimer = 0;
let mapPreviewHideTimer = 0;
let mapPreviewExpandTimer = 0;
let mapPreviewItem = null;
let mapPreviewHit = null;
let hoverStageItem = null;
let similarRequestToken = 0;
const activeTasks = new Map();
let cardMenuEntry = null;
let taskCenterOpen = false;
let similarDrawerHome = null;
let cardDetail = null;
let cardDetailEntry = null;

const player = new Player({
  onSetting: (key, value) => setSetting(key, value, { quiet: true }),
  onLike: (item) => toggleLike(item),
  onBlock: (item) => toggleBlock(item),
  onTrash: (item) => trashFromPlayer(item),
  onReveal: (item) => revealItem(item),
  onOpenExternal: (item) => openExternal(item),
  onClose: () => {
    clearTagSuggestionSession();
    if (tagPopoverContext === 'player') closeTagPopover(0);
    closeSimilarDrawer();
    updateStatus();
  },
  onTagSessionEnd: () => clearTagSuggestionSession(),
  getTagSuggestions: (item) => {
    const session = tagSuggestionSessionFor({ items: [item] });
    return session ? { ids: new Set(session.counts.keys()) } : null;
  },
  onPanel: () => {
    if (tagPopoverContext === 'player') closeTagPopover(0);
  },
  onItem: (item) => {
    clearTagSuggestionSession();
    if (els.similarDrawer && !els.similarDrawer.hidden) closeSimilarDrawer();
    if (!item || !tagPopover || tagPopover.hidden || tagPopoverContext !== 'player') return;
    tagPopoverEntry = { items: [item] };
    renderTagDock(tagPopoverEntry, tagDockExpanded);
    requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
  },
  onRandomChange: (key, value) => setSetting('random.' + key, value, { quiet: true }),
  onShuffle: () => shufflePlay(),
  getStack: (item) => (item && item.stackId ? state.stackMap.get(item.stackId) : null),
  onMeta: (item, meta) => handleVideoMeta(item, meta),
  onStat: (item, event) => recordStat(item, event),
  onOpenEdge: () => openInEdge(),
  onTagToggle: (item, tag, value) => toggleTagForItems([item], tag, value),
  onQuickTag: async (item, name) => {
    await quickAddTag(name, { items: [item] });
    if (player.isOpen && player.item && player.item.id === item.id) player.renderTags();
  },
  onTags: () => player.renderTags(),
  onManageTags: () => { player.closePanels(); openTagsDialog(); },
  onSimilar: (item) => findSimilar(item)
});

// 桌面壳关闭窗口收进托盘时调用：连图片轮播也一起停住，恢复窗口后保持暂停。
window.__holyPlayerPause = () => {
  if (!player || !player.isOpen) return false;
  if (player.item && player.item.kind === 'image') {
    if (!player.isPaused) player.togglePlay();
  } else {
    player.pauseMedia();
  }
  return true;
};

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object') return base;
  const out = Array.isArray(base) ? base.slice() : { ...(base || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) out[key] = deepMerge(out[key] || {}, value);
    else out[key] = value;
  }
  return out;
}

function setDeep(target, path, value) {
  const parts = String(path).split('.');
  let current = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i];
    if (!current[key] || typeof current[key] !== 'object') current[key] = {};
    current = current[key];
  }
  current[parts[parts.length - 1]] = value;
}

function pathToObject(path, value) {
  const out = {};
  setDeep(out, path, value);
  return out;
}

function cacheEls() {
  [
    'main', 'welcome', 'emptyState', 'emptyTitle', 'emptyText', 'grid', 'gridSentinel', 'loadingMore',
    'welcomePickBtn', 'welcomePathBtn', 'emptyPickBtn', 'emptyRefreshBtn', 'folderBtn', 'folderLabel',
    'searchInput', 'searchAiBtn', 'searchSuggest', 'semanticBar', 'semanticTitle', 'semanticMeta', 'semanticRetryBtn',
    'semanticClearBtn', 'semanticThresholdWrap', 'semanticThreshold', 'semanticThresholdValue', 'emptySemanticClearBtn', 'randomBtn', 'organizeBtn', 'settingsBtn', 'showBlockedBtn', 'privacyBtn',
    'typeChips', 'sortSelect',
    'densityButtons', 'layoutButtons', 'settingGridLayout', 'statText', 'scanStatus', 'watchStatus', 'versionLabel', 'selectionBar',
    'aiModelStatus', 'aiModelLabel', 'aiModelIconUse',
    'selectionCount', 'mergeBtn', 'clearSelectionBtn', 'folderDialog', 'folderPathInput', 'browseFolderBtn',
    'scanFolderBtn', 'recentFolders', 'sourcesDialog', 'sourceList', 'addSourceBtn', 'rescanSourcesBtn',
    'mergeSourceSelect', 'mergeTargetSelect', 'mergeSourcesBtn', 'mergeProgress', 'sourcesImportBtn',
    'leftDockBtn', 'rightDockBtn',
    'importBtn', 'importDialog', 'importDialogTitle', 'importUrlInput', 'importSourceSelect', 'importStack', 'importDedupe', 'importResolveBtn',
    'importPreview', 'importProgress', 'importBarFill', 'importProgressText', 'importQueue', 'importQueueCount', 'importQueueList', 'importCancelBtn', 'importStartBtn',
    'importLinkPane', 'importLocalPane', 'sourcesLocalBtn', 'localPickBtn', 'localPickSummary', 'localSourceSelect',
    'localNotice', 'localGroups', 'localFilesToolbar', 'localSelectAll', 'localGroupBtn', 'localUngroupBtn',
    'localFileList', 'localFootHint', 'localClearBtn', 'localStartBtn', 'localRemoveSource',
    'settingsDialog',
    'settingImageDuration', 'settingHoverDelay', 'settingVolume', 'settingAutoplay',
    'randomType', 'randomDuration', 'randomRecency', 'randomAffinity', 'randomStrength', 'randomStrengthValue',
    'randomLikedOnly', 'randomStackMode', 'settingGridSize', 'settingTheme', 'settingWatchFolder',
    'settingShowBlocked', 'settingPrivacy', 'settingBackgroundMode', 'resetGroupsBtn', 'resetStateBtn', 'resetStatsBtn', 'clearThumbsBtn', 'resetAllBtn',
    'cardDetailPopover', 'cardDetailTitle', 'cardDetailBody', 'cardDetailClose', 'cardDetailReveal',
    'compatBanner', 'compatBannerText', 'compatEdgeBtn', 'compatDismissBtn',
    'tagsBtn', 'tagFilterBtn', 'tagFilterHint', 'tagFilterMode', 'tagFilterChips', 'tagFilterAllBtn', 'tagFilterNoneBtn', 'clearTagFilterBtn',
    'manageTagsBtn', 'tagPopover', 'tagPopoverList',
    'tagsDialog', 'newTagName', 'tagColorRow', 'createTagBtn', 'tagList', 'tagFeatureCount',
    'autoTagBtn', 'clearWeakBtn', 'tagProgress', 'tagBarFill', 'tagProgressText', 'stopTagIndexBtn',
    'extensionDialog', 'extensionPath', 'copyExtensionPath', 'installEdgeExtBtn', 'installChromeExtBtn',
    'extensionInstallBtn',
    'aiBtn', 'aiDialog', 'aiStatusDot', 'aiStatusTitle', 'aiStatusText', 'aiEnableBtn', 'aiInstallBtn',
    'aiInstallLog', 'aiIndexCount', 'aiIndexBtn', 'aiReindexBtn', 'aiCancelIndexBtn', 'aiProgress', 'aiBarFill',
    'aiProgressText', 'aiSearchInput', 'aiSearchBtn', 'aiSearchResults', 'aiMapBtn',
    'aiDupBtn', 'aiDupStatus', 'aiDupResults',
    'aiTagDialog', 'aiTagTitle', 'aiTagStats', 'aiTagHist', 'aiTagThreshold', 'aiTagThresholdValue',
    'aiTagWeight', 'aiTagWeightValue', 'aiTagWeightHint', 'aiTagAbove', 'aiTagPreviewList', 'aiTagApplyBtn',
    'mapView', 'mapMeta', 'mapHint', 'mapScope', 'mapReloadBtn', 'mapPlayBtn', 'mapStage', 'mapCanvas',
    'mapTip', 'mapTipImg', 'mapTipName', 'mapTipMeta', 'mapEmpty', 'mapEmptyTitle', 'mapEmptyText', 'mapEmptyBtn',
    'mapClusterCount', 'mapClusterList', 'mapZoomHint', 'mapPlayLabel',
    'mapSearchForm', 'mapSearchInput', 'mapMode', 'mapPreview', 'mapPreviewMedia', 'mapPreviewName', 'mapPreviewBadge',
    'mapSearchResults', 'mapResultsTitle', 'mapResultsMeta', 'mapResultsList', 'mapResultsClose',
    'playerSimilarBtn', 'similarDrawer', 'similarMeta', 'similarList', 'similarEmpty', 'similarCloseBtn',
    'settingAiEnabled', 'settingAiStatus', 'aiManageBtn',
    'trashBtn', 'trashCount', 'trashDialog', 'trashMeta', 'trashList', 'trashEmpty',
    'trashFootHint', 'trashRestoreAllBtn', 'trashEmptyBtn',
    'taskCenterBtn', 'taskCenterLabel', 'taskCenterCount', 'taskCenterPanel',
    'taskCenterList', 'taskCenterEmpty', 'taskCenterClose', 'cardMenu'
  ].forEach((id) => { els[id] = document.getElementById(id); });
}

function bindUi() {
  els.folderBtn.addEventListener('click', () => openSourcesDialog());
  els.welcomePickBtn.addEventListener('click', () => pickAndAddSource());
  els.welcomePathBtn.addEventListener('click', () => openFolderDialog());
  els.emptyPickBtn.addEventListener('click', () => pickAndAddSource());
  els.emptyRefreshBtn.addEventListener('click', () => rescanSources());
  els.emptySemanticClearBtn.addEventListener('click', () => clearSemanticSearch({ clearInput: true }));
  els.searchAiBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    runSemanticSearch();
  });
  els.semanticClearBtn.addEventListener('click', () => clearSemanticSearch({ clearInput: true }));
  els.semanticRetryBtn.addEventListener('click', () => runSemanticSearch(state.semantic.query || els.searchInput.value));
  els.browseFolderBtn.addEventListener('click', () => chooseFolderPath());
  els.scanFolderBtn.addEventListener('click', () => {
    const value = els.folderPathInput.value.trim();
    if (!value) { els.folderPathInput.focus(); return; }
    addSource(value);
  });
  els.folderPathInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); els.scanFolderBtn.click(); }
  });
  els.recentFolders.addEventListener('click', (event) => {
    const button = event.target.closest('[data-path]');
    if (!button) return;
    els.folderPathInput.value = button.getAttribute('data-path');
    addSource(button.getAttribute('data-path'));
  });

  els.randomBtn.addEventListener('click', () => shufflePlay());
  els.importBtn.addEventListener('click', () => openImportDialog());
  els.importResolveBtn.addEventListener('click', () => resolveImport());
  els.importStartBtn.addEventListener('click', () => startImport());
  els.importCancelBtn.addEventListener('click', () => cancelImport());
  if (els.importDedupe) els.importDedupe.addEventListener('change', () => setSetting('dedupeOnImport', els.importDedupe.checked, { quiet: true }));
  for (const button of $$('[data-import-mode]')) {
    button.addEventListener('click', () => setImportMode(button.getAttribute('data-import-mode')));
  }
  els.localPickBtn.addEventListener('click', () => pickLocalFiles());
  els.localStartBtn.addEventListener('click', () => startLocalImport());
  els.localClearBtn.addEventListener('click', () => clearLocalImport());
  els.localSelectAll.addEventListener('change', () => toggleLocalSelectAll(els.localSelectAll.checked));
  els.localGroupBtn.addEventListener('click', () => groupSelectedLocalFiles());
  els.localUngroupBtn.addEventListener('click', () => ungroupSelectedLocalFiles());
  els.localSourceSelect.addEventListener('change', () => {
    if (els.localSourceSelect.value) localStorage.setItem('hplayer.import-source', els.localSourceSelect.value);
    renderLocalImportFiles();
  });
  els.localFileList.addEventListener('change', (event) => {
    const input = event.target.closest('[data-local-path]');
    if (!input) return;
    const path = input.getAttribute('data-local-path');
    if (input.checked) state.localImportSelected.add(path);
    else state.localImportSelected.delete(path);
    syncLocalSelectionUi();
  });
  els.localGroups.addEventListener('click', (event) => {
    const toggle = event.target.closest('[data-local-group-toggle]');
    if (toggle) {
      const group = state.localImportGroups.find((entry) => entry.id === toggle.getAttribute('data-local-group-toggle'));
      if (group) {
        group.enabled = !group.enabled;
        renderLocalImportFiles();
      }
      return;
    }
    const remove = event.target.closest('[data-local-group-remove]');
    if (!remove) return;
    const id = remove.getAttribute('data-local-group-remove');
    state.localImportGroups = state.localImportGroups.filter((entry) => entry.id !== id);
    renderLocalImportFiles();
  });
  els.importDialog.addEventListener('click', (event) => {
    if (event.target === els.importDialog) els.importDialog.close();
  });
  els.importUrlInput.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      resolveImport();
    }
  });
  els.organizeBtn.addEventListener('click', () => toggleSelectMode());
  els.settingsBtn.addEventListener('click', () => openSettings());
  els.showBlockedBtn.addEventListener('click', () => setSetting('showBlocked', !state.settings.showBlocked));
  els.privacyBtn.addEventListener('click', () => setSetting('privacyMode', !state.settings.privacyMode));
  els.tagsBtn.addEventListener('click', () => openTagsDialog());
  els.trashBtn.addEventListener('click', () => openTrashDialog());
  els.trashRestoreAllBtn.addEventListener('click', () => restoreTrash(state.trash.map((entry) => entry.id)));
  els.trashEmptyBtn.addEventListener('click', () => emptyTrash());
  els.taskCenterBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleTaskCenter();
  });
  els.taskCenterClose.addEventListener('click', () => closeTaskCenter());
  els.taskCenterPanel.addEventListener('click', (event) => event.stopPropagation());
  els.cardMenu.addEventListener('click', (event) => {
    const button = event.target.closest('[data-menu]');
    if (!button) return;
    handleCardMenu(button.dataset.menu);
  });
  document.addEventListener('pointerdown', (event) => {
    if (!els.cardMenu.hidden && !els.cardMenu.contains(event.target)) hideCardMenu();
    if (!els.taskCenterPanel.hidden
      && !els.taskCenterPanel.contains(event.target)
      && !els.taskCenterBtn.contains(event.target)) closeTaskCenter();
  });
  window.addEventListener('blur', hideCardMenu);
  window.addEventListener('resize', hideCardMenu);
  els.main.addEventListener('scroll', hideCardMenu, { passive: true });
  els.aiBtn.addEventListener('click', () => openAiDialog());
  if (els.similarCloseBtn) els.similarCloseBtn.addEventListener('click', () => closeSimilarDrawer());
  document.addEventListener('fullscreenchange', placeSimilarDrawer);
  els.aiEnableBtn.addEventListener('click', () => toggleAiEnabled(true));
  els.aiInstallBtn.addEventListener('click', () => installAi());
  els.aiIndexBtn.addEventListener('click', () => startAiIndex(false));
  els.aiReindexBtn.addEventListener('click', () => startAiIndex(true));
  els.aiCancelIndexBtn.addEventListener('click', () => cancelAiIndex());
  els.aiSearchBtn.addEventListener('click', () => runAiSearch());
  els.aiSearchInput.addEventListener('focus', () => warmAiText());
  els.aiSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); runAiSearch(); }
  });
  els.aiMapBtn.addEventListener('click', () => { if (els.aiDialog && els.aiDialog.open) els.aiDialog.close(); openMapTab(); });
  if (els.aiDupBtn) els.aiDupBtn.addEventListener('click', () => runAiDuplicates());
  els.aiTagThreshold.addEventListener('input', () => scheduleAiTagPreview());
  els.aiTagWeight.addEventListener('input', () => {
    state.aiTagVisualWeight = clamp(Number(els.aiTagWeight.value) / 100, 0, 1);
    els.aiTagWeightValue.textContent = Math.round(state.aiTagVisualWeight * 100) + '%';
    clearTimeout(state.aiTagTimer);
    state.aiTagTimer = setTimeout(() => loadAiTagPreview(null), 260);
  });
  els.aiTagApplyBtn.addEventListener('click', () => applyAiTag());
  if (els.mapReloadBtn) els.mapReloadBtn.addEventListener('click', () => reloadMap(true));
  if (els.mapPlayBtn) els.mapPlayBtn.addEventListener('click', () => playMapCluster());
  if (els.mapScope) els.mapScope.addEventListener('click', (event) => {
    const button = event.target.closest('[data-map-scope]');
    if (!button) return;
    setMapScope(button.getAttribute('data-map-scope'));
  });
  if (els.mapMode) els.mapMode.addEventListener('click', (event) => {
    const button = event.target.closest('[data-map-mode]');
    if (!button) return;
    setMapMode(button.getAttribute('data-map-mode'));
  });
  if (els.mapSearchForm) els.mapSearchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    runMapSearch(els.mapSearchInput.value);
  });
  if (els.mapResultsClose) els.mapResultsClose.addEventListener('click', () => clearMapSearch());
  if (els.mapSearchResults) els.mapSearchResults.addEventListener('click', (event) => {
    const card = event.target.closest('[data-map-result]');
    if (!card) return;
    const item = state.itemMap.get(card.getAttribute('data-map-result'));
    if (item) openMapResult(item);
  });
  if (els.mapPreview) {
    els.mapPreview.addEventListener('mouseenter', () => clearTimeout(mapPreviewHideTimer));
    els.mapPreview.addEventListener('mouseleave', () => scheduleMapPreviewHide());
    els.mapPreview.addEventListener('click', () => {
      if (mapPreviewItem) openMapItem(mapPreviewItem);
    });
  }
  if (els.mapCanvas) {
    els.mapCanvas.addEventListener('pointermove', handleMapPointerMove);
    els.mapCanvas.addEventListener('pointerdown', handleMapPointerDown);
    els.mapCanvas.addEventListener('pointerup', handleMapPointerUp);
    els.mapCanvas.addEventListener('pointercancel', () => { mapDrag.active = false; mapDrag.moved = false; els.mapCanvas.classList.remove('is-dragging'); hideMapTip(); });
    els.mapCanvas.addEventListener('pointerleave', () => { if (!mapDrag.active) { hideMapTip(); scheduleMapPreviewHide(); } });
    els.mapCanvas.addEventListener('dblclick', () => resetMapView());
    els.mapCanvas.addEventListener('wheel', handleMapWheel, { passive: false });
  }
  els.settingAiEnabled.addEventListener('change', () => toggleAiEnabled(els.settingAiEnabled.checked));
  els.aiManageBtn.addEventListener('click', () => { if (els.settingsDialog.open) els.settingsDialog.close(); openAiDialog(); });
  els.tagFilterBtn.addEventListener('click', () => openTagFilterSidebar());
  els.clearTagFilterBtn.addEventListener('click', () => clearTagFilter());
  els.tagFilterAllBtn.addEventListener('click', () => selectAllTagFilter());
  els.tagFilterNoneBtn.addEventListener('click', () => clearTagFilter());
  els.tagFilterMode.addEventListener('click', (event) => {
    const button = event.target.closest('[data-filter-mode]');
    if (!button) return;
    setTagFilterMode(button.getAttribute('data-filter-mode'));
  });
  els.tagFilterChips.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tag-id]');
    if (!button) return;
    toggleTagFilter(button.getAttribute('data-tag-id'));
  });
  els.leftDockBtn.addEventListener('click', () => {
    if (els.sourcesDialog.open) { els.sourcesDialog.close(); return; }
    if (els.importDialog.open) { els.importDialog.close(); return; }
    openSourcesDialog();
  });
  els.rightDockBtn.addEventListener('click', () => {
    if (els.tagsDialog.open) { els.tagsDialog.close(); return; }
    if (els.aiDialog.open) { els.aiDialog.close(); return; }
    openTagsDialog();
  });
  els.sourcesImportBtn.addEventListener('click', () => openImportDialog('link'));
  els.sourcesLocalBtn.addEventListener('click', () => openImportDialog('local'));
  for (const button of $$('[data-left-tab]')) {
    button.addEventListener('click', () => openLeftSidebarTab(button.getAttribute('data-left-tab')));
  }
  for (const button of $$('[data-right-tab]')) {
    button.addEventListener('click', () => openRightSidebarTab(button.getAttribute('data-right-tab')));
  }
  els.manageTagsBtn.addEventListener('click', () => openTagsDialog());
  els.tagPopover.addEventListener('mouseenter', () => {
    clearTimeout(tagPopoverCloseTimer);
    clearTimeout(stackPopoverCloseTimer);
    clearTimeout(hoverStageExitTimer);
    if (!tagDockExpanded && tagPopoverEntry) {
      tagDockExpanded = true;
      renderTagDock(tagPopoverEntry, true);
      requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
    }
  });
  // The dock lives outside the preview overlay. Wheel-scrolling its list must
  // not bubble to the page underneath (which closes the preview) or steal the
  // hover state from the dock itself.
  els.tagPopover.addEventListener('wheel', (event) => {
    event.stopPropagation();
    clearTimeout(tagPopoverCloseTimer);
    clearTimeout(stackPopoverCloseTimer);
  }, { passive: true });
  els.tagPopover.addEventListener('mouseleave', () => {
    if (tagDockInputActive) return;
    if (tagPopoverContext === 'stage') {
      scheduleCloseTagPopover(180);
      const stage = hoverStage;
      if (stage && !stage.matches(':hover')) {
        clearTimeout(hoverStageExitTimer);
        hoverStageExitTimer = setTimeout(() => {
          if (tagPopover && tagPopover.matches(':hover')) return;
          if (hoverStageCard) stopHoverPreview(hoverStageCard);
        }, 220);
      }
      return;
    }
    if (tagPopoverContext === 'player') {
      scheduleCloseTagPopover(180);
      return;
    }
    scheduleCloseTagPopover();
    const card = tagPopoverCard;
    if (card) setTimeout(() => { if (tagPopoverCard === card && !card.matches(':hover')) stopHoverPreview(card); }, 80);
  });
  document.addEventListener('pointerdown', (event) => {
    if (!tagPopover || tagPopover.hidden) return;
    if (tagPopover.contains(event.target)) return;
    if (tagPopoverCard && tagPopoverCard.contains(event.target)) return;
    closeTagPopover(0);
  });
  // In the full player, the left screen edge is the quick-tag handle. There is
  // deliberately no extra button: the dock appears while the pointer is there.
  const playerTagEdge = document.getElementById('playerTagEdge');
  if (playerTagEdge) {
    playerTagEdge.addEventListener('mouseenter', () => {
      if (!player.isOpen || !player.item) return;
      if (tagPopoverContext === 'player' && tagPopover && !tagPopover.hidden && tagPopoverEntry && tagPopoverEntry.items && tagPopoverEntry.items[0] === player.item) return;
      openTagPopoverFor(playerTagEdge, { items: [player.item] }, { context: 'player', side: 'right' });
    });
    playerTagEdge.addEventListener('mouseleave', () => {
      if (tagPopoverContext === 'player') scheduleCloseTagPopover(180);
    });
  }
  els.createTagBtn.addEventListener('click', () => createTag());
  els.newTagName.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); createTag(); }
  });
  els.tagColorRow.addEventListener('click', (event) => {
    const dot = event.target.closest('[data-tag-color]');
    if (!dot) return;
    state.tagColor = dot.getAttribute('data-tag-color');
    state.tagColorCustom = true;
    renderTagColors();
  });
  els.tagList.addEventListener('click', (event) => {
    const systemFilter = event.target.closest('[data-tag-system-filter]');
    if (systemFilter) { focusBlockedTag(); return; }
    const rename = event.target.closest('[data-tag-rename]');
    if (rename) { renameTag(rename.getAttribute('data-tag-rename')); return; }
    const track = event.target.closest('[data-tag-track]');
    if (track) { toggleTagTrack(track.getAttribute('data-tag-track')); return; }
    const ai = event.target.closest('[data-tag-ai]');
    if (ai) { openAiTagDialog(ai.getAttribute('data-tag-ai')); return; }
    const remove = event.target.closest('[data-tag-delete]');
    if (remove) deleteTag(remove.getAttribute('data-tag-delete'));
  });
  els.autoTagBtn.addEventListener('click', () => analyzeTagFeatures());
  els.clearWeakBtn.addEventListener('click', () => clearWeakTags());
  els.stopTagIndexBtn.addEventListener('click', () => {
    if (state.featureJob) state.featureJob.cancelled = true;
    setTagProgress('正在停止…', null);
  });
  els.tagsDialog.addEventListener('click', (event) => {
    if (event.target === els.tagsDialog) els.tagsDialog.close();
  });
  els.extensionInstallBtn.addEventListener('click', () => openExtensionDialog());
  els.installEdgeExtBtn.addEventListener('click', () => installBrowserExtension('edge'));
  els.installChromeExtBtn.addEventListener('click', () => installBrowserExtension('chrome'));
  els.copyExtensionPath.addEventListener('click', () => copyText(els.extensionPath.textContent));
  els.extensionDialog.addEventListener('click', (event) => {
    if (event.target === els.extensionDialog) els.extensionDialog.close();
  });
  els.compatEdgeBtn.addEventListener('click', () => openInEdge());
  els.compatDismissBtn.addEventListener('click', () => {
    try { localStorage.setItem(COMPAT_DISMISS_KEY, '1'); } catch (err) { /* ignore */ }
    updateCompatBanner();
  });

  els.searchInput.addEventListener('input', () => {
    const value = els.searchInput.value;
    updateSearchAffordance();
    if (value.trim()) renderSearchSuggest(value.trim());
    else closeSearchSuggest();
    if (state.semantic.active || state.semantic.loading || state.semantic.error) resetSemanticState();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = els.searchInput.value.trim();
      renderAll({ resetScroll: true, patch: true });
    }, 160);
  });
  els.searchInput.addEventListener('focus', () => {
    warmAiText();
    if (els.searchInput.value.trim()) renderSearchSuggest(els.searchInput.value.trim());
  });
  els.searchInput.addEventListener('blur', () => {
    setTimeout(() => {
      if (document.activeElement === els.searchInput) return;
      if (els.searchSuggest && els.searchSuggest.contains(document.activeElement)) return;
      closeSearchSuggest();
    }, 140);
  });
  els.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (searchSuggestState.open) {
        event.preventDefault();
        closeSearchSuggest();
        return;
      }
      event.preventDefault();
      clearSemanticSearch({ clearInput: true });
      els.searchInput.blur();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!searchSuggestState.open) renderSearchSuggest(els.searchInput.value.trim());
      if (!searchSuggestState.open) return;
      event.preventDefault();
      moveSearchSuggest(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(searchTimer);
      if (searchSuggestState.open && searchSuggestState.active >= 0) {
        activateSearchSuggestRow(searchSuggestState.active);
        return;
      }
      applyRuleSearch(els.searchInput.value);
    }
  });
  els.searchSuggest.addEventListener('mousedown', (event) => event.preventDefault());
  els.searchSuggest.addEventListener('mouseover', (event) => {
    const row = event.target.closest('[data-suggest-index]');
    if (row) setSearchSuggestActive(Number(row.getAttribute('data-suggest-index')));
  });
  els.searchSuggest.addEventListener('click', (event) => {
    const semanticRow = event.target.closest('[data-suggest-semantic]');
    if (semanticRow) { triggerSemanticFromSuggest(searchSuggestState.query); return; }
    const mapRow = event.target.closest('[data-suggest-map]');
    if (mapRow) { triggerMapFromSuggest(searchSuggestState.query); return; }
    const allRow = event.target.closest('[data-suggest-all]');
    if (allRow) { applyRuleSearch(searchSuggestState.query); return; }
    const row = event.target.closest('[data-suggest-index]');
    if (row) activateSearchSuggestRow(Number(row.getAttribute('data-suggest-index')));
  });
  if (els.semanticThreshold) els.semanticThreshold.addEventListener('input', () => {
    const value = clamp(Number(els.semanticThreshold.value) / 100, 0.25, 0.95);
    state.semantic.threshold = value;
    try { localStorage.setItem(SEMANTIC_THRESHOLD_KEY, String(value)); } catch (err) { /* ignore */ }
    recomputeSemanticRows();
    updateSemanticBar();
    renderAll({ resetScroll: false, patch: true });
  });
  document.addEventListener('pointerdown', (event) => {
    if (!searchSuggestState.open) return;
    if (els.searchSuggest && els.searchSuggest.contains(event.target)) return;
    if (els.searchInput && (event.target === els.searchInput || els.searchInput.contains(event.target))) return;
    closeSearchSuggest();
  });
  els.typeChips.addEventListener('click', (event) => {
    const button = event.target.closest('[data-type]');
    if (!button) return;
    const nextType = button.getAttribute('data-type');
    if (state.semantic.active && nextType === 'stack') {
      toast('语义搜索结果为单个媒体，不能按分组显示');
      return;
    }
    state.type = nextType;
    renderAll({ resetScroll: true, patch: true });
  });
  els.sortSelect.addEventListener('change', () => {
    state.sort = els.sortSelect.value;
    renderAll({ resetScroll: true, patch: true });
  });
  els.densityButtons.addEventListener('click', (event) => {
    const button = event.target.closest('[data-size]');
    if (!button) return;
    setSetting('gridSize', button.getAttribute('data-size'));
  });
  els.layoutButtons.addEventListener('click', (event) => {
    const button = event.target.closest('[data-layout]');
    if (!button) return;
    setSetting('gridLayout', button.getAttribute('data-layout'));
  });

  els.mergeBtn.addEventListener('click', () => mergeSelected());
  els.clearSelectionBtn.addEventListener('click', () => clearSelection());
  els.addSourceBtn.addEventListener('click', () => {
    if (els.sourcesDialog.open) els.sourcesDialog.close();
    openFolderDialog();
  });
  els.rescanSourcesBtn.addEventListener('click', () => rescanSources());
  els.mergeSourcesBtn.addEventListener('click', () => mergeSources());
  els.mergeSourceSelect.addEventListener('change', () => syncMergeTargets());
  els.sourcesDialog.addEventListener('click', (event) => {
    if (event.target === els.sourcesDialog) els.sourcesDialog.close();
  });
  els.sourceList.addEventListener('change', (event) => {
    const input = event.target.closest('[data-source-toggle]');
    if (!input) return;
    toggleSource(input.getAttribute('data-source-toggle'), input.checked);
  });
  els.sourceList.addEventListener('click', (event) => {
    const reveal = event.target.closest('[data-source-reveal]');
    if (reveal) { revealSource(reveal.getAttribute('data-source-reveal')); return; }
    const remove = event.target.closest('[data-source-remove]');
    if (remove) removeSource(remove.getAttribute('data-source-remove'));
  });

  els.folderDialog.addEventListener('click', (event) => {
    if (event.target === els.folderDialog) els.folderDialog.close();
  });
  els.settingsDialog.addEventListener('click', (event) => {
    if (event.target === els.settingsDialog) els.settingsDialog.close();
  });

  els.settingImageDuration.addEventListener('change', () => setSetting('imageDuration', clamp(Number(els.settingImageDuration.value) || 5, 1, 120)));
  els.settingHoverDelay.addEventListener('change', () => setSetting('hoverDelay', clamp(Number(els.settingHoverDelay.value) || 0, 0, 2000)));
  els.settingVolume.addEventListener('input', () => setSetting('volume', clamp(Number(els.settingVolume.value) || 0, 0, 1), { quiet: true }));
  els.settingAutoplay.addEventListener('change', () => setSetting('autoplay', els.settingAutoplay.checked));
  els.settingGridSize.addEventListener('change', () => setSetting('gridSize', els.settingGridSize.value));
  els.settingGridLayout.addEventListener('change', () => setSetting('gridLayout', els.settingGridLayout.value));
  els.settingTheme.addEventListener('change', () => setSetting('theme', els.settingTheme.value));
  els.settingWatchFolder.addEventListener('change', () => setSetting('watchFolder', els.settingWatchFolder.checked));
  els.settingShowBlocked.addEventListener('change', () => setSetting('showBlocked', els.settingShowBlocked.checked));
  els.settingPrivacy.addEventListener('change', () => setSetting('privacyMode', els.settingPrivacy.checked));
  els.settingBackgroundMode.addEventListener('change', () => setSetting('backgroundMode', els.settingBackgroundMode.checked));

  els.randomType.addEventListener('change', () => setSetting('random.type', els.randomType.value));
  els.randomDuration.addEventListener('change', () => setSetting('random.duration', els.randomDuration.value));
  els.randomRecency.addEventListener('change', () => setSetting('random.recency', els.randomRecency.value));
  els.randomAffinity.addEventListener('change', () => setSetting('random.affinity', els.randomAffinity.value));
  els.randomStrength.addEventListener('input', () => {
    const value = clamp(Number(els.randomStrength.value) || 0, 0, 1);
    els.randomStrengthValue.textContent = Math.round(value * 100) + '%';
    setSetting('random.strength', value, { quiet: true });
  });
  els.randomLikedOnly.addEventListener('change', () => setSetting('random.likedOnly', els.randomLikedOnly.checked));
  els.randomStackMode.addEventListener('change', () => setSetting('random.stackMode', els.randomStackMode.value));

  els.resetGroupsBtn.addEventListener('click', () => resetGroups());
  els.resetStateBtn.addEventListener('click', () => resetMarks());
  els.resetStatsBtn.addEventListener('click', () => resetStats());
  els.clearThumbsBtn.addEventListener('click', () => clearThumbnails());
  els.resetAllBtn.addEventListener('click', () => resetAll());

  ensureTagPopover();
  ensureStackPopover();
  ensureDragUi();
  bindBlankDrop();
  document.addEventListener('keydown', handleGlobalKey);
  document.addEventListener('pointerdown', (event) => {
    if (!cardDetail || cardDetail.hidden) return;
    if (event.target.closest('#cardDetailPopover') || event.target.closest('.card-detail-btn')) return;
    closeCardDetail();
  });
  window.addEventListener('resize', () => {
    relayoutFlow();
    closeTagPopover(0);
    if (state.type === 'map') { clampMapPan(); drawMap(); }
  });
  // Only the media wall scrolling should dismiss the floating panels. Listening
  // on window in capture phase also caught wheel scrolling inside the tag dock,
  // which closed the dock the user was scrolling.
  els.main.addEventListener('scroll', () => {
    suppressHoverUntilPointerMove();
    if (cardDetail && !cardDetail.hidden) closeCardDetail();
    if (hoverStageCard) stopHoverPreview(hoverStageCard);
    closeTagPopover(0);
  });
  window.addEventListener('blur', () => {
    suppressHoverUntilPointerMove();
    stopAllHoverPreviews();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return;
    suppressHoverUntilPointerMove();
    stopAllHoverPreviews();
  });
}

function handleGlobalKey(event) {
  if (event.key === 'Escape' && !els.cardMenu.hidden) { event.preventDefault(); hideCardMenu(); return; }
  if (event.key === 'Escape' && !els.taskCenterPanel.hidden) { event.preventDefault(); closeTaskCenter(); return; }
  if (event.key === 'Escape' && els.similarDrawer && !els.similarDrawer.hidden) {
    event.preventDefault();
    closeSimilarDrawer();
    return;
  }
  if (event.key === 'Escape' && tagPopover && !tagPopover.hidden && (tagPopoverContext === 'stage' || tagPopoverContext === 'player')) {
    event.preventDefault();
    closeTagPopover(0);
    return;
  }
  if (player.isOpen) {
    if (player.handleKey(event)) event.preventDefault();
    return;
  }
  if (event.key === 'Escape' && cardDetail && !cardDetail.hidden) { event.preventDefault(); closeCardDetail(); return; }
  if (event.key === 'Escape' && stackPopover && !stackPopover.hidden) { event.preventDefault(); closeStackPopover(); return; }
  if (event.key === 'Escape') {
    const sideDialog = [els.tagsDialog, els.aiDialog, els.aiTagDialog, els.sourcesDialog, els.importDialog, els.trashDialog].find((dialog) => dialog && dialog.open);
    if (sideDialog) { event.preventDefault(); sideDialog.close(); return; }
  }
  if (event.key === 'Escape' && document.querySelector('dialog[open]')) return;
  if (isTypingTarget(event.target)) return;
  const key = event.key;
  if (key === '/') { event.preventDefault(); els.searchInput.focus(); els.searchInput.select(); return; }
  if (key === 'r' || key === 'R') { event.preventDefault(); shufflePlay(); return; }
  if (key === 'o' || key === 'O') { event.preventDefault(); openSourcesDialog(); return; }
  if (key === 'u' || key === 'U') { event.preventDefault(); openImportDialog(); return; }
  if (key === 't' || key === 'T') { event.preventDefault(); openTagsDialog(); return; }
  if (key === 'a' || key === 'A') { event.preventDefault(); openAiDialog(); return; }
  if (key === 's' || key === 'S') { event.preventDefault(); openSettings(); return; }
  if (key === 'b' || key === 'B') { event.preventDefault(); setSetting('showBlocked', !state.settings.showBlocked); return; }
  if (key === 'Escape') {
    if (state.selectMode) { event.preventDefault(); clearSelection(); }
    return;
  }
  if (key === '?') {
    toast('快捷键：/ 搜索 · R 随机 · T 标签 · A AI 语义 · O 媒体源 · B 显示屏蔽 · S 设置', { duration: 5000 });
  }
}
function loadSemanticThreshold() {
  try {
    const saved = Number(localStorage.getItem(SEMANTIC_THRESHOLD_KEY));
    if (Number.isFinite(saved) && saved >= 0.25 && saved <= 0.95) state.semantic.threshold = saved;
  } catch (err) { /* ignore */ }
}

async function init() {
  cacheEls();
  loadSemanticThreshold();
  loadTagFilter();
  bindUi();
  setupObservers();
  setupSse();
  try {
    const data = await api('/api/bootstrap');
    if (data.version) state.version = data.version;
    applyServerState(data.state || {});
    const bootstrapSources = (data.state && Array.isArray(data.state.sources)) ? data.state.sources : [];
    if (data.cache) {
      const library = await api('/api/library');
      if (library && !library.empty) setLibrary(library, { resetScroll: true });
      else if (bootstrapSources.length) setLibrary({ items: [], stacks: [], sources: bootstrapSources, stats: {} }, { resetScroll: true });
      else showWelcome();
    } else if (bootstrapSources.length) {
      setLibrary({ items: [], stacks: [], sources: bootstrapSources, stats: {} }, { resetScroll: true });
    } else {
      showWelcome();
    }
  } catch (err) {
    showWelcome();
    toast(err.message || '无法加载媒体库', { type: 'error', duration: 5000 });
  }
  state.ready = true;
  syncSettingsUi();
  updateWatchStatus();
  if (state.settings.ai && state.settings.ai.enabled) {
    refreshAiStatus({ quiet: true }).then(() => {
      startAiModelStatusPoll();
    });
  }
}

function applyServerState(serverState) {
  if (!serverState) return;
  if (serverState.version) state.version = serverState.version;
  state.root = serverState.currentRoot || state.root || null;
  state.sources = Array.isArray(serverState.sources) ? serverState.sources.slice() : state.sources;
  state.recentRoots = Array.isArray(serverState.recentRoots) ? serverState.recentRoots.slice() : [];
  state.likes = serverState.likes && typeof serverState.likes === 'object' ? serverState.likes : {};
  state.blocks = serverState.blocks && typeof serverState.blocks === 'object' ? serverState.blocks : {};
  state.mediaStats = serverState.mediaStats && typeof serverState.mediaStats === 'object' ? serverState.mediaStats : {};
  state.tags = Array.isArray(serverState.tags) ? serverState.tags.slice() : [];
  state.itemTags = serverState.itemTags && typeof serverState.itemTags === 'object' ? serverState.itemTags : {};
  state.trash = Array.isArray(serverState.trash) ? serverState.trash.slice() : [];
  pruneTagFilter();
  renderTrashCount();
  state.settings = deepMerge(JSON.parse(JSON.stringify(DEFAULT_SETTINGS)), serverState.settings || {});
  state.settings.random = deepMerge(JSON.parse(JSON.stringify(DEFAULT_SETTINGS.random)), (serverState.settings && serverState.settings.random) || {});
  state.settings.ai = deepMerge(JSON.parse(JSON.stringify(DEFAULT_SETTINGS.ai)), (serverState.settings && serverState.settings.ai) || {});
  applyPrivacyMode(!!state.settings.privacyMode, { silent: true });
  state.lastPlayedId = serverState.lastPlayedId || state.lastPlayedId;
  state.watchActive = !!serverState.watchActive;
  player.configure({ settings: state.settings, likes: state.likes, blocks: state.blocks, stats: state.mediaStats, tags: state.tags, itemTags: state.itemTags, showBlocked: state.settings.showBlocked });
  setTheme(state.settings.theme);
  updateFolderLabel();
  updateWatchStatus();
}


function registerTask(id, patch = {}) {
  const previous = activeTasks.get(id) || {};
  const next = {
    id,
    title: '任务',
    detail: '',
    status: 'running',
    done: 0,
    total: 0,
    indeterminate: false,
    startedAt: previous.startedAt || Date.now(),
    updatedAt: Date.now(),
    ...patch
  };
  if (previous.removeTimer) clearTimeout(previous.removeTimer);
  next.removeTimer = 0;
  activeTasks.set(id, next);
  renderTaskCenter();
  return next;
}

function updateTask(id, patch = {}) {
  const task = activeTasks.get(id);
  if (!task) return registerTask(id, patch);
  Object.assign(task, patch, { updatedAt: Date.now() });
  renderTaskCenter();
  return task;
}

function finishTask(id, status = 'done', detail = '', keepMs = 6500) {
  const task = activeTasks.get(id);
  if (!task || task.status !== 'running') return;
  task.status = status;
  task.detail = detail || task.detail || '';
  task.updatedAt = Date.now();
  if (task.total > 0 && status === 'done') task.done = task.total;
  task.removeTimer = setTimeout(() => {
    if (activeTasks.get(id) === task) {
      activeTasks.delete(id);
      renderTaskCenter();
    }
  }, keepMs);
  renderTaskCenter();
}

function taskStatusLabel(task) {
  if (task.status === 'running') return task.total > 0 ? Math.round((task.done / task.total) * 100) + '%' : '进行中';
  if (task.status === 'error') return '失败';
  return '完成';
}

function renderTaskCenter() {
  if (!els.taskCenterBtn || !els.taskCenterList) return;
  const tasks = Array.from(activeTasks.values()).sort((a, b) => {
    const ar = a.status === 'running' ? 0 : 1;
    const br = b.status === 'running' ? 0 : 1;
    return ar - br || b.updatedAt - a.updatedAt;
  });
  const running = tasks.filter((task) => task.status === 'running').length;
  els.taskCenterCount.hidden = running === 0;
  els.taskCenterCount.textContent = String(running);
  els.taskCenterBtn.classList.toggle('is-running', running > 0);
  const queued = Array.isArray(state.importQueue) ? state.importQueue.length : 0;
  els.taskCenterLabel.textContent = running > 0 ? '任务 ' + running + (queued ? ' · 排队 ' + queued : '') : '任务';
  els.taskCenterBtn.title = running > 0
    ? running + ' 个任务进行中' + (queued ? '，' + queued + ' 个导入排队' : '')
    : '任务中心';
  if (!taskCenterOpen) return;
  els.taskCenterList.replaceChildren();
  for (const task of tasks) {
    const row = el('div', 'task-row is-' + task.status);
    const head = el('div', 'task-row-head');
    head.append(el('strong', 'task-row-title', task.title || '任务'));
    head.append(el('span', 'task-row-state', taskStatusLabel(task)));
    row.append(head);
    if (task.total > 0) {
      const bar = el('div', 'task-bar');
      const fill = el('div', 'task-bar-fill');
      fill.style.width = Math.max(2, Math.min(100, Math.round((task.done / task.total) * 100))) + '%';
      bar.append(fill);
      row.append(bar);
    } else if (task.status === 'running') {
      const bar = el('div', 'task-bar is-indeterminate');
      bar.append(el('div', 'task-bar-fill'));
      row.append(bar);
    }
    if (task.detail) row.append(el('p', 'task-row-detail', task.detail));
    els.taskCenterList.append(row);
  }
  els.taskCenterEmpty.hidden = tasks.length > 0;
}

function toggleTaskCenter() {
  taskCenterOpen = !taskCenterOpen;
  els.taskCenterPanel.hidden = !taskCenterOpen;
  els.taskCenterBtn.classList.toggle('active', taskCenterOpen);
  if (taskCenterOpen) renderTaskCenter();
}

function closeTaskCenter() {
  taskCenterOpen = false;
  if (els.taskCenterPanel) els.taskCenterPanel.hidden = true;
  if (els.taskCenterBtn) els.taskCenterBtn.classList.remove('active');
}

function syncImportTask(job) {
  if (!job) return;
  const running = (job.status || 'running') === 'running';
  const local = job.mode === 'local';
  const title = local ? '本地文件入库' : '导入媒体';
  if (running) {
    const total = Number(job.bytesTotal) > 0 ? Number(job.bytesTotal) : Number(job.fileCount) || 0;
    const done = Number(job.bytesTotal) > 0
      ? Number(job.bytesDone) || 0
      : (Number(job.imported) || 0) + (Number(job.skipped) || 0) + (Number(job.failed) || 0);
    let detail = '';
    if (job.phase === 'scanning') detail = '正在扫描媒体库…';
    else if (job.current) detail = job.current;
    else detail = '准备中…';
    if (job.queueLength) detail += ' · 排队 ' + job.queueLength + ' 个';
    registerTask('import', {
      title,
      detail,
      status: 'running',
      done,
      total,
      indeterminate: !total
    });
    return;
  }
  if (job.status === 'queued') {
    registerTask('import', {
      title,
      detail: '已加入队列' + (job.queuePosition ? '，排在第 ' + job.queuePosition + ' 位' : '') + (job.queueLength ? ' · 共 ' + job.queueLength + ' 个' : ''),
      status: 'running',
      done: 0,
      total: 0,
      indeterminate: true
    });
    return;
  }
  const bits = [];
  if (job.imported) bits.push('入库 ' + job.imported + ' 个');
  if (job.skipped) bits.push('跳过 ' + job.skipped + ' 个重复');
  if (job.failed) bits.push('失败 ' + job.failed + ' 个');
  if (job.status === 'done') finishTask('import', 'done', bits.join(' · ') || '已完成');
  else if (job.status === 'error') finishTask('import', 'error', job.error || '导入失败');
  else finishTask('import', 'done', job.status === 'cancelled' ? '已取消' : '已结束');
}

function syncAiTask(job) {
  if (!job) return;
  if (job.status === 'running') {
    const total = Number(job.total) || 0;
    const done = Number(job.done) || 0;
    const detail = job.phase === 'loading'
      ? '正在加载模型…'
      : job.current
        ? '正在处理：' + job.current
        : done + ' / ' + total + ' 项';
    registerTask('ai-index', { title: '建立语义索引', detail, done, total, indeterminate: !total });
    return;
  }
  if (job.status === 'done' && (Number(job.done) > 0 || Number(job.total) > 0)) {
    finishTask('ai-index', 'done', '已索引 ' + (job.done || 0) + ' 项');
  } else if (job.status === 'error') {
    finishTask('ai-index', 'error', job.error || '索引失败');
  } else if (job.status === 'cancelled') {
    finishTask('ai-index', 'done', '已停止');
  }
}

function syncMapTask(mode, action, data, error) {
  const id = 'map-' + mode;
  if (action === 'start') {
    registerTask(id, {
      title: mode === '3d' ? '生成三维语义地图' : '生成语义地图',
      detail: '正在读取向量并计算布局…',
      indeterminate: true
    });
    return;
  }
  if (error) {
    finishTask(id, 'error', error.message || error || '生成失败');
    return;
  }
  if (!data) return;
  const detail = (Number(data.total) || 0) + ' 个点' +
    (data.cached ? ' · 缓存' : '') +
    (data.incremental ? ' · 增量 +' + (data.added || 0) : '');
  finishTask(id, 'done', detail);
}

function syncMergeTask(job) {
  if (!job) return;
  if (job.status === 'running') {
    registerTask('merge', {
      title: '合并媒体源',
      detail: '已移动 ' + (job.moved || 0) + ' / ' + (job.total || 0) + ' 个文件',
      done: Number(job.moved) || 0,
      total: Number(job.total) || 0
    });
    return;
  }
  const bits = ['移动 ' + (job.moved || 0) + ' 个'];
  if (job.renamed) bits.push('改名 ' + job.renamed);
  if (job.failed) bits.push('失败 ' + job.failed);
  if (job.status === 'done') finishTask('merge', 'done', bits.join(' · '));
  else finishTask('merge', 'error', job.error || bits.join(' · '));
}

function trashEntries() {
  return Array.isArray(state.trash) ? state.trash : [];
}

function renderTrashCount() {
  if (!els.trashBtn || !els.trashCount) return;
  const count = trashEntries().length;
  els.trashCount.hidden = count === 0;
  els.trashCount.textContent = String(count);
  els.trashBtn.classList.toggle('has-items', count > 0);
  els.trashBtn.title = count > 0 ? '待删除：' + count + ' 项' : '待删除';
  if (els.trashDialog && els.trashDialog.open) renderTrashDialog();
}

function trashEntriesForEntry(entry) {
  if (!entry) return [];
  if (entry.type === 'stack') return (entry.items || []).slice();
  return entry.cover ? [entry.cover] : [];
}

async function addEntryToTrash(entry) {
  const items = trashEntriesForEntry(entry);
  const ids = items.map((item) => item.id).filter(Boolean);
  if (!ids.length) return;
  const already = new Set(trashEntries().map((row) => row.id));
  const fresh = ids.filter((id) => !already.has(id));
  if (!fresh.length) { toast('已经在待删除里了'); return; }
  closeStackPopover(0);
  closeTagPopover(0);
  stopAllHoverPreviews();
  try {
    const data = await api('/api/trash/add', { body: { ids: fresh } });
    if (data.state) applyServerState(data.state);
    if (data.library) setLibrary(data.library, { resetScroll: false, patch: true });
    renderTrashCount();
    toast('已移入待删除：' + (data.added || fresh.length) + ' 项');
  } catch (err) {
    toast(err.message || '无法移入待删除', { type: 'error', duration: 5000 });
  }
}

async function trashFromPlayer(item) {
  if (!item) return;
  if (trashEntries().some((row) => row.id === item.id)) { toast('已经在待删除里了'); return; }
  await addEntryToTrash({ type: 'item', cover: item });
  if (!trashEntries().some((row) => row.id === item.id)) return;
  pruneTrashedFromPlayer(item.id);
}

function pruneTrashedFromPlayer(id) {
  if (!player.isOpen) return;
  const currentIndex = player.index;
  const remaining = player.items.filter((candidate) => candidate.id !== id);
  if (remaining.length === player.items.length) return;
  if (!remaining.length) { player.close('trash'); return; }
  const currentId = player.item && player.item.id;
  let nextIndex;
  if (currentId === id) nextIndex = Math.min(currentIndex, remaining.length - 1);
  else nextIndex = Math.max(0, remaining.findIndex((candidate) => candidate.id === currentId));
  player.setPlaylist(remaining, nextIndex, player.source);
}

async function restoreTrash(ids) {
  const unique = Array.from(new Set((ids || []).filter(Boolean)));
  if (!unique.length) return;
  try {
    const data = await api('/api/trash/restore', { body: { ids: unique } });
    if (data.state) applyServerState(data.state);
    if (data.library) setLibrary(data.library, { resetScroll: false, patch: true });
    renderTrashCount();
    if (els.trashDialog && els.trashDialog.open) renderTrashDialog();
    toast('已恢复 ' + unique.length + ' 项');
  } catch (err) {
    toast(err.message || '无法恢复', { type: 'error', duration: 5000 });
  }
}

async function emptyTrash() {
  const entries = trashEntries();
  if (!entries.length) { toast('暂存区是空的'); return; }
  if (!window.confirm('将 ' + entries.length + ' 项移到 Windows 回收站？\n文件不会立即永久删除，之后仍可从回收站恢复。')) return;
  els.trashEmptyBtn.disabled = true;
  registerTask('trash-empty', {
    title: '移到回收站',
    detail: '正在处理 ' + entries.length + ' 项…',
    indeterminate: true
  });
  try {
    const data = await api('/api/trash/empty', { body: {} });
    if (data.state) applyServerState(data.state);
    if (data.library) setLibrary(data.library, { resetScroll: false, patch: true });
    renderTrashCount();
    if (els.trashDialog && els.trashDialog.open) renderTrashDialog();
    const deleted = Number(data.deleted) || 0;
    const failed = Number(data.failed) || 0;
    finishTask('trash-empty', failed ? 'error' : 'done', '已移除 ' + deleted + ' 项' + (failed ? ' · 失败 ' + failed : ''));
    toast('已移到回收站：' + deleted + ' 项' + (failed ? '，失败 ' + failed : ''), { duration: 3800 });
  } catch (err) {
    finishTask('trash-empty', 'error', err.message || '删除失败');
    toast(err.message || '无法移到回收站', { type: 'error', duration: 6000 });
  } finally {
    els.trashEmptyBtn.disabled = false;
  }
}

function renderTrashDialog() {
  if (!els.trashList) return;
  const entries = trashEntries();
  const bytes = entries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0);
  els.trashMeta.textContent = entries.length
    ? entries.length + ' 项 · ' + formatBytes(bytes) + ' · 确认后移到 Windows 回收站'
    : '这里只是暂存区，确认后才会移到 Windows 回收站。';
  els.trashList.replaceChildren();
  els.trashEmpty.hidden = entries.length > 0;
  els.trashList.hidden = entries.length === 0;
  els.trashRestoreAllBtn.disabled = entries.length === 0;
  els.trashEmptyBtn.disabled = entries.length === 0;
  for (const entry of entries) {
    const row = el('div', 'trash-row');
    const thumb = el('div', 'trash-thumb');
    const image = el('img');
    image.loading = 'lazy';
    image.alt = '';
    image.src = '/api/thumb/' + encodeURIComponent(entry.id);
    image.addEventListener('error', () => { image.remove(); thumb.append(icon(entry.kind === 'video' ? 'video' : 'image')); });
    thumb.append(image);
    const body = el('div', 'trash-body');
    body.append(el('strong', 'trash-name', entry.name || entry.path || entry.id));
    body.append(el('span', 'trash-path', entry.path || ''));
    body.append(el('span', 'trash-sub', (entry.kind === 'video' ? '视频' : '图片') + ' · ' + formatBytes(entry.size || 0)));
    const restore = el('button', 'btn btn-ghost btn-sm trash-restore', '恢复');
    restore.type = 'button';
    restore.addEventListener('click', () => restoreTrash([entry.id]));
    row.append(thumb, body, restore);
    els.trashList.append(row);
  }
}

function openTrashDialog() {
  if (!els.trashDialog) return;
  renderTrashDialog();
  if (!els.trashDialog.open) els.trashDialog.showModal();
}

let cardMenuHostOverflow = null;

function hideCardMenu() {
  if (!els.cardMenu) return;
  els.cardMenu.hidden = true;
  const host = els.cardMenu.parentElement;
  if (host && host !== document.body) {
    host.style.overflow = cardMenuHostOverflow || '';
    cardMenuHostOverflow = null;
    document.body.append(els.cardMenu);
  }
  cardMenuEntry = null;
}

function openCardMenu(event, entry, host = null) {
  if (!els.cardMenu) return;
  cardMenuEntry = entry;
  const mount = host && host.isConnected ? host : document.body;
  const previous = els.cardMenu.parentElement;
  if (previous && previous !== document.body && previous !== mount) {
    previous.style.overflow = cardMenuHostOverflow || '';
    cardMenuHostOverflow = null;
  }
  if (mount !== document.body && els.cardMenu.parentElement !== mount) {
    cardMenuHostOverflow = mount.style.overflow || '';
    mount.style.overflow = 'visible';
  }
  if (els.cardMenu.parentElement !== mount) mount.append(els.cardMenu);
  const isStack = entry.type === 'stack';
  const item = isStack ? entry.cover : entry.cover;
  for (const button of els.cardMenu.querySelectorAll('[data-menu]')) {
    const action = button.dataset.menu;
    if (isStack && (action === 'like' || action === 'block')) {
      button.hidden = true;
      continue;
    }
    button.hidden = false;
    if (action === 'like') button.textContent = state.likes[item.id] ? '取消喜欢' : '喜欢';
    else if (action === 'block') button.textContent = state.blocks[item.id] ? '取消屏蔽' : '屏蔽';
    else if (action === 'trash') button.textContent = isStack ? '整组移入待删除' : '移入待删除';
  }
  els.cardMenu.hidden = false;
  els.cardMenu.style.left = '0px';
  els.cardMenu.style.top = '0px';
  const rect = els.cardMenu.getBoundingClientRect();
  const x = Math.min(event.clientX, window.innerWidth - rect.width - 10);
  const y = Math.min(event.clientY, window.innerHeight - rect.height - 10);
  els.cardMenu.style.left = Math.max(8, x) + 'px';
  els.cardMenu.style.top = Math.max(8, y) + 'px';
}

function handleCardMenu(action) {
  const entry = cardMenuEntry;
  const host = els.cardMenu ? els.cardMenu.parentElement : null;
  const stackHost = host && host.classList && host.classList.contains('stack-modal') ? host : null;
  hideCardMenu();
  if (!entry) return;
  const item = entry.cover;
  if (!item) return;
  if (stackHost && stackHost.open && (action === 'open' || action === 'similar' || action === 'trash')) {
    stackHost.close();
  }
  if (action === 'open') openEntry(entry);
  else if (action === 'like') toggleLike(item);
  else if (action === 'block') toggleBlock(item);
  else if (action === 'similar') findSimilar(item);
  else if (action === 'reveal') revealItem(item);
  else if (action === 'copy') copyText(item.path);
  else if (action === 'trash') addEntryToTrash(entry);
}

function suppressHoverUntilPointerMove() {
  // Closing a stage or removing the element under a stationary pointer makes the
  // browser synthesize a fresh mouseenter, which would reopen the preview. Wait
  // for a real pointer move before allowing hover previews again.
  suppressHoverPreview = true;
  if (hoverSuppressArmed) return;
  hoverSuppressArmed = true;
  document.addEventListener('pointermove', () => {
    suppressHoverPreview = false;
    hoverSuppressArmed = false;
  }, { once: true, passive: true });
}

function applyPrivacyMode(value, options = {}) {
  const on = !!value;
  document.documentElement.classList.toggle('privacy-mode', on);
  try { localStorage.setItem('holyplayer.privacy-mode', on ? '1' : '0'); } catch (err) { /* ignore */ }
  if (els.privacyBtn) {
    els.privacyBtn.classList.toggle('active', on);
    els.privacyBtn.title = on ? '隐私模式已开启：悬停时才显示' : '隐私模式：模糊所有缩略图，悬停时才显示';
  }
  if (els.settingPrivacy) els.settingPrivacy.checked = on;
  if (on) {
    stopAllHoverPreviews();
    closeTagPopover(0);
    closeStackPopover(0);
    $$('.card.privacy-revealed').forEach((card) => card.classList.remove('privacy-revealed'));
    suppressHoverUntilPointerMove();
  } else {
    suppressHoverPreview = false;
  }
  // Privacy mode is purely a CSS mask. Rebuilding the grid here re-created every
  // card and replayed its entry animation, which made the toggle feel like a
  // full page refresh and could strand a hover video that was mid-preview.
}

function syncSettingsUi() {
  const s = state.settings;
  els.settingImageDuration.value = String(s.imageDuration);
  els.settingHoverDelay.value = String(s.hoverDelay);
  els.settingVolume.value = String(s.volume);
  els.settingAutoplay.checked = !!s.autoplay;
  els.randomType.value = s.random.type || 'all';
  els.randomDuration.value = s.random.duration || 'any';
  els.randomRecency.value = s.random.recency || 'random';
  els.randomAffinity.value = s.random.affinity || 'random';
  els.randomStrength.value = String(s.random.strength === undefined ? 0.55 : s.random.strength);
  els.randomStrengthValue.textContent = Math.round((Number(s.random.strength) || 0) * 100) + '%';
  els.randomLikedOnly.checked = !!s.random.likedOnly;
  els.randomStackMode.value = s.random.stackMode || 'group';
  els.settingGridSize.value = s.gridSize || 'medium';
  els.settingGridLayout.value = s.gridLayout === 'flow' ? 'flow' : 'grid';
  els.settingTheme.value = s.theme || 'dark';
  els.settingWatchFolder.checked = !!s.watchFolder;
  els.settingShowBlocked.checked = !!s.showBlocked;
  if (els.settingBackgroundMode) els.settingBackgroundMode.checked = s.backgroundMode !== false;
  applyPrivacyMode(!!s.privacyMode, { silent: true });
  if (els.settingAiEnabled) els.settingAiEnabled.checked = !!(s.ai && s.ai.enabled);
  applyAiStatusUi();
  els.showBlockedBtn.classList.toggle('active', !!s.showBlocked);
  els.showBlockedBtn.title = s.showBlocked ? '隐藏已屏蔽媒体' : '显示已屏蔽媒体';
  els.grid.dataset.size = s.gridSize || 'medium';
  els.grid.dataset.layout = s.gridLayout === 'flow' ? 'flow' : 'grid';
  $$('#densityButtons [data-size]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-size') === s.gridSize);
  });
  $$('#layoutButtons [data-layout]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-layout') === (s.gridLayout === 'flow' ? 'flow' : 'grid'));
  });
  els.versionLabel.textContent = 'v' + state.version;
  player.configure({ settings: state.settings, likes: state.likes, blocks: state.blocks, stats: state.mediaStats, tags: state.tags, itemTags: state.itemTags, showBlocked: s.showBlocked });
}

function updateFolderLabel() {
  const sources = state.sources || [];
  const enabled = sources.filter((source) => source.enabled);
  if (!sources.length) {
    els.folderLabel.textContent = '选择文件夹';
    els.folderBtn.title = '添加或管理媒体源';
    return;
  }
  if (!enabled.length) {
    els.folderLabel.textContent = '全部已停用';
    els.folderBtn.title = sources.map((source) => source.path).join('\n');
    return;
  }
  if (enabled.length === 1) {
    els.folderLabel.textContent = enabled[0].name || baseName(enabled[0].path) || '1 个源';
    els.folderBtn.title = enabled[0].path;
    return;
  }
  els.folderLabel.textContent = enabled.length + ' 个源';
  els.folderBtn.title = sources.map((source) => (source.enabled ? '' : '（已停用）') + source.path).join('\n');
}

function updateWatchStatus() {
  const enabled = (state.sources || []).filter((source) => source.enabled);
  const watched = enabled.filter((source) => source.watchActive);
  const on = !!state.settings.watchFolder && watched.length > 0;
  els.watchStatus.classList.toggle('on', on);
  els.watchStatus.lastChild.textContent = on ? '监听中' : '未监听';
  if (on) {
    els.watchStatus.title = '正在监听 ' + watched.length + ' 个媒体源的变化';
  } else if (!enabled.length) {
    els.watchStatus.title = '还没有启用的媒体源';
  } else if (!state.settings.watchFolder) {
    els.watchStatus.title = '文件夹监听已关闭';
  } else {
    els.watchStatus.title = '这些源不支持实时监听，可重新扫描刷新';
  }
}

function updateCompatBanner() {
  if (!els.compatBanner) return;
  let count = 0;
  for (const item of state.itemMap.values()) {
    if (isHevcItem(item)) count += 1;
  }
  let dismissed = false;
  try { dismissed = localStorage.getItem(COMPAT_DISMISS_KEY) === '1'; } catch (err) { /* ignore */ }
  if (canPlayHevc || dismissed || !count) {
    els.compatBanner.hidden = true;
    return;
  }
  els.compatBannerText.textContent = '检测到 ' + count + ' 个 HEVC/H.265 视频，当前浏览器无法解码。用 Microsoft Edge 打开即可原样播放，不需要转码。';
  els.compatBanner.hidden = false;
}

function showWelcome() {
  if (els.compatBanner) els.compatBanner.hidden = true;
  els.welcome.hidden = false;
  els.emptyState.hidden = true;
  els.grid.hidden = true;
  els.gridSentinel.hidden = true;
  els.loadingMore.hidden = true;
  if (els.mapView) els.mapView.hidden = true;
  els.statText.textContent = '选择一个文件夹开始';
  els.scanStatus.textContent = '';
}

function showEmpty(title, text, options = {}) {
  els.welcome.hidden = true;
  els.grid.hidden = true;
  els.gridSentinel.hidden = true;
  const semantic = !!options.semantic;
  els.emptyTitle.textContent = title || '这里还没有媒体';
  els.emptyText.textContent = text || '换一个筛选条件，或者重新扫描文件夹。';
  els.emptyPickBtn.hidden = semantic;
  els.emptyRefreshBtn.hidden = semantic;
  els.emptySemanticClearBtn.hidden = !semantic;
  els.emptyState.hidden = false;
}

function applyLibraryState(library) {
  state.library = library;
  state.sources = Array.isArray(library.sources) ? library.sources : state.sources;
  if (Object.prototype.hasOwnProperty.call(library, 'root')) state.root = library.root || null;
  state.itemMap = new Map((library.items || []).map((item) => [item.id, item]));
  state.stackMap = new Map((library.stacks || []).map((stack) => [stack.id, stack]));
  updateCompatBanner();
  state.selected.clear();
  const libraryStamp = Number(library.scannedAt) || 0;
  if (state.aiMapStamp && state.aiMapStamp !== libraryStamp) {
    state.aiMapData = null;
    state.aiMapData3d = null;
    state.aiMapSelected = null;
    state.mapSearch = null;
    resetMapView();
  }
  state.aiMapStamp = libraryStamp;
  state.lastLibraryAt = Date.now();
  player.configure({ settings: state.settings, likes: state.likes, blocks: state.blocks, stats: state.mediaStats, tags: state.tags, itemTags: state.itemTags, showBlocked: state.settings.showBlocked });
  updateFolderLabel();
  updateWatchStatus();
  syncSettingsUi();
  prunePlayerForSources();
  if (els.sourcesDialog && els.sourcesDialog.open) renderSources();
}

function setLibrary(library, options = {}) {
  applyLibraryState(library);
  renderAll({ resetScroll: options.resetScroll !== false, patch: !!options.patch });
}

async function refreshLibrary() {
  try {
    const library = await api('/api/library');
    if (!library || library.empty) {
      const sources = (library && Array.isArray(library.sources)) ? library.sources : (state.sources || []);
      if (sources.length) {
        setLibrary({ items: [], stacks: [], sources, stats: {}, root: library ? library.root : null }, { resetScroll: false });
      } else {
        state.library = null;
        state.itemMap = new Map();
        state.stackMap = new Map();
        state.currentStackEntry = null;
        showWelcome();
        updateStatus();
      }
      return;
    }
    setLibrary(library, { resetScroll: false });
    state.lastLibraryAt = Date.now();
  } catch (err) {
    toast(err.message || '刷新媒体库失败', { type: 'error' });
  }
}

function itemTime(item) {
  return item.birthtimeMs || item.mtimeMs || 0;
}

function matchesQuery(item, query) {
  if (!query) return true;
  const haystack = (item.name + ' ' + (item.rel || '') + ' ' + (item.path || '')).toLowerCase();
  return haystack.includes(query);
}

function matchesStackQuery(item, query) {
  if (!query || !item.stackId) return false;
  const stack = state.stackMap.get(item.stackId);
  return !!stack && String(stack.label || '').toLowerCase().includes(query);
}


function tagFilterChoices() {
  return [BLOCK_TAG, ...state.tags];
}

function tagNameById(id) {
  if (id === BLOCK_TAG_ID) return BLOCK_TAG.name;
  const tag = state.tags.find((item) => item.id === id);
  return tag ? tag.name : '标签';
}

function blockedVisible() {
  return !!state.settings.showBlocked || activeTagFilterIds().includes(BLOCK_TAG_ID);
}

function activeTagFilterIds() {
  const known = new Set([BLOCK_TAG_ID, ...state.tags.map((tag) => tag.id)]);
  return state.tagFilterIds.filter((id) => known.has(id));
}

function tagFilterActive() {
  return activeTagFilterIds().length > 0;
}

function itemMatchesTagFilter(item) {
  const selected = activeTagFilterIds();
  if (!selected.length) return true;
  const assigned = state.itemTags[item.id] || {};
  const has = (id) => id === BLOCK_TAG_ID ? !!state.blocks[item.id] : !!assigned[id];
  if (state.tagFilterMode === 'and') return selected.every(has);
  return selected.some(has);
}

function tagFilterKey() {
  return state.tagFilterMode + ':' + activeTagFilterIds().join(',');
}

function loadTagFilter() {
  try {
    const raw = localStorage.getItem(TAG_FILTER_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed.ids)) state.tagFilterIds = parsed.ids.filter((id) => typeof id === 'string');
    if (parsed.mode === 'and' || parsed.mode === 'or') state.tagFilterMode = parsed.mode;
  } catch (err) { /* ignore */ }
}

function saveTagFilter() {
  try {
    localStorage.setItem(TAG_FILTER_KEY, JSON.stringify({ ids: state.tagFilterIds, mode: state.tagFilterMode }));
  } catch (err) { /* ignore */ }
}

function pruneTagFilter() {
  const known = new Set([BLOCK_TAG_ID, ...state.tags.map((tag) => tag.id)]);
  const next = state.tagFilterIds.filter((id) => known.has(id));
  if (next.length !== state.tagFilterIds.length) {
    state.tagFilterIds = next;
    saveTagFilter();
  }
}

function toggleTagFilter(id) {
  if (!id) return;
  const index = state.tagFilterIds.indexOf(id);
  if (index >= 0) state.tagFilterIds.splice(index, 1);
  else state.tagFilterIds.push(id);
  saveTagFilter();
  renderAll({ resetScroll: false, patch: true });
}

function setTagFilterMode(mode) {
  state.tagFilterMode = mode === 'and' ? 'and' : 'or';
  saveTagFilter();
  renderAll({ resetScroll: false, patch: true });
}

function clearTagFilter() {
  if (!state.tagFilterIds.length) return;
  state.tagFilterIds = [];
  saveTagFilter();
  renderAll({ resetScroll: false, patch: true });
}

function selectAllTagFilter() {
  const ids = tagFilterChoices().map((tag) => tag.id);
  if (!ids.length) return;
  state.tagFilterIds = ids;
  saveTagFilter();
  renderAll({ resetScroll: false, patch: true });
  if (state.tagFilterMode === 'and') toast('交集模式已全选：只会显示同时具备全部标签的媒体');
}

function focusBlockedTag() {
  if (!Object.keys(state.blocks || {}).length) { toast('还没有屏蔽媒体', { type: 'error' }); return; }
  state.tagFilterIds = [BLOCK_TAG_ID];
  state.tagFilterMode = 'or';
  saveTagFilter();
  if (els.tagsDialog && els.tagsDialog.open) els.tagsDialog.close();
  renderAll({ resetScroll: true, patch: true });
  toast('只显示已屏蔽媒体');
}

function openTagFilterSidebar() {
  openTagsDialog();
  requestAnimationFrame(() => {
    const box = document.querySelector('.tag-filter-box');
    if (box) box.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
}

function updateSearchAffordance() {
  if (!els.searchAiBtn || !els.searchInput) return;
  const value = els.searchInput.value.trim();
  const box = els.searchInput.closest('.search-box');
  if (box) box.classList.toggle('has-query', !!value);
  els.searchAiBtn.hidden = !value;
  els.searchAiBtn.title = aiInstalled() ? '按画面语义搜索' : '按画面语义搜索（需要先安装 AI）';
}

function collectRuleEntries(query) {
  return buildEntries({ query, ruleOnly: true, collectOnly: true });
}

function searchSuggestEntries(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const rows = collectRuleEntries(q);
  function rankOf(entry) {
    const name = String(entry.name || '').toLowerCase();
    if (name === q) return 0;
    if (name.startsWith(q)) return 1;
    if (name.includes(q)) return 2;
    const item = entry.cover || (entry.items && entry.items[0]);
    const rel = String((item && item.rel) || '').toLowerCase();
    if (rel.includes(q)) return 3;
    return 4;
  }
  return rows
    .map((entry) => ({ entry, rank: rankOf(entry) + (entry.type === 'stack' ? 0.25 : 0) }))
    .sort((a, b) => a.rank - b.rank || (b.entry.time || 0) - (a.entry.time || 0))
    .map((row) => row.entry);
}

function appendSearchHighlight(parent, text, query) {
  const value = String(text || '');
  const q = String(query || '').toLowerCase();
  if (!q) { parent.append(document.createTextNode(value)); return; }
  const lower = value.toLowerCase();
  let from = 0;
  let at = lower.indexOf(q);
  if (at < 0) { parent.append(document.createTextNode(value)); return; }
  while (at >= 0) {
    if (at > from) parent.append(document.createTextNode(value.slice(from, at)));
    const mark = document.createElement('mark');
    mark.textContent = value.slice(at, at + q.length);
    parent.append(mark);
    from = at + q.length;
    at = lower.indexOf(q, from);
  }
  if (from < value.length) parent.append(document.createTextNode(value.slice(from)));
}

function suggestionDirectory(item) {
  const rel = String((item && item.rel) || '');
  const parts = rel.split(/[\\/]/).filter(Boolean);
  parts.pop();
  return parts.join(' / ');
}

function suggestionMeta(entry) {
  if (entry.type === 'stack') {
    const images = entry.items.filter((item) => item.kind === 'image').length;
    const videos = entry.items.filter((item) => item.kind === 'video').length;
    const bits = [];
    if (images) bits.push(images + ' 图');
    if (videos) bits.push(videos + ' 视频');
    const dir = suggestionDirectory(entry.cover);
    if (dir) bits.push(dir);
    return bits.join(' · ');
  }
  const item = entry.cover;
  const dir = suggestionDirectory(item);
  const bits = [item.kind === 'video' ? '视频' : '图片'];
  if (dir) bits.push(dir);
  return bits.join(' · ');
}

function hydrateSuggestionThumb(box, item) {
  const img = document.createElement('img');
  img.alt = '';
  img.decoding = 'async';
  box.append(img);
  getThumb(item, { priority: true }).then((url) => {
    if (!url || !img.isConnected) return;
    img.onload = () => box.classList.add('has-thumb');
    img.src = url;
  }).catch(() => {});
}

function makeSearchSuggestRow(entry, index, query) {
  const button = el('button', 'search-suggest-row');
  button.type = 'button';
  button.dataset.suggestIndex = String(index);
  button.setAttribute('role', 'option');
  const thumb = el('div', 'search-suggest-thumb');
  thumb.append(icon(entry.type === 'stack' ? 'stack' : (entry.cover.kind === 'video' ? 'video' : 'image')));
  hydrateSuggestionThumb(thumb, entry.cover);
  const text = el('div', 'search-suggest-text');
  const name = el('strong', 'search-suggest-name');
  appendSearchHighlight(name, entry.name, query);
  text.append(name, el('span', 'search-suggest-meta', suggestionMeta(entry)));
  button.append(thumb, text, el('span', 'search-suggest-tag', entry.type === 'stack' ? '分组' : (entry.cover.kind === 'video' ? '视频' : '图片')));
  return button;
}

function renderSearchSuggest(query) {
  const text = String(query || '').trim();
  if (!els.searchSuggest) return;
  if (!text) { closeSearchSuggest(); return; }
  const found = searchSuggestEntries(text);
  const rows = found.slice(0, 6);
  searchSuggestState = { open: true, query: text, rows, total: found.length, active: -1 };
  const box = els.searchSuggest;
  box.replaceChildren();
  const head = el('div', 'search-suggest-head');
  head.append(el('span', '', '文件名匹配'), el('span', '', found.length + ' 项'));
  box.append(head);
  if (rows.length) {
    rows.forEach((entry, index) => box.append(makeSearchSuggestRow(entry, index, text)));
    if (found.length > rows.length) {
      const all = el('button', 'search-suggest-row search-suggest-all');
      all.type = 'button';
      all.dataset.suggestAll = '1';
      all.append(document.createTextNode('查看全部 ' + found.length + ' 项'));
      box.append(all);
    }
  } else {
    box.append(el('p', 'search-suggest-empty', '没有匹配的文件名，可以试试按画面语义搜索。'));
  }
  box.append(el('div', 'search-suggest-sep'));
  const semantic = el('button', 'search-suggest-row search-suggest-semantic');
  semantic.type = 'button';
  semantic.dataset.suggestSemantic = '1';
  const ai = el('div', 'search-suggest-ai');
  ai.append(icon('sparkles'));
  const copy = el('div', 'search-suggest-text');
  copy.append(el('strong', 'search-suggest-name', '按照语义搜索「' + text + '」'));
  copy.append(el('span', 'search-suggest-meta', aiInstalled() && aiEnabled() ? '用 SigLIP2 理解画面内容，边扫描边出结果' : '需要先在 AI 语义面板安装模型'));
  semantic.append(ai, copy, el('span', 'search-suggest-tag', 'AI'));
  box.append(semantic);
  const mapRow = el('button', 'search-suggest-row search-suggest-map');
  mapRow.type = 'button';
  mapRow.dataset.suggestMap = '1';
  const mapIcon = el('div', 'search-suggest-ai');
  mapIcon.append(icon('map'));
  const mapCopy = el('div', 'search-suggest-text');
  mapCopy.append(el('strong', 'search-suggest-name', '在相似性地图中高亮「' + text + '」'));
  mapCopy.append(el('span', 'search-suggest-meta', '打开语义地图，标出查询落点和最接近的画面'));
  mapRow.append(mapIcon, mapCopy, el('span', 'search-suggest-tag', '地图'));
  box.append(mapRow);
  const foot = el('div', 'search-suggest-foot');
  foot.append(el('span', '', '↑↓ 选择'), el('span', '', 'Enter 打开'), el('span', '', 'Esc 关闭'));
  box.append(foot);
  box.hidden = false;
  els.searchInput.setAttribute('aria-expanded', 'true');
}

function closeSearchSuggest() {
  if (els.searchSuggest) {
    els.searchSuggest.hidden = true;
    els.searchSuggest.replaceChildren();
  }
  if (els.searchInput) els.searchInput.setAttribute('aria-expanded', 'false');
  searchSuggestState = { open: false, query: '', rows: [], total: 0, active: -1 };
}

function setSearchSuggestActive(index) {
  const count = searchSuggestState.rows.length;
  if (index < 0 || index > count + 1) return;
  searchSuggestState.active = index;
  if (!els.searchSuggest) return;
  Array.from(els.searchSuggest.querySelectorAll('[data-suggest-index]')).forEach((row) => {
    row.classList.toggle('is-active', Number(row.getAttribute('data-suggest-index')) === index);
  });
  const semantic = els.searchSuggest.querySelector('[data-suggest-semantic]');
  if (semantic) semantic.classList.toggle('is-active', index === count);
  const mapRow = els.searchSuggest.querySelector('[data-suggest-map]');
  if (mapRow) mapRow.classList.toggle('is-active', index === count + 1);
}

function moveSearchSuggest(delta) {
  const count = searchSuggestState.rows.length;
  const total = count + 2;
  let next = searchSuggestState.active;
  if (next < 0) next = delta > 0 ? 0 : count + 1;
  else next = (next + delta + total) % total;
  setSearchSuggestActive(next);
}

function triggerSemanticFromSuggest(query) {
  const text = String(query || '').trim();
  if (!text) return;
  closeSearchSuggest();
  clearTimeout(searchTimer);
  els.searchInput.value = text;
  state.query = text;
  updateSearchAffordance();
  runSemanticSearch(text);
}

function triggerMapFromSuggest(query) {
  const text = String(query || '').trim();
  if (!text) return;
  closeSearchSuggest();
  clearTimeout(searchTimer);
  els.searchInput.value = text;
  state.query = text;
  updateSearchAffordance();
  openMapTab();
  runMapSearch(text);
}

function applyRuleSearch(value) {
  const text = String(value || '').trim();
  closeSearchSuggest();
  clearTimeout(searchTimer);
  els.searchInput.value = text;
  state.query = text;
  if (state.semantic.active || state.semantic.loading || state.semantic.error) resetSemanticState();
  updateSearchAffordance();
  renderAll({ resetScroll: true, patch: true });
}

function chooseSearchEntry(entry, query) {
  if (!entry) return;
  applyRuleSearch(query);
  openEntry(entry);
}

function activateSearchSuggestRow(index) {
  if (index === searchSuggestState.rows.length + 1) {
    triggerMapFromSuggest(searchSuggestState.query);
    return;
  }
  if (index >= searchSuggestState.rows.length) {
    triggerSemanticFromSuggest(searchSuggestState.query);
    return;
  }
  const entry = searchSuggestState.rows[index];
  if (entry) chooseSearchEntry(entry, searchSuggestState.query);
  else applyRuleSearch(els.searchInput.value);
}

function resetSemanticState() {
  if (semanticStreamController) {
    try { semanticStreamController.abort(); } catch (err) { /* ignore */ }
    semanticStreamController = null;
  }
  clearTimeout(semanticRenderTimer);
  semanticRenderTimer = 0;
  state.semantic.active = false;
  state.semantic.loading = false;
  state.semantic.query = '';
  state.semantic.rows = [];
  state.semantic.all.clear();
  state.semantic.scanned = 0;
  state.semantic.total = 0;
  state.semantic.topScore = 0;
  state.semantic.cutoff = 0;
  state.semantic.error = '';
  state.semantic.token += 1;
  updateSemanticBar();
}

function semanticThresholdPercent() {
  return Math.round(clamp(Number(state.semantic.threshold) || 0.6, 0.25, 0.95) * 100);
}

function recomputeSemanticRows() {
  const rows = Array.from(state.semantic.all.values());
  let top = 0;
  for (const row of rows) {
    if (Number(row.score) > top) top = Number(row.score);
  }
  const cutoff = top > 0 ? Math.max(0.015, top * clamp(state.semantic.threshold, 0.25, 0.95)) : 0;
  state.semantic.topScore = top;
  state.semantic.cutoff = cutoff;
  state.semantic.rows = rows
    .filter((row) => Number(row.score) >= cutoff && aiRowVisible(row))
    .sort((a, b) => Number(b.score) - Number(a.score))
    .slice(0, 200);
}

function trimSemanticCandidates() {
  const all = state.semantic.all;
  if (all.size <= SEMANTIC_MAX_CANDIDATES) return;
  const keep = Array.from(all.values())
    .sort((a, b) => Number(b.score) - Number(a.score))
    .slice(0, SEMANTIC_MAX_CANDIDATES);
  all.clear();
  keep.forEach((row) => all.set(String(row.id), row));
}

function scheduleSemanticRender() {
  if (semanticRenderTimer) return;
  semanticRenderTimer = setTimeout(() => {
    semanticRenderTimer = 0;
    if (state.semantic.active) renderAll({ resetScroll: false, patch: true });
  }, 120);
}

function consumeSemanticEvent(event, token) {
  if (token !== state.semantic.token) return;
  if (!event || typeof event !== 'object') return;
  if (event.type === 'start') {
    state.semantic.total = Number(event.total) || 0;
    state.semantic.scanned = 0;
    updateSemanticBar();
    return;
  }
  if (event.type === 'batch') {
    for (const row of event.items || []) {
      if (row && row.id) state.semantic.all.set(String(row.id), row);
    }
    state.semantic.scanned = Number(event.scanned) || state.semantic.scanned;
    state.semantic.total = Number(event.total) || state.semantic.total;
    if (!state.semantic.active) {
      state.semantic.active = true;
      if (state.type === 'stack') state.type = 'all';
    }
    trimSemanticCandidates();
    recomputeSemanticRows();
    updateSemanticBar();
    scheduleSemanticRender();
    return;
  }
  if (event.type === 'done') {
    state.semantic.loading = false;
    state.semantic.active = true;
    state.semantic.scanned = Number(event.scanned) || state.semantic.scanned;
    state.semantic.total = Number(event.total) || state.semantic.total;
    recomputeSemanticRows();
    clearTimeout(semanticRenderTimer);
    semanticRenderTimer = 0;
    updateSemanticBar();
    updateSearchAffordance();
    renderAll({ resetScroll: false, patch: true });
    return;
  }
  if (event.type === 'error') throw new Error(event.error || '语义搜索失败');
}

function updateSemanticBar() {
  if (!els.semanticBar) return;
  const semantic = state.semantic;
  const show = !!(semantic.active || semantic.loading || semantic.error);
  els.semanticBar.hidden = !show;
  if (!show) return;
  els.semanticBar.classList.toggle('is-error', !!semantic.error);
  els.semanticBar.classList.toggle('is-loading', !!semantic.loading);
  const icon = els.semanticBar.querySelector('.semantic-icon .icon');
  if (icon) icon.classList.toggle('spin', !!semantic.loading);
  const count = semantic.rows.length;
  const percent = semanticThresholdPercent();
  if (semantic.loading) {
    els.semanticTitle.textContent = count ? '按画面找到 ' + count + ' 项…' : '正在按画面搜索「' + semantic.query + '」…';
    els.semanticMeta.textContent = semantic.total
      ? '已扫描 ' + semantic.scanned + ' / ' + semantic.total + ' 项' + (count ? ' · 结果边出现边调整顺序' : ' · 有命中就立刻显示')
      : '正在加载模型；第一次搜索需要一点时间。';
  } else if (semantic.error) {
    els.semanticTitle.textContent = '语义搜索没有完成';
    els.semanticMeta.textContent = semantic.error;
  } else if (count) {
    els.semanticTitle.textContent = '按画面找到 ' + count + ' 项';
    els.semanticMeta.textContent = '查询「' + semantic.query + '」· 门槛为最佳匹配的 ' + percent + '% · 按相似度排序';
  } else {
    els.semanticTitle.textContent = '没有达到门槛的画面';
    els.semanticMeta.textContent = semantic.total
      ? '已扫描 ' + semantic.scanned + ' / ' + semantic.total + ' 项 · 当前门槛 ' + percent + '%，可以调低门槛或换一种描述。'
      : '换一种更具体的描述试试，例如颜色、场景或物体。';
  }
  els.semanticRetryBtn.hidden = !semantic.error;
  els.semanticClearBtn.textContent = semantic.active ? '返回普通浏览' : (semantic.loading ? '取消' : '关闭');
  if (els.semanticThresholdWrap) {
    els.semanticThresholdWrap.hidden = !(semantic.active || semantic.loading) || !semantic.total;
  }
  if (els.semanticThreshold) els.semanticThreshold.value = String(percent);
  if (els.semanticThresholdValue) els.semanticThresholdValue.textContent = percent + '%';
}

function clearSemanticSearch(options = {}) {
  resetSemanticState();
  if (options.clearInput !== false && els.searchInput) {
    els.searchInput.value = '';
    state.query = '';
  }
  updateSearchAffordance();
  renderAll({ resetScroll: true });
}

async function runSemanticSearch(query) {
  const text = String(query === undefined ? els.searchInput.value : query).trim();
  if (text) warmAiText();
  if (!text) { els.searchInput.focus(); return; }
  if (!state.library) { toast('先添加一个媒体源', { type: 'error' }); return; }
  if (!aiEnabled()) {
    toast('请先在设置里开启 AI 语义模块');
    openAiDialog();
    return;
  }
  if (!aiInstalled()) {
    toast('请先在 AI 语义面板里安装运行环境和模型');
    openAiDialog();
    return;
  }
  if (semanticStreamController) {
    try { semanticStreamController.abort(); } catch (err) { /* ignore */ }
  }
  const controller = new AbortController();
  semanticStreamController = controller;
  const token = ++state.semantic.token;
  state.semantic.query = text;
  state.semantic.loading = true;
  state.semantic.active = false;
  state.semantic.error = '';
  state.semantic.rows = [];
  state.semantic.all.clear();
  state.semantic.scanned = 0;
  state.semantic.total = 0;
  state.semantic.topScore = 0;
  state.semantic.cutoff = 0;
  updateSemanticBar();
  updateSearchAffordance();
  try {
    const response = await fetch('/api/ai/search-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: text, limit: 120 }),
      signal: controller.signal
    });
    if (!response.ok) {
      let message = '语义搜索失败';
      try {
        const data = await response.json();
        if (data && data.error) message = data.error;
      } catch (err) { /* ignore */ }
      throw new Error(message);
    }
    if (!response.body) throw new Error('当前环境不支持流式结果');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) consumeSemanticEvent(JSON.parse(line), token);
        index = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) consumeSemanticEvent(JSON.parse(buffer.trim()), token);
    if (token !== state.semantic.token) return;
    if (state.semantic.loading) {
      state.semantic.loading = false;
      state.semantic.active = state.semantic.scanned > 0 || state.semantic.all.size > 0;
      recomputeSemanticRows();
      updateSemanticBar();
      updateSearchAffordance();
      renderAll({ resetScroll: false, patch: true });
    }
  } catch (err) {
    if (token !== state.semantic.token) return;
    if (err.name === 'AbortError') return;
    const message = err.message || '语义搜索失败';
    state.semantic.loading = false;
    state.semantic.active = state.semantic.all.size > 0;
    state.semantic.error = message;
    recomputeSemanticRows();
    updateSemanticBar();
    updateSearchAffordance();
    renderAll({ resetScroll: false, patch: true });
    toast(message, { type: 'error' });
  } finally {
    if (semanticStreamController === controller) semanticStreamController = null;
  }
}

function buildEntries(options = {}) {
  const library = state.library;
  if (!library) {
    if (!options.collectOnly) state.entries = [];
    return [];
  }
  const type = state.type;
  const query = String(options.query !== undefined ? options.query : state.query).toLowerCase();
  const showBlocked = blockedVisible();
  const likedOnly = type === 'favorite';
  if (!options.ruleOnly && state.semantic.active) {
    const entries = [];
    const seen = new Set();
    for (const row of state.semantic.rows) {
      const item = state.itemMap.get(row.id);
      if (!item || seen.has(item.id)) continue;
      if (!showBlocked && state.blocks[item.id]) continue;
      if (likedOnly && !state.likes[item.id]) continue;
      if ((type === 'image' || type === 'video') && item.kind !== type) continue;
      if (!itemMatchesTagFilter(item)) continue;
      seen.add(item.id);
      entries.push({
        type: 'item', key: 'item:' + item.id, item, items: [item], cover: item,
        time: itemTime(item), name: item.name, size: item.size || 0, duration: item.duration || 0,
        score: row.score
      });
    }
    if (options.collectOnly) return entries;
    state.entries = entries;
    return entries;
  }
  const items = (library.items || []).filter((item) => {
    if (!showBlocked && state.blocks[item.id]) return false;
    if (likedOnly && !state.likes[item.id]) return false;
    if ((type === 'image' || type === 'video') && item.kind !== type) return false;
    if (!itemMatchesTagFilter(item)) return false;
    if (!matchesQuery(item, query) && !matchesStackQuery(item, query)) return false;
    return true;
  });

  const byStack = new Map();
  for (const item of items) {
    if (item.stackId && state.stackMap.has(item.stackId)) {
      if (!byStack.has(item.stackId)) byStack.set(item.stackId, []);
      byStack.get(item.stackId).push(item);
    }
  }

  const entries = [];
  const consumed = new Set();
  for (const [stackId, stackItems] of byStack) {
    const stack = state.stackMap.get(stackId);
    if (!stack) continue;
    if (type === 'stack' || type === 'all' || type === 'image' || type === 'video' || type === 'favorite') {
      const cover = stackItems.find((item) => item.id === stack.coverId) || stackItems[0];
      const times = stackItems.map(itemTime);
      entries.push({
        type: 'stack',
        key: 'stack:' + stackId,
        stack,
        items: stackItems,
        cover,
        time: Math.max(...times),
        name: stack.label || baseName(stackItems[0].path),
        size: stackItems.reduce((sum, item) => sum + (item.size || 0), 0),
        duration: Math.max(...stackItems.map((item) => item.duration || 0))
      });
      stackItems.forEach((item) => consumed.add(item.id));
    }
  }

  if (type !== 'stack') {
    for (const item of items) {
      if (consumed.has(item.id)) continue;
      entries.push({
        type: 'item', key: 'item:' + item.id, item, items: [item], cover: item,
        time: itemTime(item), name: item.name, size: item.size || 0, duration: item.duration || 0
      });
    }
  }

  sortEntries(entries);
  if (options.collectOnly) return entries;
  state.entries = entries;
  return entries;
}

function sortEntries(entries) {
  const sort = state.sort;
  if (sort === 'random') {
    for (let i = entries.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    return;
  }
  if (sort === 'name') {
    entries.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN', { numeric: true, sensitivity: 'base' }));
    return;
  }
  if (sort === 'size') { entries.sort((a, b) => b.size - a.size); return; }
  if (sort === 'duration') { entries.sort((a, b) => b.duration - a.duration); return; }
  if (sort === 'oldest') { entries.sort((a, b) => a.time - b.time); return; }
  entries.sort((a, b) => b.time - a.time);
}

function renderAll(options = {}) {
  if (!options.patch) {
    closeStackPopover(0);
    closeTagPopover(0);
  }
  if (!state.library) { buildEntries(); updateStatus(); showWelcome(); return; }
  if (state.type === 'map') {
    buildEntries();
    updateFilters();
    renderMapTab();
    updateStatus();
    return;
  }
  hideMapLayer();
  const scrollTop = els.grid.parentElement ? els.grid.parentElement.scrollTop : 0;
  const previousRendered = state.rendered || 0;
  buildEntries();
  updateFilters();
  if (options.patch) renderGridPatch();
  else renderGrid();
  updateEmpty();
  updateStatus();
  const main = document.getElementById('main');
  if (options.resetScroll) main.scrollTop = 0;
  else if (options.patch && previousRendered && state.rendered < previousRendered * 0.5) main.scrollTop = 0;
  else main.scrollTop = scrollTop;
}

function updateFilters() {
  $$('#typeChips [data-type]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-type') === state.type);
  });
  els.sortSelect.value = state.sort;
  els.sortSelect.disabled = !!state.semantic.active;
  els.sortSelect.title = state.semantic.active ? '语义结果按画面相似度排序' : '排序';
  renderTagFilter();
  $$('#densityButtons [data-size]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-size') === state.settings.gridSize);
  });
  $$('#layoutButtons [data-layout]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-layout') === (state.settings.gridLayout === 'flow' ? 'flow' : 'grid'));
  });
  els.showBlockedBtn.classList.toggle('active', !!state.settings.showBlocked);
  els.organizeBtn.classList.toggle('active', state.selectMode);
}

function updateEmpty() {
  if (!state.library) { showWelcome(); return; }
  els.welcome.hidden = true;
  if (!state.entries.length) {
    if (state.semantic.active) {
      const percent = semanticThresholdPercent();
      const hint = state.semantic.rows.length
        ? '当前筛选条件下没有结果，换一个类型或标签试试。'
        : (state.semantic.all.size
          ? '已扫描 ' + state.semantic.scanned + ' / ' + state.semantic.total + ' 项，当前门槛 ' + percent + '% 没有命中。调低门槛或换一种描述。'
          : '换一种更具体的描述试试，例如颜色、场景或物体。');
      showEmpty('没有达到门槛的画面', hint, { semantic: true });
      return;
    }
    const sources = state.sources || [];
    const enabled = sources.filter((source) => source.enabled);
    if (!sources.length) {
      showEmpty('还没有媒体源', '先添加一个文件夹，HolyPlayer 会递归扫描里面的图片和视频。');
    } else if (!enabled.length) {
      showEmpty('所有媒体源都已停用', '点右上角的媒体源按钮，勾选要加入媒体库的源。文件不会被移动或删除。');
    } else if (state.library.items && state.library.items.length) {
      if (state.query) showEmpty('没有匹配的媒体', '试着换一个关键词，或者清除筛选条件。');
      else if (state.type === 'favorite') showEmpty('还没有喜欢的媒体', '在卡片或播放页点一下心形按钮，就会出现在这里。');
      else if (state.type === 'stack') showEmpty('没有识别到分组', '同一目录下文件名相近、拍摄时间接近的媒体会自动归组。');
      else showEmpty('没有符合筛选的媒体', '换一个筛选条件试试。');
    } else {
      showEmpty('媒体源里没有媒体', '支持 JPG、PNG、WebP、GIF、AVIF、BMP 和常见视频格式。可以在媒体源里添加文件夹，或重新扫描。');
    }
    return;
  }
  els.emptyState.hidden = true;
  els.grid.hidden = false;
  els.gridSentinel.hidden = false;
}

function updateStatus() {
  const library = state.library;
  if (!library) {
    els.statText.textContent = '准备就绪';
    return;
  }
  const total = (library.items || []).length;
  const stacks = (library.stacks || []).length;
  const liked = Object.keys(state.likes).length;
  const blocked = Object.keys(state.blocks).length;
  const entries = state.entries.length;
  const allSources = state.sources || [];
  const enabledSources = allSources.filter((source) => source.enabled).length;
  if (allSources.length && !enabledSources) {
    els.statText.textContent = '所有媒体源已停用';
    return;
  }
  const sourceInfo = enabledSources > 1 ? ' · ' + enabledSources + ' 个源' : '';
  if (state.type === 'map') {
    const points = mapVisiblePoints();
    const clusters = mapClusters(points);
    els.statText.textContent = mapActiveData()
      ? '相似性地图 · ' + points.length + ' 个点 · ' + clusters.length + ' 簇' + sourceInfo
      : '相似性地图 · 等待生成' + sourceInfo;
    return;
  }
  if (state.semantic.active) {
    const found = state.semantic.rows.length;
    const suffix = entries !== found ? ' / ' + found : '';
    const progress = state.semantic.loading
      ? ' · 扫描中 ' + state.semantic.scanned + ' / ' + state.semantic.total
      : ' · 门槛 ' + semanticThresholdPercent() + '% · 按相似度排序';
    els.statText.textContent = entries + ' 个语义结果' + suffix + progress + sourceInfo;
    return;
  }
  if (entries !== total || state.query) {
    els.statText.textContent = entries + ' 个卡片 · ' + total + ' 项媒体 · ' + stacks + ' 组' + sourceInfo;
  } else {
    els.statText.textContent = total + ' 项媒体 · ' + stacks + ' 组 · 喜欢 ' + liked + ' · 屏蔽 ' + blocked + sourceInfo;
  }
}

function recordStat(item, event) {
  if (!item || !item.id) return;
  const field = { play: 'plays', open: 'opens', skip: 'skips' }[event];
  if (!field) return;
  const id = String(item.id);
  const stat = state.mediaStats[id] || (state.mediaStats[id] = {
    plays: 0, opens: 0, skips: 0, lastPlayedAt: 0, lastOpenedAt: 0, lastSkippedAt: 0
  });
  stat[field] = (Number(stat[field]) || 0) + 1;
  stat[event === 'play' ? 'lastPlayedAt' : (event === 'open' ? 'lastOpenedAt' : 'lastSkippedAt')] = Date.now();
  if (event === 'play') state.lastPlayedId = id;
  player.stats = state.mediaStats;
  if (player.isOpen && player.item && player.item.id === id) player.renderInfo();
  api('/api/stats', { body: { id, event } }).catch(() => {});
}

function recordOpen(item) {
  recordStat(item, 'open');
}

function renderGrid() {
  stopAllHoverPreviews();
  closeTagPopover(0);
  closeStackPopover(0);
  if (cardDetail && !cardDetail.hidden) closeCardDetail();
  if (thumbObserver) thumbObserver.disconnect();
  els.grid.replaceChildren();
  state.rendered = 0;
  els.loadingMore.hidden = true;
  els.grid.dataset.size = state.settings.gridSize;
  els.grid.dataset.layout = state.settings.gridLayout === 'flow' ? 'flow' : 'grid';
  els.grid.style.height = '';
  if (!state.entries.length) return;
  renderMore();
}

function entryRenderSignature(entry) {
  const cover = entry.cover;
  const ids = entry.items.map((item) => item.id).sort().join(',');
  const tags = entry.type === 'stack'
    ? tagsOfItems(entry.items).map((info) => info.tag.id + (info.manual ? 'm' : 'w')).join(',')
    : '';
  return [
    entry.key,
    entry.name,
    cover ? cover.id : '',
    cover ? cover.width || 0 : 0,
    cover ? cover.height || 0 : 0,
    ids,
    entry.time,
    entry.size,
    entry.duration,
    cover && state.likes[cover.id] ? 'L' : '',
    cover && state.blocks[cover.id] ? 'B' : '',
    tags
  ].join('|');
}

// Grouping changes touch only a few cards. Rebuilding the whole grid makes every
// thumbnail fade/slide in again, which reads as a full page refresh. Reuse the
// existing DOM nodes and only replace cards whose entry actually changed.
function renderGridPatch() {
  if (cardDetail && !cardDetail.hidden) closeCardDetail();
  els.grid.dataset.size = state.settings.gridSize;
  els.grid.dataset.layout = state.settings.gridLayout === 'flow' ? 'flow' : 'grid';
  els.grid.style.height = '';
  if (!state.entries.length) {
    if (thumbObserver) thumbObserver.disconnect();
    els.grid.replaceChildren();
    state.rendered = 0;
    els.loadingMore.hidden = true;
    return;
  }

  const existing = new Map();
  for (const card of Array.from(els.grid.children)) {
    if (card.dataset && card.dataset.key) existing.set(card.dataset.key, card);
  }
  // Grouping keeps almost the same list, so preserve how far the user scrolled.
  // A filter or search reorders/replaces the list; keeping hundreds of old cards
  // would rebuild them synchronously and freeze the grid. Drop back to the first
  // screenful when overlap is low.
  const keepCount = Math.min(state.entries.length, Math.max(state.rendered || 0, 60));
  let overlap = 0;
  for (let i = 0; i < keepCount; i += 1) {
    if (existing.has(state.entries[i].key)) overlap += 1;
  }
  const preserveScroll = state.rendered > 0 && overlap / Math.max(1, keepCount) >= 0.5;
  const targetCount = preserveScroll ? keepCount : Math.min(60, state.entries.length);

  const desired = [];
  for (let i = 0; i < targetCount; i += 1) {
    const entry = state.entries[i];
    const sig = entryRenderSignature(entry);
    let card = existing.get(entry.key);
    if (card && !card._renderSig) card._renderSig = card._entry ? entryRenderSignature(card._entry) : '';
    if (!card || card._renderSig !== sig) {
      card = createCard(entry, i);
      card._renderSig = sig;
    }
    desired.push(card);
  }

  // Remove stale/changed cards first, leaving unaffected nodes in place. Inserting
  // new cards before them does not count as a remove+insert, so their thumbnail
  // and entry animation are not restarted.
  const desiredByKey = new Map(desired.map((card) => [card.dataset.key, card]));
  for (const child of Array.from(els.grid.children)) {
    if (desiredByKey.get(child.dataset.key) === child) continue;
    if (tagPopoverCard === child) closeTagPopover(0);
    if (stackPopoverSourceCard === child) closeStackPopover(0);
    if (hoverStageCard === child) stopAllHoverPreviews();
    else if (child.classList.contains('previewing')) stopHoverPreview(child);
    child.remove();
  }
  for (let i = 0; i < desired.length; i += 1) {
    const card = desired[i];
    if (els.grid.children[i] !== card) els.grid.insertBefore(card, els.grid.children[i] || null);
  }
  while (els.grid.children.length > desired.length) els.grid.lastElementChild.remove();

  state.rendered = desired.length;
  els.loadingMore.hidden = desired.length >= state.entries.length;
  if (thumbObserver) thumbObserver.disconnect();
  setupThumbObserver();
  if (els.grid.dataset.layout === 'flow') layoutFlowGrid();
}

function renderMore() {
  if (!state.entries.length) return;
  if (state.rendered >= state.entries.length) { els.loadingMore.hidden = true; return; }
  const start = state.rendered;
  // The first screenful needs 60 cards; later batches stay smaller so scrolling
  // does not produce a 100ms+ main-thread task on large libraries.
  const batch = start === 0 ? 60 : 36;
  const end = Math.min(state.entries.length, start + batch);
  const fragment = document.createDocumentFragment();
  for (let i = start; i < end; i += 1) {
    fragment.append(createCard(state.entries[i], i));
  }
  els.grid.append(fragment);
  state.rendered = end;
  setupThumbObserver();
  if (els.grid.dataset.layout === 'flow') layoutFlowGrid();
  els.loadingMore.hidden = end >= state.entries.length;
}

const FLOW_CARD_MIN = { small: 148, medium: 206, large: 292 };
const FLOW_GAP = { small: 13, medium: 18, large: 22 };

function layoutFlowGrid() {
  const grid = els.grid;
  if (!grid) return;
  const cards = $$('.card', grid);
  if (!cards.length) { grid.style.height = ''; return; }
  const cs = getComputedStyle(grid);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  const size = state.settings.gridSize || 'medium';
  const gap = FLOW_GAP[size] || 18;
  const minW = FLOW_CARD_MIN[size] || 206;
  const contentW = Math.max(120, grid.clientWidth - padL - padR);
  const cols = Math.max(1, Math.floor((contentW + gap) / (minW + gap)));
  const colW = (contentW - gap * (cols - 1)) / cols;
  const heights = new Array(cols).fill(0);
  for (const card of cards) {
    const aspect = card._aspect > 0 ? card._aspect : 1.08;
    const h = Math.max(64, Math.round(colW / aspect));
    let col = 0;
    for (let i = 1; i < cols; i += 1) if (heights[i] < heights[col]) col = i;
    card.style.width = Math.round(colW) + 'px';
    card.style.height = h + 'px';
    card.style.left = Math.round(padL + col * (colW + gap)) + 'px';
    card.style.top = Math.round(padT + heights[col]) + 'px';
    heights[col] += h + gap;
  }
  const maxH = Math.max(...heights) - gap;
  grid.style.height = Math.round(padT + maxH + padB) + 'px';
}

const relayoutFlow = debounce(() => {
  if (els.grid && els.grid.dataset.layout === 'flow') layoutFlowGrid();
}, 120);

function setupObservers() {
  sentinelObserver = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) renderMore();
  }, { root: document.getElementById('main'), rootMargin: '600px 0px' });
  sentinelObserver.observe(els.gridSentinel);

  thumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      hydrateCard(entry.target);
    }
  }, { root: document.getElementById('main'), rootMargin: '350px 0px' });
}

function setupThumbObserver() {
  if (!thumbObserver) return;
  $$('.card', els.grid).forEach((card) => thumbObserver.observe(card));
}

function makeBadge(iconName, text, className) {
  const badge = el('span', 'badge' + (className ? ' ' + className : ''));
  if (iconName) badge.append(icon(iconName));
  if (text) badge.append(document.createTextNode(text));
  return badge;
}

function appendHevcBadge(badges, items, label) {
  if (canPlayHevc) return;
  if (!items.some((item) => isHevcItem(item))) return;
  const badge = makeBadge(null, label, 'badge-warn');
  badge.title = 'HEVC/H.265 编码，当前浏览器无法解码，需要 Microsoft Edge';
  badges.append(badge);
}

function tagModeOf(itemId, tagId) {
  const map = state.itemTags[itemId];
  return map && map[tagId] ? map[tagId] : '';
}

// A Stack speaks for the group: only tags shared by every member are shown on
// the Stack card. Individual members may still keep their own extra tags; those
// appear when the child itself is opened or tagged.
function tagsOfItems(items) {
  if (!items || !items.length) return [];
  const ids = items.map((item) => item.id);
  const total = ids.length;
  const out = [];
  for (const tag of state.tags) {
    let manual = 0;
    let weak = 0;
    for (const id of ids) {
      const mode = tagModeOf(id, tag.id);
      if (mode === 'manual') manual += 1;
      else if (mode === 'weak') weak += 1;
    }
    if (manual === total) out.push({ tag, manual: total, weak: 0, total });
    else if (manual + weak === total) out.push({ tag, manual: 0, weak: total, total });
  }
  return out;
}

function tagSessionKey(entry) {
  const ids = ((entry && entry.items) || []).map((item) => item.id).filter(Boolean).sort();
  return ids.join('|');
}

function clearTagSuggestionSession() {
  tagSuggestionSession = null;
  flushTagSessionWeakTags();
}

function noteTagSessionTouched(items) {
  for (const item of items || []) {
    if (item && item.id) tagSessionTouched.add(item.id);
  }
}

function flushTagSessionWeakTags() {
  const ids = [...tagSessionTouched];
  tagSessionTouched = new Set();
  if (!ids.length) return;
  api('/api/tags', { body: { action: 'clear-weak-media', ids } }).then((result) => {
    if (!result || !result.ok) return;
    for (const id of ids) {
      const map = state.itemTags[id];
      if (!map) continue;
      for (const [tagId, mode] of Object.entries(map)) {
        if (mode === 'weak') delete map[tagId];
      }
      if (!Object.keys(map).length) delete state.itemTags[id];
    }
    refreshTagViews();
  }).catch(() => {});
}

function entryManualTagIds(entry) {
  const out = new Set();
  for (const item of (entry && entry.items) || []) {
    const map = state.itemTags[item.id] || {};
    for (const [tagId, mode] of Object.entries(map)) {
      if (mode === 'manual') out.add(tagId);
    }
  }
  return out;
}

// Build a throw-away suggestion set from historical manual co-occurrence.
// Only tags that were manually applied together on another media count; AI weak
// tags are deliberately ignored so the suggestions do not reinforce noise.
// The query is the whole set of manual tags currently on this entry, not just
// the last one. Relevance is a Laplace-smoothed cosine against that set; a
// media carrying several of the current tags contributes proportionally more.
// Smoothing keeps one-off pairs from looking artificially strong, and the final
// cut is a score threshold + top-5 rank rather than a hard co-occurrence count.
function setTagSuggestionSession(entry) {
  tagSuggestionSession = null;
  if (!entry) return;
  const manualOnEntry = entryManualTagIds(entry);
  manualOnEntry.delete(BLOCK_TAG_ID);
  if (!manualOnEntry.size) return;
  const manualMaps = [];
  const tagCounts = new Map();
  for (const map of Object.values(state.itemTags || {})) {
    if (!map) continue;
    let hasManual = false;
    for (const [id, mode] of Object.entries(map)) {
      if (mode !== 'manual') continue;
      hasManual = true;
      tagCounts.set(id, (tagCounts.get(id) || 0) + 1);
    }
    if (hasManual) manualMaps.push(map);
  }
  const counts = new Map();
  const weighted = new Map();
  let sourceWeight = 0;
  for (const map of manualMaps) {
    let hits = 0;
    for (const id of manualOnEntry) {
      if (map[id] === 'manual') hits += 1;
    }
    if (!hits) continue;
    sourceWeight += hits;
    for (const [otherId, mode] of Object.entries(map)) {
      if (mode !== 'manual' || manualOnEntry.has(otherId) || otherId === BLOCK_TAG_ID) continue;
      counts.set(otherId, (counts.get(otherId) || 0) + 1);
      weighted.set(otherId, (weighted.get(otherId) || 0) + hits);
    }
  }
  if (!sourceWeight) return;
  const known = new Set(state.tags.map((tag) => tag.id));
  const rows = [...counts.keys()]
    .filter((id) => known.has(id) && !manualOnEntry.has(id))
    .map((id) => ({
      id,
      count: counts.get(id),
      score: weighted.get(id) / Math.sqrt((sourceWeight + 1) * ((tagCounts.get(id) || 0) + 1))
    }))
    .sort((a, b) => b.score - a.score || b.count - a.count || tagNameById(a.id).localeCompare(tagNameById(b.id), 'zh-Hans-CN'));
  if (!rows.length) return;
  const topScore = rows[0].score;
  const minScore = Math.max(0.15, topScore * 0.3);
  const picked = rows.filter((row) => row.score >= minScore).slice(0, 5);
  if (!picked.length) return;
  const sourceNames = [...manualOnEntry].map((id) => tagNameById(id)).filter(Boolean);
  const sourceLabel = sourceNames.length <= 2
    ? sourceNames.map((name) => '「' + name + '」').join('')
    : '当前 ' + sourceNames.length + ' 个标签';
  tagSuggestionSession = {
    key: tagSessionKey(entry),
    sourceIds: [...manualOnEntry],
    sourceLabel,
    counts: new Map(picked.map((row) => [row.id, row.count])),
    scores: new Map(picked.map((row) => [row.id, row.score]))
  };
}

function tagSuggestionSessionFor(entry) {
  if (!tagSuggestionSession) return null;
  if (tagSuggestionSession.key !== tagSessionKey(entry)) return null;
  return tagSuggestionSession;
}

function suggestedTagIdsFor(entry) {
  const session = tagSuggestionSessionFor(entry);
  return new Set(session ? session.counts.keys() : []);
}

function renderCardTags(items) {
  const found = tagsOfItems(items);
  if (!found.length) return null;
  const row = el('div', 'card-tags');
  for (const info of found.slice(0, 2)) {
    const chip = el('span', 'card-tag' + (info.manual ? '' : ' weak'), info.tag.name);
    chip.style.setProperty('--tag-color', info.tag.color);
    row.append(chip);
  }
  if (found.length > 2) row.append(el('span', 'card-tag-more', '+' + (found.length - 2)));
  return row;
}

function renderCardTagDots(items) {
  const found = tagsOfItems(items);
  if (!found.length) return null;
  const dots = el('div', 'card-tag-dots');
  for (const info of found.slice(0, 7)) {
    const dot = el('span', 'tag-dot' + (info.manual ? '' : ' weak'));
    dot.style.setProperty('--tag-color', info.tag.color);
    dot.title = info.tag.name + (info.manual ? '' : '（弱标签）');
    dots.append(dot);
  }
  if (found.length > 7) dots.append(el('span', 'tag-dot-more', '+' + (found.length - 7)));
  return dots;
}

function renderTagFilter() {
  pruneTagFilter();
  if (!els.tagFilterBtn) return;
  const selected = activeTagFilterIds();
  const chosen = new Set(selected);
  const modeLabel = state.tagFilterMode === 'and' ? '交集' : '并集';
  let label = '全部标签';
  if (selected.length === 1) {
    label = tagNameById(selected[0]);
  } else if (selected.length > 1) {
    label = selected.length + ' 个标签 · ' + modeLabel;
  }
  els.tagFilterBtn.textContent = label;
  els.tagFilterBtn.title = selected.length
    ? '标签筛选：' + label + '（点这里管理）'
    : '按标签筛选：支持交集或并集';
  els.tagFilterBtn.classList.toggle('active', selected.length > 0);

  if (els.tagFilterHint) {
    if (!selected.length) els.tagFilterHint.textContent = '全部媒体';
    else if (selected.length === 1) els.tagFilterHint.textContent = '已选「' + label + '」';
    else els.tagFilterHint.textContent = '已选 ' + selected.length + ' 个 · ' + modeLabel;
  }
  if (els.clearTagFilterBtn) els.clearTagFilterBtn.disabled = !selected.length;
  for (const button of $$('#tagFilterMode [data-filter-mode]')) {
    button.classList.toggle('active', button.getAttribute('data-filter-mode') === state.tagFilterMode);
  }
  if (!els.tagFilterChips) return;
  els.tagFilterChips.replaceChildren();
  for (const tag of tagFilterChoices()) {
    const button = el('button', 'tag-filter-chip' + (chosen.has(tag.id) ? ' on' : '') + (tag.system ? ' is-system' : ''));
    button.type = 'button';
    button.dataset.tagId = tag.id;
    button.style.setProperty('--tag-color', tag.color || TAG_COLORS[0]);
    button.append(el('span', 'tag-dot'), el('span', '', tag.name));
    button.title = chosen.has(tag.id) ? '取消筛选：' + tag.name : '加入筛选：' + tag.name;
    els.tagFilterChips.append(button);
  }
}

async function toggleTagForItems(items, tag, value) {
  if (!items || !items.length || !tag) return;
  tagDockInputActive = false;
  const ids = [...new Set(items.map((item) => item.id))];
  const enabled = !!value;
  const before = JSON.parse(JSON.stringify(state.itemTags || {}));
  const dockCard = tagPopoverCard;
  const dockEntry = tagPopoverEntry;
  for (const id of ids) {
    if (enabled) {
      if (!state.itemTags[id]) state.itemTags[id] = {};
      state.itemTags[id][tag.id] = 'manual';
    } else if (state.itemTags[id]) {
      delete state.itemTags[id][tag.id];
      if (!Object.keys(state.itemTags[id]).length) delete state.itemTags[id];
    }
  }
  refreshTagViews();
  try {
    const result = await api('/api/tags/assign', { body: { ids, tagId: tag.id, value: enabled } });
    applyTagsPayload(result);
  } catch (err) {
    state.itemTags = before;
    refreshTagViews();
    toast(err.message || '无法更新标签', { type: 'error' });
    return;
  }
  if (enabled) noteTagSessionTouched(items);
  setTagSuggestionSession({ items });
  if (player.isOpen) player.renderTags();
  const dockTarget = tagPopoverEntry || dockEntry || (dockCard && dockCard._entry);
  if (dockTarget && tagPopover && !tagPopover.hidden) {
    tagPopoverEntry = dockTarget;
    renderTagDock(dockTarget, tagDockExpanded);
    requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
  }
}

function applyTagsPayload(payload) {
  if (!payload) return;
  if (Array.isArray(payload.tags)) state.tags = payload.tags.slice();
  if (payload.itemTags && typeof payload.itemTags === 'object') state.itemTags = payload.itemTags;
  player.configure({ settings: state.settings, likes: state.likes, blocks: state.blocks, stats: state.mediaStats, tags: state.tags, itemTags: state.itemTags, showBlocked: state.settings.showBlocked });
  refreshTagViews();
}

function refreshTagViews() {
  for (const card of $$('.card', els.grid)) {
    const frame = card.querySelector('.card-frame');
    const entry = card._entry;
    if (!frame || !entry) continue;
    const oldDots = frame.querySelector('.card-tag-dots');
    if (oldDots) oldDots.remove();
    const dots = renderCardTagDots(entry.items);
    if (dots) frame.append(dots);
  }
  for (const button of $$('.stack-item-tag')) {
    const item = state.itemMap.get(button.dataset.id);
    if (item) updateStackItemTagButton(button, item);
  }
  if (els.tagsDialog && els.tagsDialog.open) {
    renderTagList();
    updateTagFeatureCount();
  }
  const dockEntry = tagPopoverEntry || (tagPopoverCard && tagPopoverCard.isConnected ? tagPopoverCard._entry : null);
  if (tagPopover && !tagPopover.hidden && dockEntry) {
    tagPopoverEntry = dockEntry;
    renderTagDock(dockEntry, tagDockExpanded);
    requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
  }
  if (player.isOpen) player.renderTags();
  const previousFilterKey = tagFilterKey();
  renderTagFilter();
  if (tagFilterKey() !== previousFilterKey) renderAll({ resetScroll: false, patch: true });
  else if (state.type === 'map' && mapActiveData()) renderMapTab();
}

function ensureTagPopover() {
  if (tagPopover) return;
  tagPopover = els.tagPopover || document.getElementById('tagPopover');
  tagPopoverList = els.tagPopoverList || document.getElementById('tagPopoverList');
}

function renderTagDock(entry, expanded = tagDockExpanded) {
  if (!tagPopover || !tagPopoverList) return;
  const found = tagsOfItems(entry.items);
  const assignedIds = new Set(found.map((info) => info.tag.id));
  const modeById = new Map(found.map((info) => [info.tag.id, info.manual ? 'manual' : 'weak']));
  const suggestion = tagSuggestionSessionFor(entry);
  const suggested = new Set(suggestion ? suggestion.counts.keys() : []);
  const assigned = state.tags.filter((tag) => assignedIds.has(tag.id));
  const assignedManual = assigned.filter((tag) => modeById.get(tag.id) === 'manual');
  const assignedWeak = assigned.filter((tag) => modeById.get(tag.id) !== 'manual');
  const suggestScore = (tag) => (suggestion && suggestion.scores ? suggestion.scores.get(tag.id) || 0 : 0);
  const suggestedTags = state.tags.filter((tag) => suggested.has(tag.id) && modeById.get(tag.id) !== 'manual')
    .sort((a, b) => suggestScore(b) - suggestScore(a) || a.name.localeCompare(b.name, 'zh-Hans-CN'));
  const otherWeak = assignedWeak.filter((tag) => !suggested.has(tag.id));
  const rest = state.tags.filter((tag) => !assignedIds.has(tag.id) && !suggested.has(tag.id));
  const weakBlock = suggestedTags.concat(otherWeak);
  const visible = expanded || !assigned.length
    ? assignedManual.concat(weakBlock, rest)
    : assignedManual.concat(assignedWeak);
  tagPopoverList.replaceChildren();
  const items = entry.items || [];
  const blockedCount = items.filter((item) => !!state.blocks[item.id]).length;
  const allBlocked = items.length > 0 && blockedCount === items.length;
  const blockRow = el('button', 'tag-dock-row is-system ' + (allBlocked ? 'manual' : blockedCount ? 'weak' : 'none'));
  blockRow.type = 'button';
  blockRow.style.setProperty('--tag-color', BLOCK_TAG.color);
  const blockDot = el('span', 'tag-dot' + (allBlocked ? '' : ' weak'));
  blockDot.style.setProperty('--tag-color', BLOCK_TAG.color);
  blockRow.append(blockDot, el('span', 'tag-dock-name', BLOCK_TAG.name));
  blockRow.title = allBlocked
    ? '点击取消屏蔽' + (items.length > 1 ? '整组' : '')
    : blockedCount ? '部分已屏蔽，点击屏蔽整组' : '点击屏蔽' + (items.length > 1 ? '整组' : '');
  blockRow.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    setBlockForItems(items, !allBlocked);
  });
  tagPopoverList.append(blockRow);
  if (!state.tags.length) {
    if (expanded) appendTagDockAdd(entry);
    else tagPopoverList.append(el('span', 'tag-dock-empty', '还没有标签'));
    return;
  }
  for (const tag of visible) {
    const mode = modeById.get(tag.id) || 'none';
    const isSuggested = mode !== 'manual' && suggested.has(tag.id);
    const displayMode = mode === 'manual' ? 'manual' : (mode === 'weak' || isSuggested ? 'weak' : 'none');
    const row = el('button', 'tag-dock-row ' + displayMode + (isSuggested ? ' is-suggested' : ''));
    row.type = 'button';
    row.style.setProperty('--tag-color', tag.color);
    const dot = el('span', 'tag-dot' + (displayMode === 'manual' ? '' : ' weak'));
    dot.style.setProperty('--tag-color', tag.color);
    row.append(dot, el('span', 'tag-dock-name', tag.name));
    if (isSuggested) row.append(el('span', 'tag-suggest-mark', '建议'));
    const coCount = suggestion ? suggestion.counts.get(tag.id) || 0 : 0;
    const coScore = suggestScore(tag);
    row.title = mode === 'manual'
      ? '点击移除这个标签'
      : isSuggested
        ? '常与' + suggestion.sourceLabel + '一起打（' + coCount + ' 次 · 相关度 ' + Math.round(coScore * 100) + '%）· 点击确认'
        : mode === 'weak' ? '弱标签：点击确认并转为手动标签' : '点击打上标签';
    row.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      toggleTagForItems(entry.items, tag, mode !== 'manual');
    });
    tagPopoverList.append(row);
  }
  if (expanded) appendTagDockAdd(entry);
}

function appendTagDockAdd(entry) {
  if (!tagPopoverList) return;
  if (tagDockInputActive) {
    const input = el('input', 'tag-dock-input');
    input.type = 'text';
    input.maxLength = 24;
    input.placeholder = '输入新标签，回车添加';
    input.spellcheck = false;
    input.addEventListener('keydown', (event) => handleTagDockInput(event, entry, input));
    tagPopoverList.append(input);
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
    return;
  }
  const row = el('button', 'tag-dock-row tag-dock-add');
  row.type = 'button';
  row.append(icon('plus'), el('span', 'tag-dock-name', '新建标签'));
  row.title = '直接输入一个新标签，并打在当前媒体上';
  row.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    startTagDockAdd(entry);
  });
  tagPopoverList.append(row);
}

function startTagDockAdd(entry) {
  tagDockInputActive = true;
  if (tagPopoverList) {
    tagPopoverList.querySelector('.tag-dock-add')?.remove();
    const input = el('input', 'tag-dock-input');
    input.type = 'text';
    input.maxLength = 24;
    input.placeholder = '输入新标签，回车添加';
    input.spellcheck = false;
    input.addEventListener('keydown', (event) => handleTagDockInput(event, entry, input));
    tagPopoverList.append(input);
    requestAnimationFrame(() => input.focus({ preventScroll: true }));
  }
}

async function handleTagDockInput(event, entry, input) {
  event.stopPropagation();
  if (event.key === 'Escape') {
    event.preventDefault();
    tagDockInputActive = false;
    renderTagDock(entry, true);
    return;
  }
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const name = input.value.trim();
  if (!name) return;
  input.disabled = true;
  try {
    await quickAddTag(name, entry);
    tagDockInputActive = false;
    renderTagDock(entry, true);
    requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
  } catch (err) {
    input.disabled = false;
    input.focus();
    toast(err.message || '无法创建标签', { type: 'error' });
  }
}

async function quickAddTag(name, entry) {
  let tag = state.tags.find((item) => item.name.toLowerCase() === name.toLowerCase());
  let created = null;
  if (!tag) {
    created = await api('/api/tags', { body: { action: 'create', name, color: randomTagColor() } });
    tag = created.tag;
    if (Array.isArray(created.tags)) state.tags = created.tags;
  }
  if (!tag) throw new Error('无法创建标签');
  const ids = [...new Set(entry.items.map((item) => item.id))];
  const result = await api('/api/tags/assign', { body: { ids, tagId: tag.id, value: true } });
  if (created && Array.isArray(created.tags)) result.tags = created.tags;
  applyTagsPayload(result);
  noteTagSessionTouched(entry.items);
  setTagSuggestionSession(entry);
  if (tagPopover && !tagPopover.hidden) {
    renderTagDock(entry, tagDockExpanded);
    requestAnimationFrame(() => positionTagDock(tagPopoverCard, tagPopoverSide));
  }
  if (player.isOpen) player.renderTags();
  toast('已添加标签：' + tag.name);
}

function expectedTagDockWidth(entry) {
  const assigned = entry ? tagsOfItems(entry.items) : [];
  const suggested = entry ? suggestedTagIdsFor(entry) : new Set();
  const tags = assigned.length ? assigned.map((info) => info.tag) : state.tags;
  const widthTags = tags.concat(state.tags.filter((tag) => suggested.has(tag.id) && !tags.includes(tag)));
  let textWidth = 0;
  for (const tag of widthTags) {
    let width = 0;
    for (const ch of String(tag.name || '')) width += ch.charCodeAt(0) > 255 ? 10.5 : 6;
    if (suggested.has(tag.id)) width += 30;
    textWidth = Math.max(textWidth, width);
  }
  return clamp(Math.round(textWidth + 38), 132, 230);
}

function positionTagDock(anchor = tagPopoverCard, side = tagPopoverSide || 'auto') {
  if (!tagPopover || tagPopover.hidden || !anchor) return;
  const rect = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const floating = tagPopoverContext === 'stage' || tagPopoverContext === 'player';
  const maxList = floating
    ? Math.min(340, Math.floor(vh * 0.62), Math.max(24, Math.floor(rect.height - 4)))
    : Math.max(24, Math.floor(rect.height - 4));
  if (tagPopoverList) tagPopoverList.style.maxHeight = maxList + 'px';
  const width = tagPopover.offsetWidth || 150;
  const height = tagPopover.offsetHeight || 120;
  let left;
  if (side === 'left') left = rect.left - width - 8;
  else if (side === 'right') left = rect.right + 8;
  else {
    left = rect.right - 4;
    if (left + width > vw - 10) left = rect.left - width + 4;
  }
  left = clamp(left, 10, Math.max(10, vw - width - 10));
  let top = floating ? rect.top + Math.max(0, (rect.height - height) / 2) : rect.top + 34;
  if (top + height > vh - 10) top = vh - height - 10;
  top = clamp(top, 10, Math.max(10, vh - height - 10));
  tagPopover.classList.toggle('is-left', side === 'left' || left < rect.left);
  tagPopover.style.left = Math.round(left) + 'px';
  tagPopover.style.top = Math.round(top) + 'px';
}

function clearTagDockWatch() {
  if (!tagDockWatchTimer) return;
  clearInterval(tagDockWatchTimer);
  tagDockWatchTimer = 0;
}

// The dock opens from a card edge, a stage edge, a stack child, or the player's
// left edge. Those anchors can be removed or covered while the pointer is on the
// dock, which leaves a floating dock with no owner. Close it once the pointer is
// truly away from both anchor and dock.
function startTagDockWatch() {
  if (tagDockWatchTimer) return;
  tagDockWatchTimer = setInterval(() => {
    if (!tagPopover || tagPopover.hidden) { clearTagDockWatch(); return; }
    if (tagPopover.matches(':hover') || tagPopover.contains(document.activeElement) || tagDockInputActive) return;
    const anchor = tagPopoverCard;
    if (anchor && anchor.isConnected && anchor.matches(':hover')) return;
    const stackHost = anchor && anchor.closest ? anchor.closest('.stack-popover') : null;
    if (stackHost && stackHost.matches(':hover')) return;
    if (tagPopoverCloseTimer) return;
    scheduleCloseTagPopover(80);
  }, 260);
}

function scheduleTagPopover(card, entry) {
  ensureTagPopover();
  clearTimeout(tagPopoverCloseTimer);
  if (!tagPopover) return;
  if (tagPopoverCard === card && !tagPopover.hidden) return;
  if (tagPopoverTimer && tagPopoverCard === card) return;
  clearTimeout(tagPopoverTimer);
  tagPopoverTimer = setTimeout(() => { tagPopoverTimer = 0; openTagPopover(card, entry); }, 80);
}

function openTagPopoverFor(anchor, entry, options = {}) {
  ensureTagPopover();
  if (!tagPopover || !anchor || !anchor.isConnected || state.drag || !entry) return;
  clearTimeout(tagPopoverCloseTimer);
  clearTimeout(tagPopoverTimer);
  const sameDock = !!(tagPopover && !tagPopover.hidden && tagPopoverCard === anchor &&
    tagSessionKey(tagPopoverEntry) === tagSessionKey(entry));
  if (!sameDock) clearTagSuggestionSession();
  if (tagPopoverCard && tagPopoverCard !== anchor) tagPopoverCard.classList.remove('tag-dots-out');
  tagPopoverEntry = entry;
  tagPopoverCard = anchor;
  tagPopoverContext = options.context || 'card';
  tagPopoverSide = options.side || 'auto';
  if (cardDetail && !cardDetail.hidden) closeCardDetail();
  // A <dialog> lives in the top layer, so a body-level dock would be painted
  // behind its backdrop. Move the dock into the dialog while it is open.
  const dialogHost = anchor.closest('dialog[open]');
  if (dialogHost) {
    if (tagPopover.parentElement !== dialogHost) dialogHost.append(tagPopover);
    dialogHost.classList.add('has-tag-dock');
    tagPopoverDialog = dialogHost;
  } else if (tagPopover.parentElement !== document.body) {
    document.body.append(tagPopover);
    tagPopoverDialog = null;
  }
  tagDockExpanded = false;
  tagDockInputActive = false;
  renderTagDock(entry, false);
  tagPopover.hidden = false;
  startTagDockWatch();
  if (options.markCard) anchor.classList.add('tag-dots-out');
  positionTagDock(anchor, tagPopoverSide);
}

function openTagPopover(card, entry) {
  openTagPopoverFor(card, entry, { context: 'card', markCard: true });
}

function scheduleCloseTagPopover(delay = 80) {
  clearTimeout(tagPopoverTimer);
  clearTimeout(tagPopoverCloseTimer);
  tagPopoverCloseTimer = setTimeout(() => closeTagPopover(), delay);
}

function closeTagPopover(delay = 0) {
  clearTimeout(tagPopoverTimer);
  clearTimeout(tagPopoverCloseTimer);
  const stackAnchored = stackTagDockOpen();
  const hide = () => {
    clearTagDockWatch();
    if (tagPopover) {
      tagPopover.hidden = true;
      if (tagPopover.parentElement !== document.body) document.body.append(tagPopover);
    }
    if (tagPopoverDialog) tagPopoverDialog.classList.remove('has-tag-dock');
    if (tagPopoverCard) tagPopoverCard.classList.remove('tag-dots-out');
    tagPopoverDialog = null;
    tagPopoverEntry = null;
    tagPopoverCard = null;
    tagPopoverContext = 'card';
    tagPopoverSide = 'auto';
    tagDockExpanded = false;
    tagDockInputActive = false;
    clearTagSuggestionSession();
    // Closing the dock should not strand the stack cloud. If the pointer is
    // still over the source card, a scattered child or the header, keep it.
    const pointerOnStack = !!(
      stackPopover && !stackPopover.hidden &&
      (
        (stackPopoverRefs && stackPopoverRefs.grid && stackPopoverRefs.grid.querySelector('.stack-item:hover')) ||
        (stackPopoverRefs && stackPopoverRefs.head && stackPopoverRefs.head.matches(':hover')) ||
        (stackPopoverSourceCard && stackPopoverSourceCard.matches(':hover'))
      )
    );
    if (stackAnchored && stackPopover && !pointerOnStack) {
      scheduleCloseStackPopover(240);
    }
  };
  if (delay > 0) tagPopoverCloseTimer = setTimeout(hide, delay);
  else hide();
}

function randomTagColor() {
  const pool = TAG_COLORS.filter((color) => color !== state.tagColor);
  return pool[Math.floor(Math.random() * pool.length)] || TAG_COLORS[0];
}

function renderTagColors() {
  if (!els.tagColorRow) return;
  els.tagColorRow.replaceChildren();
  for (const color of TAG_COLORS) {
    const dot = el('button', 'tag-color-dot' + (state.tagColor === color ? ' active' : ''));
    dot.type = 'button';
    dot.dataset.tagColor = color;
    dot.style.setProperty('--dot-color', color);
    dot.title = color;
    els.tagColorRow.append(dot);
  }
}

function renderTagList() {
  if (!els.tagList) return;
  els.tagList.replaceChildren();
  const blockedCount = Object.keys(state.blocks || {}).length;
  const systemRow = el('div', 'tag-row is-system');
  systemRow.style.setProperty('--tag-color', BLOCK_TAG.color);
  systemRow.append(el('span', 'tag-row-dot'));
  systemRow.append(el('span', 'tag-row-name', BLOCK_TAG.name));
  systemRow.append(el('span', 'tag-row-count', blockedCount + ' 项 · 系统标签'));
  const systemActions = el('div', 'tag-row-actions');
  const only = el('button', 'tag-mini system-filter', '只看');
  only.type = 'button';
  only.dataset.tagSystemFilter = 'blocked';
  only.disabled = !blockedCount;
  only.title = blockedCount ? '只显示已屏蔽媒体' : '还没有屏蔽媒体';
  systemActions.append(only);
  systemRow.append(systemActions);
  els.tagList.append(systemRow);
  if (!state.tags.length) {
    els.tagList.append(el('p', 'hint', '还没有标签。先创建一个，再在卡片悬停面板或播放页里给媒体打标。'));
    return;
  }
  for (const tag of state.tags) {
    let manual = 0;
    let weak = 0;
    for (const map of Object.values(state.itemTags)) {
      if (!map || !map[tag.id]) continue;
      if (map[tag.id] === 'manual') manual += 1;
      else weak += 1;
    }
    const row = el('div', 'tag-row');
    row.style.setProperty('--tag-color', tag.color);
    row.append(el('span', 'tag-row-dot'));
    row.append(el('span', 'tag-row-name', tag.name));
    row.append(el('span', 'tag-row-count', manual + (weak ? ' + ' + weak + ' 弱' : '') + ' 项'));
    const actions = el('div', 'tag-row-actions');
    const track = el('button', 'tag-mini' + (tag.autoTrack ? ' is-on' : ''), '自动');
    track.type = 'button';
    track.dataset.tagTrack = tag.id;
    track.title = tag.autoTrack ? '自动跟踪已开启：新入库媒体达到相似度阈值时自动打弱标签' : '开启自动跟踪：新入库媒体达到相似度阈值时自动打弱标签';
    const ai = el('button', 'tag-mini', 'AI 筛选');
    ai.type = 'button';
    ai.dataset.tagAi = tag.id;
    ai.title = '用文本描述和手动样本找出相似画面';
    const rename = el('button', 'tag-mini', '改名');
    rename.type = 'button';
    rename.dataset.tagRename = tag.id;
    const remove = el('button', 'tag-mini danger', '删除');
    remove.type = 'button';
    remove.dataset.tagDelete = tag.id;
    actions.append(track, ai, rename, remove);
    row.append(actions);
    els.tagList.append(row);
  }
}

async function createTag() {
  const name = els.newTagName.value.trim();
  if (!name) { els.newTagName.focus(); return; }
  try {
    const result = await api('/api/tags', { body: { action: 'create', name, color: state.tagColor } });
    els.newTagName.value = '';
    state.tagColorCustom = false;
    state.tagColor = randomTagColor();
    renderTagColors();
    applyTagsPayload(result);
    toast('已创建标签：' + result.tag.name);
  } catch (err) {
    toast(err.message || '无法创建标签', { type: 'error' });
  }
}

async function renameTag(id) {
  const tag = state.tags.find((item) => item.id === id);
  if (!tag) return;
  const name = window.prompt('新的标签名称', tag.name);
  if (name === null) return;
  try {
    const result = await api('/api/tags', { body: { action: 'rename', id, name } });
    applyTagsPayload(result);
  } catch (err) {
    toast(err.message || '无法重命名标签', { type: 'error' });
  }
}

async function toggleTagTrack(id) {
  const tag = state.tags.find((item) => item.id === id);
  if (!tag) return;
  const next = !tag.autoTrack;
  try {
    const result = await api('/api/tags', { body: { action: 'track', id, value: next } });
    applyTagsPayload(result);
    if (next) {
      let manual = 0;
      for (const map of Object.values(state.itemTags || {})) if (map && map[id] === 'manual') manual += 1;
      if (manual < 2) toast('已开启自动跟踪；这个标签至少需要 2 个手动标记才会开始自动打标', { duration: 5200 });
      else toast('已开启自动跟踪：新入库媒体会自动匹配这个标签');
    } else {
      toast('已关闭自动跟踪');
    }
  } catch (err) {
    toast(err.message || '无法修改自动跟踪', { type: 'error' });
  }
}

async function deleteTag(id) {
  const tag = state.tags.find((item) => item.id === id);
  if (!tag) return;
  if (!window.confirm('删除标签「' + tag.name + '」？媒体文件和喜欢/屏蔽不会被删除。')) return;
  try {
    const result = await api('/api/tags', { body: { action: 'delete', id } });
    applyTagsPayload(result);
    toast('已删除标签：' + tag.name);
  } catch (err) {
    toast(err.message || '无法删除标签', { type: 'error' });
  }
}

function openTagsDialog() {
  closeTagPopover(0);
  syncRightSidebarTabs('tags');
  if (els.tagsDialog.open) return;
  state.tagColorCustom = false;
  state.tagColor = randomTagColor();
  renderTagColors();
  renderTagList();
  updateTagFeatureCount();
  openSideDialog(els.tagsDialog);
}

function openSideDialog(dialog) {
  if (!dialog) return;
  for (const other of [els.tagsDialog, els.aiDialog, els.aiTagDialog, els.sourcesDialog, els.importDialog]) {
    if (other && other !== dialog && other.open) other.close();
  }
  if (!dialog.open) dialog.show();
}

function syncLeftSidebarTabs(tab) {
  for (const button of $$('[data-left-tab]')) {
    button.classList.toggle('active', button.getAttribute('data-left-tab') === tab);
  }
}

function syncRightSidebarTabs(tab) {
  for (const button of $$('[data-right-tab]')) {
    button.classList.toggle('active', button.getAttribute('data-right-tab') === tab);
  }
}

function openLeftSidebarTab(tab) {
  if (tab === 'import') {
    openImportDialog();
    return;
  }
  openSourcesDialog();
  syncLeftSidebarTabs(tab === 'merge' ? 'merge' : 'sources');
  if (tab === 'merge') {
    requestAnimationFrame(() => {
      const target = document.querySelector('.source-merge');
      if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  } else {
    requestAnimationFrame(() => {
      const target = els.sourcesDialog && els.sourcesDialog.querySelector('.modal-inner');
      if (target) target.scrollTop = 0;
    });
  }
}

function openRightSidebarTab(tab) {
  if (tab === 'ai') openAiDialog();
  else openTagsDialog();
  syncRightSidebarTabs(tab === 'ai' ? 'ai' : 'tags');
}

async function updateTagFeatureCount() {
  if (!els.tagFeatureCount) return;
  try {
    const data = await api('/api/features');
    if (data.features) state.mediaHashes = data.features;
    els.tagFeatureCount.textContent = '已分析 ' + data.indexed + ' / ' + data.imageCount + ' 张图片';
  } catch (err) { /* ignore */ }
}

function setTagProgress(text, percent) {
  if (!els.tagProgress) return;
  if (text === null) { els.tagProgress.hidden = true; return; }
  els.tagProgress.hidden = false;
  if (els.stopTagIndexBtn) els.stopTagIndexBtn.hidden = !state.featureJob;
  els.tagProgressText.textContent = text;
  if (percent !== null && percent !== undefined) els.tagBarFill.style.width = clamp(percent, 0, 100) + '%';
}

async function computeTagFeature(item) {
  const url = await getThumb(item);
  if (!url) return null;
  const response = await fetch(url);
  if (!response.ok) return null;
  const blob = await response.blob();
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { resizeWidth: 9, resizeHeight: 8, resizeQuality: 'low', imageOrientation: 'from-image' });
  } catch (err) {
    bitmap = await createImageBitmap(blob);
  }
  const canvas = document.createElement('canvas');
  canvas.width = 9;
  canvas.height = 8;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, 9, 8);
  if (bitmap.close) bitmap.close();
  const pixels = ctx.getImageData(0, 0, 9, 8).data;
  const gray = [];
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < 72; i += 1) {
    const index = i * 4;
    const value = 0.299 * pixels[index] + 0.587 * pixels[index + 1] + 0.114 * pixels[index + 2];
    gray.push(value);
    r += pixels[index];
    g += pixels[index + 1];
    b += pixels[index + 2];
  }
  let hash = '';
  for (let y = 0; y < 8; y += 1) {
    let byte = 0;
    for (let x = 0; x < 8; x += 1) {
      byte = (byte << 1) | (gray[y * 9 + x] > gray[y * 9 + x + 1] ? 1 : 0);
    }
    hash += byte.toString(16).padStart(2, '0');
  }
  const toHex = (value) => Math.round(value / 72).toString(16).padStart(2, '0');
  return { id: item.id, hash, color: toHex(r) + toHex(g) + toHex(b), width: item.width || 0, height: item.height || 0 };
}

async function analyzeTagFeatures() {
  if (state.featureJob) return;
  if (!state.library) { toast('还没有媒体库', { type: 'error' }); return; }
  if (!state.tags.length) { toast('先创建标签，再给至少 2 张相似图片打上同一个标签', { type: 'error' }); return; }
  const manualCounts = {};
  for (const modes of Object.values(state.itemTags || {})) {
    for (const [tagId, mode] of Object.entries(modes || {})) {
      if (mode === 'manual') manualCounts[tagId] = (manualCounts[tagId] || 0) + 1;
    }
  }
  if (!Object.values(manualCounts).some((count) => count >= 2)) {
    toast('至少给 2 张相似图片打上同一个标签，才能生成弱标签', { type: 'error' });
    return;
  }
  const images = state.library.items.filter((item) => item.kind === 'image');
  if (!images.length) { toast('媒体库里还没有图片', { type: 'error' }); return; }
  try {
    const data = await api('/api/features');
    state.mediaHashes = data.features || {};
  } catch (err) {
    toast(err.message || '无法读取画面特征', { type: 'error' });
    return;
  }
  const pending = images.filter((item) => !state.mediaHashes[item.id]);
  if (!pending.length) {
    setTagProgress('正在生成弱标签…', 100);
    try {
      const result = await api('/api/tags/auto', { method: 'POST' });
      applyTagsPayload(result);
      setTagProgress('分析完成，生成 ' + result.weak + ' 个弱标签', 100);
      toast('生成 ' + result.weak + ' 个弱标签');
    } catch (err) {
      setTagProgress(null);
      toast(err.message || '无法生成弱标签', { type: 'error' });
    }
    return;
  }
  const job = { cancelled: false, done: 0, total: pending.length };
  state.featureJob = job;
  let batch = [];
  let cursor = 0;
  setTagProgress('准备分析 ' + pending.length + ' 张图片…', 0);
  const flush = async () => {
    if (!batch.length) return;
    const chunk = batch.splice(0, 40);
    try {
      const result = await api('/api/features', { method: 'POST', body: { features: chunk } });
      if (result.saved) {
        for (const feature of chunk) state.mediaHashes[feature.id] = { hash: feature.hash, color: feature.color, width: feature.width, height: feature.height, at: Date.now() };
      }
    } catch (err) { /* keep going */ }
  };
  const worker = async () => {
    while (!job.cancelled) {
      const item = pending[cursor];
      cursor += 1;
      if (!item) break;
      try {
        const feature = await computeTagFeature(item);
        if (feature) batch.push(feature);
      } catch (err) { /* skip broken thumb */ }
      job.done += 1;
      if (job.done % 5 === 0 || job.done === job.total) {
        setTagProgress('分析画面 ' + job.done + ' / ' + job.total + '…', (job.done / job.total) * 100);
      }
      if (batch.length >= 40) await flush();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await flush();
  state.featureJob = null;
  if (job.cancelled) {
    setTagProgress('已停止分析，已分析的内容已保存', null);
    updateTagFeatureCount();
    return;
  }
  setTagProgress('正在生成弱标签…', 100);
  try {
    const result = await api('/api/tags/auto', { method: 'POST' });
    applyTagsPayload(result);
    setTagProgress('分析完成，生成 ' + result.weak + ' 个弱标签', 100);
    toast('分析完成：' + result.weak + ' 个弱标签');
  } catch (err) {
    setTagProgress(null);
    toast(err.message || '无法生成弱标签', { type: 'error' });
  }
  updateTagFeatureCount();
}


const AI_CLUSTER_COLORS = ['#7c9cff', '#6ee7b7', '#f0b45a', '#f472b6', '#c084fc', '#fb7185', '#60a5fa', '#facc15', '#34d399', '#fb923c'];

function aiEnabled() {
  return !!(state.settings && state.settings.ai && state.settings.ai.enabled);
}

function aiInstalled() {
  return !!(state.aiStatus && state.aiStatus.installed);
}

function aiEligibleCount() {
  if (!state.library || !state.library.items) return 0;
  const ai = state.settings.ai || {};
  return state.library.items.filter((item) => (item.kind === 'image' ? ai.indexImages !== false : ai.indexVideos !== false)).length;
}

function aiJobRunning() {
  return !!(state.aiJob && state.aiJob.status === 'running');
}

function aiJobResumable(job) {
  if (!job || job.status === 'running') return false;
  if (job.resumeAvailable === true) return true;
  const done = Number(job.done) || 0;
  const total = Number(job.total) || 0;
  return done > 0 && done < total && (job.status === 'interrupted' || job.status === 'cancelled' || job.status === 'error');
}

function aiModelJob() {
  return state.aiJob || (state.aiStatus && (state.aiStatus.job || state.aiStatus.lastJob)) || null;
}

function applyAiModelStatusUi() {
  const badge = els.aiModelStatus;
  if (!badge) return;
  const status = state.aiStatus || null;
  const enabled = aiEnabled() && !!(status && status.installed);
  badge.hidden = !enabled;
  if (!enabled) return;

  const health = (status && status.health) || {};
  const job = aiModelJob();
  const jobRunning = !!(job && job.status === 'running');
  const loading = !!(state.aiWarming || health.loading || /^loading_/.test(String(health.mode || '')));
  const full = !!(health.fullLoaded || health.mode === 'full' || jobRunning);
  const text = !!(health.textLoaded || full);
  const mode = loading ? 'loading' : full ? 'full' : text ? 'text' : 'cold';

  let label = 'AI 待机';
  let icon = '#i-ai-idle';
  let title = status.running ? 'AI 服务已就绪，模型未加载 · 点搜索框时加载' : 'AI 已安装，模型未加载 · 点搜索框时加载';
  if (mode === 'loading') {
    const gpu = health.mode === 'loading_full';
    label = 'AI 加载中';
    icon = gpu ? '#i-stack' : '#i-sparkles';
    title = gpu ? '正在加载 GPU 索引模型…' : '正在加载 CPU 文本塔…';
  } else if (mode === 'full') {
    label = 'AI GPU';
    icon = '#i-stack';
    title = 'GPU 索引模型已加载 · 建库和批量索引可用';
  } else if (mode === 'text') {
    label = 'AI CPU';
    icon = '#i-sparkles';
    title = 'CPU 文本塔已加载 · 语义搜索即时可用';
  }

  if (jobRunning) {
    const percent = job.total ? Math.round(clamp((job.done / job.total) * 100, 0, 100)) : 0;
    label = 'AI GPU ' + percent + '%';
    icon = '#i-stack';
    title = 'AI 索引中 · ' + percent + '%（' + (job.done || 0) + ' / ' + job.total + '）';
  }

  badge.dataset.state = mode;
  badge.title = title;
  els.aiModelLabel.textContent = label;
  els.aiModelIconUse.setAttribute('href', icon);
}

function startAiModelStatusPoll() {
  if (state.aiModelStatusTimer) return;
  state.aiModelStatusTimer = setInterval(() => {
    if (document.hidden) return;
    if (!aiEnabled() || !aiInstalled()) return;
    refreshAiStatus({ quiet: true });
  }, 5000);
}

async function warmAiText(options = {}) {
  if (!aiEnabled() || !aiInstalled()) return null;
  if (state.aiWarming) return state.aiWarmPromise;
  const health = (state.aiStatus && state.aiStatus.health) || {};
  if (!options.force && (health.textLoaded || health.fullLoaded)) {
    state.aiWarmedAt = Date.now();
    return null;
  }
  if (!options.force && state.aiWarmedAt && Date.now() - state.aiWarmedAt < 30000) return null;
  state.aiWarming = true;
  applyAiModelStatusUi();
  const task = api('/api/ai/warm', { body: { mode: 'text' } })
    .then((data) => {
      if (data && data.status) state.aiStatus = data.status;
      state.aiWarmedAt = Date.now();
      return data;
    })
    .catch(() => null)
    .finally(() => {
      state.aiWarming = false;
      state.aiWarmPromise = null;
      applyAiModelStatusUi();
    });
  state.aiWarmPromise = task;
  return task;
}

function applyAiStatusUi() {
  if (!els.aiStatusTitle) return;
  const status = state.aiStatus;
  const checking = !status;
  const enabled = aiEnabled();
  const installed = !!(status && status.installed);
  const running = !!(status && status.running);
  const installRunning = !!(state.aiInstalling || (status && status.installRunning));
  const job = state.aiJob || (status && (status.job || status.lastJob)) || null;
  const jobRunning = !!(job && job.status === 'running');
  const resumable = aiJobResumable(job);
  const counts = (status && status.health && status.health.indexed) || (status && status.indexed) || null;
  const eligible = aiEligibleCount();

  const health = (status && status.health) || {};
  const modelMode = String(health.mode || 'cold');
  els.settingAiEnabled.checked = enabled;
  if (els.settingAiStatus) {
    els.settingAiStatus.textContent = !enabled
      ? '按需安装，图片和视频不会离开本机。'
      : checking
        ? '正在检查本地模型和运行环境…'
        : !installed
          ? '已开启，还需要下载 AI 运行环境和模型。'
          : running
            ? (modelMode === 'full'
              ? 'AI 已就绪 · GPU 索引模型'
              : modelMode === 'text'
                ? 'AI 已就绪 · CPU 文本塔'
                : modelMode.startsWith('loading_')
                  ? 'AI 模型加载中…'
                  : 'AI 服务已就绪 · 模型按需加载')
            : '已安装，建立索引或搜索时会自动启动。';
  }

  els.aiStatusDot.classList.toggle('on', !!(enabled && installed && running));
  els.aiStatusDot.classList.toggle('warn', !!(enabled && (checking || !installed || installRunning)));
  if (!enabled) {
    els.aiStatusTitle.textContent = 'AI 模块未开启';
    els.aiStatusText.textContent = '按需安装，不会影响普通浏览和播放。';
  } else if (jobRunning) {
    els.aiStatusTitle.textContent = job.phase === 'loading' ? '正在启动模型…' : '正在建立语义索引';
    els.aiStatusText.textContent = job.current ? '正在处理：' + job.current : (job.done + ' / ' + job.total + ' 项');
  } else if (checking) {
    els.aiStatusTitle.textContent = '正在检查 AI 组件…';
    els.aiStatusText.textContent = '读取本地模型和运行环境信息，不会重新下载。';
  } else if (!installed) {
    els.aiStatusTitle.textContent = '还需要安装 AI 运行环境';
    els.aiStatusText.textContent = '缺少：' + ((status && status.missing && status.missing.join('、')) || 'AI 包') + '。安装约 4 GB，全部保存在本机。';
  } else if (running) {
    els.aiStatusTitle.textContent = 'AI 模块已就绪';
    els.aiStatusText.textContent = '模型：' + ((status && status.health && status.health.model) || status.model || 'SigLIP2') + ' · 全部在本机运行';
  } else {
    els.aiStatusTitle.textContent = 'AI 已安装，尚未启动';
    els.aiStatusText.textContent = '建立索引或搜索时会自动加载模型。';
  }

  els.aiEnableBtn.hidden = enabled;
  els.aiEnableBtn.textContent = '开启';
  els.aiInstallBtn.hidden = !(enabled && !checking && !installed);
  els.aiInstallBtn.disabled = installRunning;
  els.aiInstallBtn.textContent = installRunning ? '安装中…' : '下载并安装';
  if (els.aiInstallLog) {
    const log = (status && status.installLog) || '';
    if (installRunning || log) {
      els.aiInstallLog.hidden = false;
      els.aiInstallLog.textContent = log || '正在启动安装…';
      els.aiInstallLog.scrollTop = els.aiInstallLog.scrollHeight;
    } else if (!state.aiInstalling) {
      els.aiInstallLog.hidden = true;
    }
  }

  let indexText = '未建立索引';
  if (jobRunning) {
    indexText = '索引中 · ' + (job.done || 0) + ' / ' + (job.total || 0);
  } else if (resumable) {
    indexText = '上次中断 · ' + (job.done || 0) + ' / ' + (job.total || 0) + ' 项';
  } else if (counts && counts.indexed) {
    indexText = '已索引 ' + counts.indexed + ' 项（图片 ' + (counts.images || 0) + ' · 视频 ' + (counts.videos || 0) + '）';
  } else if (eligible) {
    indexText = '可索引 ' + eligible + ' 项';
  }
  els.aiIndexCount.textContent = indexText;

  els.aiIndexBtn.disabled = !enabled || !installed || jobRunning || checking;
  els.aiIndexBtn.textContent = resumable ? '继续索引' : '建立索引';
  els.aiIndexBtn.title = resumable ? '从上次中断的位置继续，不会重新处理已经完成的媒体' : '为媒体建立语义索引';
  els.aiReindexBtn.disabled = !enabled || !installed || jobRunning || checking;
  els.aiCancelIndexBtn.hidden = !jobRunning;
  els.aiSearchBtn.disabled = !enabled || !installed || checking;
  els.aiMapBtn.disabled = !enabled || !installed || checking;
  if (els.aiDupBtn) els.aiDupBtn.disabled = !enabled || !installed || checking;
  if (els.playerSimilarBtn) els.playerSimilarBtn.hidden = !(enabled && installed);

  if (jobRunning) {
    els.aiProgress.hidden = false;
    const percent = job.total ? (job.done / job.total) * 100 : 4;
    els.aiBarFill.style.width = clamp(percent, 0, 100) + '%';
    const bits = [];
    if (job.phase === 'loading') bits.push('正在加载模型…');
    else bits.push('正在分析 ' + (job.done || 0) + ' / ' + (job.total || 0));
    if (job.skipped) bits.push('已跳过 ' + job.skipped);
    if (job.failed) bits.push('失败 ' + job.failed);
    if (job.speed) bits.push(job.speed.toFixed(1) + ' 项/秒');
    if (job.current) bits.push(job.current);
    els.aiProgressText.textContent = bits.join(' · ');
  } else if (resumable) {
    els.aiProgress.hidden = false;
    els.aiBarFill.style.width = clamp(job.total ? (job.done / job.total) * 100 : 0, 0, 100) + '%';
    els.aiProgressText.textContent = '上次中断：已处理 ' + (job.done || 0) + ' / ' + (job.total || 0) + ' 项，点击「继续索引」从断点继续' + (job.error ? '（' + job.error + '）' : '');
  } else if (job && job.status === 'error') {
    els.aiProgress.hidden = true;
    els.aiProgressText.textContent = '索引失败：' + (job.error || '未知错误');
  } else if (job && job.status === 'done') {
    els.aiProgress.hidden = false;
    els.aiBarFill.style.width = '100%';
    els.aiProgressText.textContent = '索引完成：处理 ' + job.done + ' 项，跳过 ' + job.skipped + ' 项' + (job.failed ? '，失败 ' + job.failed + ' 项' : '');
  } else if (job && job.status === 'interrupted') {
    els.aiProgress.hidden = false;
    els.aiBarFill.style.width = '0%';
    els.aiProgressText.textContent = '上次索引没有完成，点击「继续索引」重试。';
  } else if (job && job.status === 'cancelled') {
    els.aiProgress.hidden = false;
    els.aiBarFill.style.width = clamp(job.total ? (job.done / job.total) * 100 : 0, 0, 100) + '%';
    els.aiProgressText.textContent = '已停止：已处理 ' + job.done + ' / ' + job.total + ' 项';
  } else if (!state.aiInstalling) {
    els.aiProgress.hidden = true;
  }
  updateSearchAffordance();
  applyAiModelStatusUi();
  syncAiTask(job);
}

async function refreshAiStatus(options = {}) {
  const attempt = Number(options.attempt) || 0;
  try {
    const data = await api('/api/ai/status');
    state.aiStatus = data;
    if (state.settings.ai) state.settings.ai.enabled = !!data.enabled;
    if (!state.aiJob && data.job) state.aiJob = data.job;
    if (data.installRunning && !state.aiInstallTimer) pollAiInstall();
    applyAiStatusUi();
    if (!options.quiet) updateStatus();
    return data;
  } catch (err) {
    // A cold start can briefly fail while the local server is still warming up.
    // Retry before treating a model as missing; a false "not installed" banner
    // is much worse than a short checking state.
    if (attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 300 + attempt * 350));
      return refreshAiStatus({ ...options, attempt: attempt + 1 });
    }
    if (!options.quiet) toast(err.message || '无法读取 AI 状态', { type: 'error' });
    // Keep the last good status if we had one. The UI shows a checking state
    // when there is no status at all, never a download prompt.
    applyAiStatusUi();
    return null;
  }
}

async function toggleAiEnabled(value) {
  const enabled = !!value;
  state.settings.ai.enabled = enabled;
  applyAiStatusUi();
  try {
    const data = await api('/api/ai/settings', { body: { enabled } });
    if (data.settings) state.settings.ai = deepMerge(state.settings.ai, data.settings);
    if (data.status && !data.status.error) state.aiStatus = data.status;
    applyAiStatusUi();
    if (!enabled) {
      clearTimeout(state.aiPollTimer);
      state.aiPollTimer = 0;
      state.aiJob = null;
      toast('已关闭 AI 语义模块');
      if (state.semantic.active || state.semantic.loading) clearSemanticSearch({ clearInput: true });
    } else {
      toast('已开启 AI 语义模块');
      if (!aiInstalled()) {
        openSideDialog(els.aiDialog);
        refreshAiStatus({ quiet: true });
      } else {
        warmAiText({ force: true });
      }
    }
  } catch (err) {
    state.settings.ai.enabled = !enabled;
    els.settingAiEnabled.checked = !enabled;
    applyAiStatusUi();
    toast(err.message || '无法保存 AI 设置', { type: 'error' });
  }
}

async function installAi() {
  if (state.aiInstalling) return;
  try {
    await api('/api/ai/install', { body: {} });
    state.aiInstalling = true;
    els.aiInstallLog.hidden = false;
    els.aiInstallLog.textContent = '正在启动安装，请保持 HolyPlayer 打开…';
    applyAiStatusUi();
    pollAiInstall();
  } catch (err) {
    toast(err.message || '无法启动安装', { type: 'error' });
  }
}

async function pollAiInstall() {
  clearTimeout(state.aiInstallTimer);
  try {
    const data = await api('/api/ai/install');
    state.aiInstalling = !!data.installRunning;
    if (els.aiInstallLog) {
      els.aiInstallLog.hidden = !(data.installRunning || data.installLog);
      els.aiInstallLog.textContent = data.installLog || '正在安装…';
      els.aiInstallLog.scrollTop = els.aiInstallLog.scrollHeight;
    }
    if (data.installRunning) {
      state.aiInstallTimer = setTimeout(pollAiInstall, 2500);
      return;
    }
    state.aiInstallTimer = 0;
    state.aiInstalling = false;
    await refreshAiStatus({ quiet: true });
    if (data.installed) toast('AI 包安装完成');
    else toast('安装进程已结束，但组件仍不完整，请查看安装日志', { type: 'error', duration: 6000 });
  } catch (err) {
    state.aiInstallTimer = setTimeout(pollAiInstall, 3500);
  }
}

async function startAiIndex(force) {
  if (!aiEnabled()) { toast('请先开启 AI 语义模块', { type: 'error' }); return; }
  if (!aiInstalled()) { toast('请先安装 AI 运行环境和模型', { type: 'error' }); return; }
  if (aiJobRunning()) return;
  const previous = state.aiJob;
  const resuming = !force && aiJobResumable(previous);
  clearTimeout(state.aiPollTimer);
  state.aiJob = {
    status: 'running',
    phase: 'loading',
    total: resuming ? (previous.total || 0) : 0,
    done: resuming ? (previous.done || 0) : 0,
    skipped: 0,
    failed: 0,
    current: resuming ? '正在继续上次的索引…' : '正在加载模型…'
  };
  applyAiStatusUi();
  if (resuming) toast('继续上次索引，已经处理过的媒体会自动跳过');
  try {
    const data = await api('/api/ai/index', { body: { force: !!force } });
    state.aiJob = (data.result && data.result.job) || (data.status && data.status.job) || state.aiJob;
    applyAiStatusUi();
    pollAiJob();
  } catch (err) {
    state.aiJob = { status: 'error', error: err.message || '无法建立索引', total: 0, done: 0 };
    applyAiStatusUi();
    toast(err.message || '无法建立索引', { type: 'error' });
  }
}

async function pollAiJob() {
  clearTimeout(state.aiPollTimer);
  if (!state.aiJob) return;
  try {
    const data = await api('/api/ai/job');
    if (data.job) state.aiJob = data.job;
    applyAiStatusUi();
    if (state.aiJob && state.aiJob.status === 'running') {
      state.aiPollTimer = setTimeout(pollAiJob, 1200);
      return;
    }
    clearTimeout(state.aiPollTimer);
    state.aiPollTimer = 0;
    if (state.aiJob && state.aiJob.status === 'done') {
      toast('语义索引完成：' + state.aiJob.done + ' 项');
      refreshAiStatus({ quiet: true });
    } else if (state.aiJob && state.aiJob.status === 'error') {
      toast('索引失败：' + (state.aiJob.error || '未知错误'), { type: 'error', duration: 6000 });
    }
  } catch (err) {
    if (state.aiJob && state.aiJob.status === 'running') {
      state.aiPollTimer = setTimeout(pollAiJob, 2000);
    }
  }
}

async function cancelAiIndex() {
  try {
    await api('/api/ai/cancel', { body: {} });
    if (state.aiJob) state.aiJob = { ...state.aiJob, cancelled: true };
    toast('正在停止索引…');
  } catch (err) {
    toast(err.message || '无法停止索引', { type: 'error' });
  }
}

function openAiDialog() {
  if (!els.aiDialog) return;
  syncRightSidebarTabs('ai');
  openSideDialog(els.aiDialog);
  refreshAiStatus({ quiet: true });
  if (state.aiJob && state.aiJob.status === 'running') pollAiJob();
}

function aiResultMeta(item, row) {
  const bits = [];
  if (item.kind === 'video') bits.push('视频 · ' + (formatDuration(item.duration) || '未知时长'));
  else bits.push('图片');
  if (row && row.segmentStart !== undefined && row.segmentStart !== null) bits.push('片段 ' + formatDuration(row.segmentStart));
  return bits.join(' · ');
}

function aiRowVisible(row) {
  const item = row && state.itemMap.get(row.id);
  return !!item && (blockedVisible() || !state.blocks[item.id]);
}

function renderAiResults(container, rows, options = {}) {
  if (!container) return;
  container.replaceChildren();
  if (options.title) container.append(el('p', 'hint ai-result-title', options.title));
  const entries = (rows || []).map((row) => ({ row, item: state.itemMap.get(row.id) })).filter((entry) => entry.item && (blockedVisible() || !state.blocks[entry.item.id]));
  if (!entries.length) {
    container.append(el('p', 'hint', options.empty || '没有找到匹配的媒体'));
    return;
  }
  const ids = entries.map((entry) => entry.item.id);
  entries.forEach((entry, position) => {
    const { row, item } = entry;
    const belowThreshold = options.threshold !== undefined && typeof row.score === 'number' && row.score < options.threshold;
    const button = el('button', 'ai-result' + (belowThreshold ? ' is-below' : ''));
    button.type = 'button';
    button.dataset.aiId = item.id;
    const image = el('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    const main = el('div', 'ai-result-main');
    main.append(el('strong', 'ai-result-name', baseName(item.path)));
    main.append(el('span', 'ai-result-meta', aiResultMeta(item, row)));
    const score = el('span', 'ai-result-score', row && typeof row.score === 'number' ? row.score.toFixed(2) : '');
    button.append(image, main, score);
    button.addEventListener('click', () => {
      const dialog = button.closest('dialog');
      if (dialog && dialog.open) dialog.close();
      player.open(ids.map((id) => state.itemMap.get(id)).filter(Boolean), position, { source: options.source || 'AI 结果' });
    });
    getThumb(item).then((url) => {
      if (url && button.isConnected) image.src = url;
      else if (item.kind === 'image') image.src = mediaUrl(item);
    }).catch(() => { if (item.kind === 'image') image.src = mediaUrl(item); });
    container.append(button);
  });
}

async function runAiSearch() {
  const query = els.aiSearchInput.value.trim();
  if (!query) { els.aiSearchInput.focus(); return; }
  if (!aiEnabled()) { toast('请先开启 AI 语义模块', { type: 'error' }); return; }
  if (!aiInstalled()) { toast('请先安装 AI 运行环境和模型', { type: 'error' }); return; }
  state.aiSearchQuery = query;
  els.aiSearchResults.replaceChildren(el('p', 'hint', '正在理解这句话并搜索画面…'));
  try {
    const data = await api('/api/ai/search', { body: { query } });
    state.aiSearchItems = (data.items || []).filter(aiRowVisible);
    renderAiResults(els.aiSearchResults, state.aiSearchItems, {
      source: 'AI 搜索 · ' + query,
      title: '按画面相似度排序 · ' + state.aiSearchItems.length + ' 项'
    });
  } catch (err) {
    const message = err.message || '搜索失败';
    els.aiSearchResults.replaceChildren(el('p', 'hint', message));
    toast(message, { type: 'error' });
  }
}

function placeSimilarDrawer() {
  const drawer = els.similarDrawer;
  if (!drawer) return;
  const fullscreen = document.fullscreenElement;
  if (fullscreen && fullscreen.id === 'player') {
    if (!similarDrawerHome) similarDrawerHome = { parent: drawer.parentNode, next: drawer.nextSibling };
    if (drawer.parentNode !== fullscreen) fullscreen.append(drawer);
    return;
  }
  if (!similarDrawerHome) return;
  const home = similarDrawerHome;
  similarDrawerHome = null;
  if (home.next && home.next.parentNode === home.parent) home.parent.insertBefore(drawer, home.next);
  else home.parent.append(drawer);
}

function openSimilarDrawer(sourceItem) {
  if (!els.similarDrawer) return;
  closeTagPopover(0);
  stopAllHoverPreviews();
  placeSimilarDrawer();
  els.similarDrawer.hidden = false;
  els.similarDrawer.classList.remove('open');
  void els.similarDrawer.offsetWidth;
  els.similarDrawer.classList.add('open');
  document.body.classList.add('similar-open');
  els.similarList.replaceChildren();
  els.similarEmpty.hidden = true;
  els.similarMeta.textContent = '与「' + baseName(sourceItem.path) + '」相似 · 正在查找…';
}

function closeSimilarDrawer() {
  if (!els.similarDrawer || els.similarDrawer.hidden) return;
  similarRequestToken += 1;
  els.similarDrawer.classList.remove('open');
  els.similarDrawer.hidden = true;
  document.body.classList.remove('similar-open');
  els.similarList.replaceChildren();
  els.similarMeta.textContent = '';
  els.similarEmpty.hidden = true;
  placeSimilarDrawer();
}

async function findSimilar(item) {
  if (!item) return;
  if (!aiEnabled()) { toast('请先在设置里开启 AI 语义模块', { type: 'error' }); return; }
  if (!aiInstalled()) { toast('请先在 AI 语义面板里安装运行环境和模型', { type: 'error' }); return; }
  const token = ++similarRequestToken;
  openSimilarDrawer(item);
  try {
    const data = await api('/api/ai/similar', { body: { id: item.id, limit: 60 } });
    if (token !== similarRequestToken || !els.similarDrawer || els.similarDrawer.hidden) return;
    const rows = (data.items || []).filter(aiRowVisible);
    renderSimilarResults(item, rows);
  } catch (err) {
    if (token !== similarRequestToken || !els.similarDrawer || els.similarDrawer.hidden) return;
    const message = err.message || '无法查找相似画面';
    els.similarMeta.textContent = '与「' + baseName(item.path) + '」相似';
    els.similarList.replaceChildren();
    els.similarEmpty.hidden = false;
    els.similarEmpty.textContent = message;
    toast(message, { type: 'error' });
  }
}

function renderSimilarResults(sourceItem, rows) {
  if (!els.similarList || !els.similarDrawer || els.similarDrawer.hidden) return;
  const entries = (rows || [])
    .map((row) => ({ row, item: state.itemMap.get(row.id) }))
    .filter((entry) => entry.item);
  els.similarList.replaceChildren();
  els.similarMeta.textContent = '与「' + baseName(sourceItem.path) + '」相似 · ' + entries.length + ' 项';
  if (!entries.length) {
    els.similarEmpty.hidden = false;
    els.similarEmpty.textContent = '没有找到相似画面。先给媒体建立语义索引，或换一个已索引的媒体。';
    return;
  }
  els.similarEmpty.hidden = true;
  const playlist = entries.map((entry) => entry.item);
  entries.forEach(({ row, item }, index) => {
    const card = el('button', 'similar-card');
    card.type = 'button';
    card.title = item.path;
    const thumb = el('span', 'similar-thumb');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.decoding = 'async';
    thumb.append(img);
    thumb.append(el('span', 'similar-kind', item.kind === 'video' ? '视频' : '图片'));
    card.append(thumb);
    card.append(el('strong', 'similar-name', item.name));
    const bits = [];
    if (item.kind === 'video' && item.duration) bits.push(formatDuration(item.duration));
    else if (item.width && item.height) bits.push(item.width + '×' + item.height);
    if (row && typeof row.score === 'number') bits.push(row.score.toFixed(2));
    card.append(el('span', 'similar-sub', bits.join(' · ')));
    const score = el('span', 'similar-score', row && typeof row.score === 'number' ? row.score.toFixed(2) : '');
    card.append(score);
    card.addEventListener('click', () => {
      closeSimilarDrawer();
      player.open(playlist, index, { source: '相似画面 · ' + baseName(sourceItem.path) });
    });
    getThumb(item).then((url) => {
      if (url && card.isConnected) img.src = url;
      else if (item.kind === 'image') img.src = mediaUrl(item);
    }).catch(() => { if (item.kind === 'image') img.src = mediaUrl(item); });
    els.similarList.append(card);
  });
}

async function runAiDuplicates() {
  if (!els.aiDupBtn) return;
  if (!aiEnabled()) { toast('请先在设置里开启 AI 语义模块', { type: 'error' }); return; }
  if (!aiInstalled()) { toast('请先在 AI 语义面板里安装运行环境和模型', { type: 'error' }); return; }
  const label = els.aiDupBtn.textContent;
  els.aiDupBtn.disabled = true;
  els.aiDupBtn.textContent = '正在检查…';
  els.aiDupStatus.textContent = '正在比较已索引媒体的画面向量…';
  els.aiDupResults.replaceChildren();
  registerTask('ai-duplicates', { title: '检查重复媒体', detail: '正在比较画面向量…', indeterminate: true });
  try {
    const data = await api('/api/ai/duplicates', { body: { threshold: 0.998 } });
    const groups = (data.groups || [])
      .map((group) => ({
        ...group,
        items: (group.items || []).filter(aiRowVisible)
      }))
      .filter((group) => group.items.length >= 2);
    const total = groups.reduce((sum, group) => sum + group.items.length, 0);
    if (!groups.length) {
      els.aiDupStatus.textContent = '没有找到足够相似的重复媒体。';
      finishTask('ai-duplicates', 'done', '没有找到重复媒体');
      return;
    }
    els.aiDupStatus.textContent = '找到 ' + groups.length + ' 组重复 · 共 ' + total + ' 项 · 阈值 ' + (Math.round((data.threshold || 0.998) * 1000) / 10) + '%';
    finishTask('ai-duplicates', 'done', '找到 ' + groups.length + ' 组 · 共 ' + total + ' 项');
    renderAiDuplicateGroups(groups);
  } catch (err) {
    finishTask('ai-duplicates', 'error', err.message || '检查失败');
    els.aiDupStatus.textContent = err.message || '检查重复媒体失败';
    toast(err.message || '检查重复媒体失败', { type: 'error', duration: 5000 });
  } finally {
    els.aiDupBtn.textContent = label || '检查重复媒体';
    els.aiDupBtn.disabled = !aiEnabled() || !aiInstalled();
  }
}

function renderAiDuplicateGroups(groups) {
  if (!els.aiDupResults) return;
  els.aiDupResults.replaceChildren();
  groups.forEach((group, groupIndex) => {
    const entries = group.items
      .map((row) => ({ row, item: state.itemMap.get(row.id) }))
      .filter((entry) => entry.item);
    if (entries.length < 2) return;
    const block = el('section', 'ai-dup-group');
    const head = el('div', 'ai-dup-head');
    head.append(el('strong', '', '组 ' + (groupIndex + 1)));
    head.append(el('span', '', entries.length + ' 项 · 相似度 ' + Math.round((group.score || 0) * 100) + '%'));
    block.append(head);
    const grid = el('div', 'ai-dup-grid');
    const playlist = entries.map((entry) => entry.item);
    entries.forEach(({ row, item }, index) => {
      const card = el('button', 'ai-dup-card');
      card.type = 'button';
      card.title = item.path;
      const img = document.createElement('img');
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      card.append(img);
      card.append(el('strong', '', item.name));
      const bits = [item.kind === 'video' ? '视频' : '图片'];
      if (typeof row.score === 'number') bits.push(Math.round(row.score * 100) + '%');
      card.append(el('span', '', bits.join(' · ')));
      card.addEventListener('click', () => {
        if (els.aiDialog.open) els.aiDialog.close();
        player.open(playlist, index, { source: '自动查重 · 组 ' + (groupIndex + 1) });
      });
      getThumb(item).then((url) => {
        if (url && card.isConnected) img.src = url;
        else if (item.kind === 'image') img.src = mediaUrl(item);
      }).catch(() => { if (item.kind === 'image') img.src = mediaUrl(item); });
      grid.append(card);
    });
    block.append(grid);
    els.aiDupResults.append(block);
  });
}

function openAiTagDialog(tagId) {
  const tag = state.tags.find((candidate) => candidate.id === tagId);
  if (!tag) return;
  if (!aiEnabled()) { toast('请先在设置里开启 AI 语义模块', { type: 'error' }); return; }
  if (!aiInstalled()) { toast('请先在 AI 语义面板里安装运行环境和模型', { type: 'error' }); return; }
  if (els.tagsDialog.open) els.tagsDialog.close();
  state.aiTagContext = tag;
  state.aiTagPreview = null;
  state.aiTagVisualWeight = null;
  els.aiTagTitle.textContent = 'AI 筛选：' + tag.name;
  els.aiTagStats.textContent = '正在计算整库相似度…';
  els.aiTagWeight.value = '0';
  els.aiTagWeight.disabled = true;
  els.aiTagWeightValue.textContent = '自动';
  els.aiTagWeightHint.textContent = '0% 只看标签语义，100% 只看手动样本画面；样本达到 2 个后可调。';
  els.aiTagAbove.textContent = '';
  els.aiTagPreviewList.replaceChildren();
  els.aiTagApplyBtn.disabled = true;
  openSideDialog(els.aiTagDialog);
  loadAiTagPreview(null);
}

async function loadAiTagPreview(threshold) {
  const tag = state.aiTagContext;
  if (!tag) return;
  const token = ++state.aiTagToken;
  els.aiTagStats.textContent = threshold === null ? '正在计算整库相似度…' : '正在重新计算阈值…';
  try {
    const body = { tagId: tag.id };
    if (threshold !== null && threshold !== undefined) body.threshold = threshold;
    if (state.aiTagVisualWeight !== null) body.visualWeight = state.aiTagVisualWeight;
    const data = await api('/api/ai/tag/preview', { body });
    if (token !== state.aiTagToken) return;
    state.aiTagPreview = data.preview;
    renderAiTagPreview(data.preview, data.manualCount || 0);
  } catch (err) {
    if (token !== state.aiTagToken) return;
    els.aiTagStats.textContent = err.message || '无法计算标签';
    els.aiTagAbove.textContent = '';
    els.aiTagPreviewList.replaceChildren();
    els.aiTagApplyBtn.disabled = true;
  }
}

function renderAiTagPreview(preview, manualCount) {
  if (!preview) return;
  const total = Number(preview.total) || 0;
  const above = Number(preview.above) || 0;
  const threshold = Number(preview.threshold) || 0;
  const sampleCount = Number(preview.manualCount || manualCount) || 0;
  const effectiveWeight = Number(preview.visualWeight);
  const weightPct = Number.isFinite(effectiveWeight) ? Math.round(clamp(effectiveWeight, 0, 1) * 100) : 0;
  if (Number.isFinite(effectiveWeight)) {
    els.aiTagWeight.value = String(weightPct);
    els.aiTagWeight.disabled = sampleCount < 2;
    els.aiTagWeightValue.textContent = sampleCount < 2
      ? '自动'
      : (state.aiTagVisualWeight === null ? '自动 ' + weightPct + '%' : weightPct + '%');
  }
  const weightText = sampleCount < 2 ? '仅标签语义' : '画面 ' + weightPct + '% / 语义 ' + (100 - weightPct) + '%';
  els.aiTagStats.textContent = total
    ? '已索引 ' + total + ' 项 · 手动样本 ' + sampleCount + ' 个 · ' + weightText + (preview.median !== undefined ? ' · 中位数 ' + Number(preview.median).toFixed(3) : '')
    : '还没有已索引的媒体';
  const edges = preview.histogram && preview.histogram.edges ? preview.histogram.edges : [-1, 1];
  const low = Number(edges[0]);
  const high = Number(edges[edges.length - 1]);
  els.aiTagThreshold.min = String(Math.min(low, high - 0.01));
  els.aiTagThreshold.max = String(Math.max(low + 0.01, high));
  els.aiTagThreshold.value = String(clamp(threshold, Number(els.aiTagThreshold.min), Number(els.aiTagThreshold.max)));
  els.aiTagThresholdValue.textContent = threshold.toFixed(3);
  els.aiTagAbove.textContent = above + ' / ' + total + ' 项达到当前阈值';
  drawAiTagHistogram(preview);
  const rows = Array.isArray(preview.top) ? preview.top : [];
  renderAiResults(els.aiTagPreviewList, rows, {
    source: 'AI 标签 · ' + (state.aiTagContext ? state.aiTagContext.name : ''),
    empty: '当前阈值下还没有候选画面',
    threshold
  });
  els.aiTagApplyBtn.disabled = above <= 0;
}

function drawAiTagHistogram(preview) {
  const canvas = els.aiTagHist;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = 'rgba(255,255,255,0.035)';
  ctx.fillRect(0, 0, width, height);
  const hist = preview && preview.histogram;
  if (!hist || !Array.isArray(hist.counts) || !hist.counts.length) return;
  const counts = hist.counts;
  const max = Math.max(1, ...counts);
  const threshold = Number(preview.threshold) || 0;
  const edges = hist.edges || [];
  const low = Number(edges[0]) || -1;
  const high = Number(edges[edges.length - 1]) || 1;
  const pad = 12;
  const barWidth = (width - pad * 2) / counts.length;
  for (let index = 0; index < counts.length; index += 1) {
    const value = counts[index];
    const barHeight = (value / max) * (height - 34);
    const x = pad + index * barWidth;
    const center = edges.length > index ? (Number(edges[index]) + Number(edges[index + 1])) / 2 : low;
    ctx.fillStyle = center >= threshold ? 'rgba(124,156,255,0.9)' : 'rgba(255,255,255,0.18)';
    ctx.fillRect(x + 1, height - 22 - barHeight, Math.max(1, barWidth - 2), barHeight);
  }
  const tx = pad + ((threshold - low) / Math.max(0.0001, high - low)) * (width - pad * 2);
  ctx.strokeStyle = '#f0b45a';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(tx, 8);
  ctx.lineTo(tx, height - 18);
  ctx.stroke();
  ctx.fillStyle = 'rgba(255,255,255,0.45)';
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillText(low.toFixed(2), pad, height - 5);
  ctx.fillText(high.toFixed(2), width - pad - 34, height - 5);
  ctx.fillStyle = '#f0b45a';
  ctx.fillText('阈值 ' + threshold.toFixed(2), clamp(tx - 30, 4, width - 90), 16);
}

function scheduleAiTagPreview() {
  clearTimeout(state.aiTagTimer);
  els.aiTagThresholdValue.textContent = Number(els.aiTagThreshold.value).toFixed(3);
  state.aiTagTimer = setTimeout(() => loadAiTagPreview(Number(els.aiTagThreshold.value)), 320);
}

async function applyAiTag() {
  const tag = state.aiTagContext;
  if (!tag) return;
  els.aiTagApplyBtn.disabled = true;
  try {
    const body = { tagId: tag.id, threshold: Number(els.aiTagThreshold.value) };
    if (state.aiTagVisualWeight !== null) body.visualWeight = state.aiTagVisualWeight;
    const data = await api('/api/ai/tag/apply', { body });
    applyTagsPayload({ tags: data.tags, itemTags: data.itemTags });
    toast('已应用 ' + data.applied + ' 个弱标签，移除 ' + data.removed + ' 个旧弱标签');
    els.aiTagDialog.close();
  } catch (err) {
    toast(err.message || '无法应用标签', { type: 'error' });
  } finally {
    els.aiTagApplyBtn.disabled = false;
  }
}

function mapActiveData() {
  if (state.mapMode === '3d' && state.aiMapData3d) return state.aiMapData3d;
  return state.aiMapData;
}

function mapActiveDims() {
  const data = mapActiveData();
  return data && Number(data.dims) === 3 ? 3 : 2;
}

function mapBasePoints() {
  const data = mapActiveData();
  if (!data || !Array.isArray(data.points)) return [];
  return data.points.filter((point) => {
    const item = state.itemMap.get(point.id);
    if (!item) return false;
    if (!blockedVisible() && state.blocks[item.id]) return false;
    return itemMatchesTagFilter(item);
  });
}

function mapVisiblePoints() {
  const scope = state.mapScope;
  return mapBasePoints().filter((point) => {
    if (scope === 'all') return true;
    const item = state.itemMap.get(point.id);
    return item && item.kind === scope;
  });
}

function mapClusters(points = mapVisiblePoints()) {
  const counts = new Map();
  for (const point of points) counts.set(point.cluster, (counts.get(point.cluster) || 0) + 1);
  const list = [...counts.entries()]
    .map(([id, count]) => ({ id, count }))
    .sort((a, b) => (a.id < 0 ? 1 : 0) - (b.id < 0 ? 1 : 0) || b.count - a.count || a.id - b.id);
  let colorIndex = 0;
  return list.map((cluster) => ({
    ...cluster,
    color: cluster.id < 0 ? '#626a7d' : AI_CLUSTER_COLORS[colorIndex++ % AI_CLUSTER_COLORS.length]
  }));
}

function mapClusterTagLabels(points) {
  const global = new Map();
  const byCluster = new Map();
  for (const point of points) {
    const assignment = state.itemTags[point.id];
    if (!assignment) continue;
    const key = String(point.cluster);
    if (!byCluster.has(key)) byCluster.set(key, new Map());
    const bucket = byCluster.get(key);
    for (const [tagId, mode] of Object.entries(assignment)) {
      if (mode !== 'manual' || tagId === BLOCK_TAG_ID) continue;
      const tag = state.tags.find((entry) => entry.id === tagId);
      if (!tag) continue;
      bucket.set(tag.name, (bucket.get(tag.name) || 0) + 1);
      global.set(tag.name, (global.get(tag.name) || 0) + 1);
    }
  }
  const labels = new Map();
  for (const [key, bucket] of byCluster) {
    labels.set(key, [...bucket.entries()]
      .map(([name, count]) => ({ name, count, lift: count / Math.max(1, global.get(name) || count) }))
      .filter((entry) => entry.count >= 2)
      .sort((a, b) => b.lift - a.lift || b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'))
      .slice(0, 2)
      .map((entry) => entry.name));
  }
  return labels;
}

function showMapEmpty(title, text, buttonLabel, action) {
  if (!els.mapEmpty) return;
  els.mapEmpty.hidden = false;
  if (els.mapEmptyTitle) els.mapEmptyTitle.textContent = title || '';
  if (els.mapEmptyText) els.mapEmptyText.textContent = text || '';
  if (els.mapEmptyBtn) {
    els.mapEmptyBtn.hidden = !buttonLabel;
    els.mapEmptyBtn.textContent = buttonLabel || '';
    els.mapEmptyBtn.onclick = typeof action === 'function' ? action : null;
  }
}

function clearMapCanvas() {
  if (!els.mapCanvas) return;
  const geom = sizeMapCanvas();
  if (geom) geom.ctx.clearRect(0, 0, geom.w, geom.h);
}

function openMapTab() {
  if (state.type !== 'map') {
    state.type = 'map';
    state.aiMapSelected = null;
    resetMapView();
  }
  renderAll({ resetScroll: true });
}

function renderMapTab(options = {}) {
  if (!els.mapView) return;
  els.welcome.hidden = true;
  els.emptyState.hidden = true;
  els.grid.hidden = true;
  els.gridSentinel.hidden = true;
  els.loadingMore.hidden = true;
  els.mapView.hidden = false;
  if (options.resetScroll) {
    const main = document.getElementById('main');
    if (main) main.scrollTop = 0;
  }
  $$('#mapScope [data-map-scope]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-map-scope') === state.mapScope);
  });
  $$('#mapMode [data-map-mode]').forEach((button) => {
    button.classList.toggle('active', button.getAttribute('data-map-mode') === state.mapMode);
  });
  updateStatus();

  const enabled = aiEnabled();
  const installed = aiInstalled();
  if (!enabled || !installed) {
    state.aiMapData = null;
    state.aiMapData3d = null;
    hideMapPreview();
    els.mapMeta.textContent = '尚未启用';
    els.mapHint.textContent = enabled
      ? '安装本地 AI 运行环境和模型后，就能按画面相似度生成地图。'
      : '在设置里开启 AI 语义模块后，就能按画面相似度生成地图。';
    els.mapClusterCount.textContent = '—';
    els.mapClusterList.replaceChildren();
    els.mapPlayBtn.disabled = true;
    els.mapPlayLabel.textContent = '播放全部';
    els.mapReloadBtn.disabled = true;
    els.mapZoomHint.hidden = true;
    clearMapCanvas();
    showMapEmpty('相似性地图需要本地 AI', '所有计算都在本机完成，不会上传媒体。', enabled ? '去安装' : '去开启', () => openAiDialog());
    return;
  }

  const activeData = mapActiveData();
  const loading = state.mapMode === '3d' ? state.mapLoading3d : state.mapLoading;
  els.mapReloadBtn.disabled = !!loading;
  els.mapReloadBtn.title = state.mapMode === '3d' ? '重新计算三维投影与聚类' : '重新计算二维投影与聚类';
  if (!activeData) {
    hideMapPreview();
    const is3d = state.mapMode === '3d';
    els.mapMeta.textContent = loading ? (is3d ? '正在生成三维地图…' : '正在生成…') : '等待生成';
    els.mapHint.textContent = is3d
      ? '把已索引媒体的语义向量降到三维空间，第一次生成可能需要几十秒到一分钟。拖拽旋转，滚轮缩放。'
      : '把已索引媒体的语义向量降到二维，第一次生成可能需要几十秒。';
    els.mapClusterCount.textContent = '—';
    els.mapClusterList.replaceChildren();
    els.mapPlayBtn.disabled = true;
    els.mapPlayLabel.textContent = '播放全部';
    els.mapZoomHint.hidden = true;
    if (!loading) {
      showMapEmpty(is3d ? '还没有三维地图' : '还没有相似性地图', is3d ? '在三维空间里查看画面簇，拖拽旋转视角。' : '按画面相似度把媒体铺成一张图。颜色代表不同的画面簇。', is3d ? '生成三维地图' : '生成地图', () => reloadMap(true));
      reloadMap(false);
    } else {
      showMapEmpty(is3d ? '正在生成三维地图…' : '正在生成相似性地图…', is3d ? '模型会把每个已索引媒体的画面语义放到三维空间里。' : '模型会把每个已索引媒体的画面语义放到二维平面上。', null, null);
    }
    return;
  }

  const all = mapBasePoints();
  const points = mapVisiblePoints();
  const clusters = mapClusters(points);
  if (state.aiMapSelected !== null && !clusters.some((cluster) => String(cluster.id) === String(state.aiMapSelected))) {
    state.aiMapSelected = null;
  }
  const knownClusters = clusters.filter((cluster) => cluster.id >= 0).length;
  const method = String(activeData.method || 'umap').toUpperCase();
  const clusterMethod = activeData.clusterMethod === 'kmeans' ? 'KMeans 辅助分组' : 'HDBSCAN 密度聚类';
  let cacheNote = '';
  if (activeData.cached) {
    if (activeData.incremental) {
      const bits = [];
      if (activeData.added) bits.push('+' + activeData.added);
      if (activeData.removed) bits.push('-' + activeData.removed);
      if (activeData.changed) bits.push('~' + activeData.changed);
      cacheNote = ' · 增量' + (bits.length ? ' ' + bits.join(' ') : '');
    } else {
      cacheNote = ' · 缓存';
    }
  }
  els.mapMeta.textContent = points.length
    ? (state.mapMode === '3d' ? '3D · ' : '') + method + ' · ' + (all.length !== points.length ? points.length + ' / ' + all.length + ' 项 · ' : points.length + ' 项 · ') + (knownClusters ? knownClusters + ' 簇' : '未形成簇') + cacheNote
    : '这个范围没有点';
  els.mapMeta.title = clusterMethod;
  els.mapHint.textContent = points.length
    ? (state.mapMode === '3d'
      ? '拖拽旋转，滚轮缩放；高倍缩放下用缩略图替代圆点，悬停可预览。点击直接播放。'
      : '滚轮放大后可看到缩略图，悬停预览；右侧选择一簇后可以随机播放这一簇。拖拽平移，双击复位。')
    : '换一个媒体类型，或清除标签筛选后再试。';
  els.mapClusterCount.textContent = points.length + ' 项 · ' + clusters.length + ' 簇';
  renderMapClusters(points, clusters);
  els.mapPlayBtn.disabled = !points.length;
  els.mapPlayLabel.textContent = state.aiMapSelected === null ? '播放全部' : '播放本簇';
  els.mapZoomHint.hidden = !points.length;
  els.mapZoomHint.textContent = state.mapMode === '3d' ? '滚轮缩放 · 拖拽旋转 · 双击复位' : '滚轮缩放 · 拖拽平移 · 双击复位';
  if (!points.length) {
    clearMapCanvas();
    showMapEmpty('这个范围没有可展示的点', '换一个媒体类型，或清除标签筛选后再试。', null, null);
    return;
  }
  els.mapEmpty.hidden = true;
  requestAnimationFrame(() => drawMap());
}

function renderMapClusters(points, clusters) {
  if (!els.mapClusterList) return;
  els.mapClusterList.replaceChildren();
  const labels = mapClusterTagLabels(points);
  const all = el('button', 'map-cluster' + (state.aiMapSelected === null ? ' active' : ''));
  all.type = 'button';
  const allDot = el('span', 'map-cluster-dot');
  allDot.style.background = 'linear-gradient(135deg, #7c9cff, #b18cff)';
  const allText = el('span', 'map-cluster-text');
  allText.append(el('span', 'map-cluster-name', '全部'));
  allText.append(el('span', 'map-cluster-tags', '当前范围'));
  all.append(allDot, allText, el('span', 'map-cluster-count', points.length + ' 项'));
  all.addEventListener('click', () => { state.aiMapSelected = null; renderMapTab(); });
  els.mapClusterList.append(all);

  let knownIndex = 0;
  for (const cluster of clusters) {
    const name = cluster.id < 0 ? '未聚类' : '簇 ' + (++knownIndex);
    const tags = labels.get(String(cluster.id)) || [];
    const button = el('button', 'map-cluster' + (String(state.aiMapSelected) === String(cluster.id) ? ' active' : ''));
    button.type = 'button';
    button.title = tags.length ? name + ' · ' + tags.join(' · ') : name;
    const dot = el('span', 'map-cluster-dot');
    dot.style.background = cluster.color;
    const text = el('span', 'map-cluster-text');
    text.append(el('span', 'map-cluster-name', name));
    text.append(el('span', 'map-cluster-tags', tags.length ? tags.join(' · ') : '相似画面'));
    button.append(dot, text, el('span', 'map-cluster-count', cluster.count + ' 项'));
    button.addEventListener('click', () => {
      state.aiMapSelected = String(state.aiMapSelected) === String(cluster.id) ? null : cluster.id;
      renderMapTab();
    });
    els.mapClusterList.append(button);
  }
}

async function loadAiMap(force = false) {
  if (state.mapLoading) return;
  if (!aiEnabled() || !aiInstalled()) { renderMapTab(); return; }
  state.mapLoading = true;
  syncMapTask('2d', 'start');
  if (force) {
    state.aiMapData = null;
    state.aiMapSelected = null;
    resetMapView();
  }
  renderMapTab();
  if (els.mapReloadBtn) els.mapReloadBtn.disabled = true;
  try {
    const data = await api('/api/ai/map', { body: { force: !!force } });
    if (!data || !Array.isArray(data.points)) throw new Error('地图数据格式不正确');
    data.dims = 2;
    state.aiMapData = { ...data, points: data.points };
    state.aiMapSelected = null;
    resetMapView();
    renderMapTab();
    syncMapTask('2d', 'done', data);
    if (state.mapSearchPending) runMapSearch(state.mapSearchPending);
  } catch (err) {
    syncMapTask('2d', 'error', null, err);
    state.aiMapData = null;
    if (els.mapMeta) els.mapMeta.textContent = '生成失败';
    if (els.mapHint) els.mapHint.textContent = err.message || '无法生成相似性地图';
    showMapEmpty('生成地图失败', err.message || '无法生成相似性地图', '重试', () => loadAiMap(true));
  } finally {
    state.mapLoading = false;
    requestAnimationFrame(() => {
      if (!els.mapReloadBtn) return;
      els.mapReloadBtn.disabled = !!(state.mapMode === '3d' ? state.mapLoading3d : state.mapLoading);
      els.mapReloadBtn.title = state.mapMode === '3d' ? '重新计算三维投影与聚类' : '重新计算二维投影与聚类';
    });
  }
}

async function loadAiMap3d(force = false) {
  if (state.mapLoading3d) return;
  if (!aiEnabled() || !aiInstalled()) { renderMapTab(); return; }
  state.mapLoading3d = true;
  syncMapTask('3d', 'start');
  if (force) {
    state.aiMapData3d = null;
    state.aiMapSelected = null;
    resetMapView();
  }
  renderMapTab();
  if (els.mapReloadBtn) els.mapReloadBtn.disabled = true;
  try {
    const data = await api('/api/ai/map', { body: { dims: 3, force: !!force } });
    if (!data || !Array.isArray(data.points)) throw new Error('三维地图数据格式不正确');
    data.dims = 3;
    state.aiMapData3d = { ...data, points: data.points };
    state.aiMapSelected = null;
    resetMapView();
    renderMapTab();
    syncMapTask('3d', 'done', data);
    if (state.mapSearchPending) runMapSearch(state.mapSearchPending);
  } catch (err) {
    syncMapTask('3d', 'error', null, err);
    state.aiMapData3d = null;
    if (els.mapMeta) els.mapMeta.textContent = '生成失败';
    if (els.mapHint) els.mapHint.textContent = err.message || '无法生成三维地图';
    showMapEmpty('生成三维地图失败', err.message || '无法生成三维地图', '重试', () => loadAiMap3d(true));
  } finally {
    state.mapLoading3d = false;
    // A render triggered while the request was still marked loading can leave the
    // button disabled; re-evaluate on the next frame after the flag is cleared.
    requestAnimationFrame(() => {
      if (!els.mapReloadBtn) return;
      els.mapReloadBtn.disabled = !!(state.mapMode === '3d' ? state.mapLoading3d : state.mapLoading);
      els.mapReloadBtn.title = state.mapMode === '3d' ? '重新计算三维投影与聚类' : '重新计算二维投影与聚类';
    });
  }
}

function reloadMap(force = false) {
  if (state.mapMode === '3d') return loadAiMap3d(force);
  return loadAiMap(force);
}

function setMapMode(mode) {
  const next = mode === '3d' ? '3d' : '2d';
  if (state.mapMode === next) return;
  state.mapMode = next;
  state.aiMapSelected = null;
  state.mapSearch = null;
  if (els.mapSearchResults) els.mapSearchResults.hidden = true;
  hideMapPreview();
  resetMapView();
  renderMapTab();
  if (next === '3d' && !state.aiMapData3d) loadAiMap3d(false);
}

function setMapScope(scope) {
  const next = ['all', 'image', 'video'].includes(scope) ? scope : 'all';
  if (state.mapScope === next) return;
  state.mapScope = next;
  state.aiMapSelected = null;
  state.mapSearch = null;
  if (els.mapSearchResults) els.mapSearchResults.hidden = true;
  hideMapPreview();
  resetMapView();
  renderMapTab();
}

function mapBounds(points) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    const x = Number(point.x);
    const y = Number(point.y);
    const z = Number(point.z) || 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return { minX: 0, maxX: 1, minY: 0, maxY: 1, minZ: 0, maxZ: 1 };
  return { minX, maxX, minY, maxY, minZ: Number.isFinite(minZ) ? minZ : 0, maxZ: Number.isFinite(maxZ) ? maxZ : 1 };
}

function mapProject(point, bounds) {
  const spanX = Math.max(1e-6, bounds.maxX - bounds.minX);
  const spanY = Math.max(1e-6, bounds.maxY - bounds.minY);
  return {
    x: (Number(point.x) - bounds.minX) / spanX,
    y: (Number(point.y) - bounds.minY) / spanY
  };
}

function mapZBounds(points) {
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const point of points) {
    const z = Number(point.z) || 0;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minZ)) return { minZ: 0, maxZ: 1 };
  return { minZ, maxZ };
}

function map3dProject(point, bounds, yaw = state.mapYaw, pitch = state.mapPitch) {
  const spanX = Math.max(1e-6, bounds.maxX - bounds.minX);
  const spanY = Math.max(1e-6, bounds.maxY - bounds.minY);
  const zBottom = Number.isFinite(bounds.minZ) ? bounds.minZ : 0;
  const zTop = Number.isFinite(bounds.maxZ) ? bounds.maxZ : 1;
  const spanZ = Math.max(1e-6, zTop - zBottom);
  const x = ((Number(point.x) - bounds.minX) / spanX) * 2 - 1;
  const y = ((Number(point.y) - bounds.minY) / spanY) * 2 - 1;
  const z = (((Number(point.z) || 0) - zBottom) / spanZ) * 2 - 1;
  const cyaw = Math.cos(yaw);
  const syaw = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const rx = x * cyaw + z * syaw;
  const rz = -x * syaw + z * cyaw;
  const ry = y * cp - rz * sp;
  const depth = y * sp + rz * cp;
  const persp = 1 / (1.9 - depth * 0.55);
  return { x: rx * persp, y: ry * persp, depth, persp };
}

function map3dStableFit(geom, points, bounds) {
  // Pick one scale that keeps the cloud inside the canvas for every rotation.
  // Recomputing from the current yaw/pitch made the map "breathe" while dragging.
  const base = Math.min(geom.w, geom.h) * 0.36;
  let maxX = 0;
  let maxY = 0;
  const YAW_STEPS = 12;
  const PITCH_STEPS = 9;
  for (let yi = 0; yi < YAW_STEPS; yi += 1) {
    const yaw = (yi / YAW_STEPS) * Math.PI * 2;
    for (let pi = 0; pi < PITCH_STEPS; pi += 1) {
      const pitch = -1.1 + (pi / (PITCH_STEPS - 1)) * 2.2;
      let minX = Infinity, maxXNow = -Infinity, minY = Infinity, maxYNow = -Infinity;
      for (const point of points) {
        const p = map3dProject(point, bounds, yaw, pitch);
        if (p.x < minX) minX = p.x;
        if (p.x > maxXNow) maxXNow = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxYNow) maxYNow = p.y;
      }
      maxX = Math.max(maxX, Math.abs(minX), Math.abs(maxXNow));
      maxY = Math.max(maxY, Math.abs(minY), Math.abs(maxYNow));
    }
  }
  if (!Number.isFinite(maxX) || !Number.isFinite(maxY) || maxX < 1e-5 || maxY < 1e-5) return 1;
  const fitX = (geom.w * 0.41) / (maxX * base);
  const fitY = (geom.h * 0.41) / (maxY * base);
  return clamp(Math.min(fitX, fitY), 0.45, 3.6);
}

function mapScreenPoint(point, geom, bounds) {
  const cx = geom.w / 2;
  const cy = geom.h / 2;
  if (state.mapMode === '3d' && mapActiveDims() === 3) {
    const p = map3dProject(point, bounds);
    const base = Math.min(geom.w, geom.h) * 0.36 * state.mapScale * map3dFit;
    return {
      x: cx + p.x * base + state.mapPanX,
      y: cy + p.y * base + state.mapPanY,
      depth: p.depth,
      persp: p.persp,
      scale: p.persp
    };
  }
  const project = mapProject(point, bounds);
  const baseX = geom.pad + project.x * Math.max(1, geom.w - geom.pad * 2);
  const baseY = geom.pad + project.y * Math.max(1, geom.h - geom.pad * 2);
  return {
    x: cx + (baseX - cx) * state.mapScale + state.mapPanX,
    y: cy + (baseY - cy) * state.mapScale + state.mapPanY,
    depth: 0,
    persp: 1,
    scale: 1
  };
}

function sizeMapCanvas() {
  const canvas = els.mapCanvas;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const width = Math.round(rect.width * dpr);
  const height = Math.round(rect.height * dpr);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const pad = Math.max(18, Math.min(38, rect.width * 0.038));
  return { ctx, w: rect.width, h: rect.height, pad };
}

function scheduleMapDraw() {
  if (mapThumbRaf) return;
  mapThumbRaf = requestAnimationFrame(() => {
    mapThumbRaf = 0;
    drawMap();
  });
}

function requestMapThumb(item) {
  const cached = mapThumbCache.get(item.id);
  if (cached) return cached;
  const entry = { status: 'pending', img: null };
  mapThumbCache.set(item.id, entry);
  mapThumbQueue.push(item);
  pumpMapThumbQueue();
  return entry;
}

function pumpMapThumbQueue() {
  while (mapThumbLoading < 6 && mapThumbQueue.length) {
    const item = mapThumbQueue.shift();
    mapThumbLoading += 1;
    getThumb(item, { priority: false }).then((url) => {
      if (!url) throw new Error('no thumb');
      const image = new Image();
      image.decoding = 'async';
      image.onload = () => {
        mapThumbCache.set(item.id, { status: 'ready', img: image });
        mapThumbLoading = Math.max(0, mapThumbLoading - 1);
        pumpMapThumbQueue();
        scheduleMapDraw();
      };
      image.onerror = () => {
        mapThumbCache.set(item.id, { status: 'failed', img: null });
        mapThumbLoading = Math.max(0, mapThumbLoading - 1);
        pumpMapThumbQueue();
      };
      image.src = url;
    }).catch(() => {
      mapThumbCache.set(item.id, { status: 'failed', img: null });
      mapThumbLoading = Math.max(0, mapThumbLoading - 1);
      pumpMapThumbQueue();
    });
  }
}

function drawMapThumb(ctx, screen, item, size, color, selected) {
  const cached = requestMapThumb(item);
  const half = size / 2;
  if (cached.status !== 'ready') {
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(screen.x, screen.y, Math.max(3, size * 0.22), 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  const x = screen.x - half;
  const y = screen.y - half;
  const radius = Math.max(3, size * 0.12);
  ctx.save();
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, size, size, radius);
  else ctx.rect(x, y, size, size);
  ctx.clip();
  ctx.globalAlpha = 1;
  try { ctx.drawImage(cached.img, x, y, size, size); } catch (err) { /* ignore */ }
  ctx.restore();
  ctx.globalAlpha = selected ? 1 : 0.92;
  ctx.strokeStyle = selected ? '#ffe39a' : color;
  ctx.lineWidth = selected ? 1.8 : 1.1;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, size, size, radius);
  else ctx.rect(x, y, size, size);
  ctx.stroke();
  if (item.kind === 'video') {
    ctx.globalAlpha = 0.92;
    ctx.fillStyle = 'rgba(8,10,14,.66)';
    ctx.beginPath();
    ctx.arc(screen.x, screen.y, Math.max(4, size * 0.16), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(screen.x - size * 0.05, screen.y - size * 0.07);
    ctx.lineTo(screen.x - size * 0.05, screen.y + size * 0.07);
    ctx.lineTo(screen.x + size * 0.07, screen.y);
    ctx.closePath();
    ctx.fill();
  }
}

function drawMapSearchMark(ctx, geom, bounds, points) {
  const search = state.mapSearch;
  if (!search || !search.landing) return;
  const landing = search.landing;
  const screen = mapScreenPoint(landing, geom, bounds);
  if (!Number.isFinite(screen.x) || !Number.isFinite(screen.y)) return;
  ctx.save();
  ctx.globalAlpha = 0.9;
  ctx.strokeStyle = '#ffe39a';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.arc(screen.x, screen.y, 13, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 0.5;
  ctx.beginPath();
  ctx.arc(screen.x, screen.y, 22, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 0.8;
  ctx.beginPath();
  ctx.moveTo(screen.x - 7, screen.y); ctx.lineTo(screen.x + 7, screen.y);
  ctx.moveTo(screen.x, screen.y - 7); ctx.lineTo(screen.x, screen.y + 7);
  ctx.stroke();
  ctx.globalAlpha = 0.88;
  ctx.fillStyle = '#ffe39a';
  ctx.font = '11px "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('查询落点（近似）', screen.x, screen.y + 38);
  ctx.restore();
  if (els.mapSearchResults) {
    els.mapSearchResults.classList.toggle('is-top', screen.y > geom.h * 0.56);
  }
}

function drawMap() {
  if (!els.mapCanvas || els.mapView.hidden) return;
  const geom = sizeMapCanvas();
  if (!geom) return;
  const { ctx, w, h } = geom;
  ctx.clearRect(0, 0, w, h);
  const points = mapVisiblePoints();
  if (!points.length) return;
  const bounds = mapBounds(points);
  const clusters = mapClusters(points);
  const colorById = new Map(clusters.map((cluster) => [String(cluster.id), cluster.color]));
  const selectedKey = state.aiMapSelected === null ? null : String(state.aiMapSelected);
  const search = state.mapSearch;
  const hitIds = search ? search.ids : null;
  const baseRadius = clamp(2.15 * Math.sqrt(state.mapScale), 2.15, 4.6);
  const hasSelection = selectedKey !== null;
  const is3d = state.mapMode === '3d' && mapActiveDims() === 3;
  if (is3d) {
    const fitData = mapActiveData();
    const fitPoints = fitData && Array.isArray(fitData.points) && fitData.points.length ? fitData.points : points;
    const fitKey = `${w}x${h}:${fitPoints.length}:${fitData?.builtAt || ''}`;
    if (fitKey !== map3dFitKey) {
      map3dFit = map3dStableFit(geom, fitPoints, mapBounds(fitPoints));
      map3dFitKey = fitKey;
    }
  }
  const thumbThreshold = is3d ? 2.6 : 2.1;
  const showThumbs = state.mapScale >= thumbThreshold;
  const thumbSize = showThumbs ? clamp(18 + (state.mapScale - thumbThreshold) * 9, 34, 72) : 0;
  const occupied = new Set();
  let thumbDrawn = 0;
  const drawPoints = [];
  for (const point of points) {
    const screen = mapScreenPoint(point, geom, bounds);
    const isHit = hitIds ? hitIds.has(point.id) : false;
    const isSelected = search ? isHit : (!hasSelection || String(point.cluster) === selectedKey);
    drawPoints.push({ point, screen, isHit, isSelected, color: colorById.get(String(point.cluster)) || '#7c9cff' });
  }
  if (is3d) drawPoints.sort((a, b) => a.screen.depth - b.screen.depth);

  for (const entry of drawPoints) {
    if (entry.isSelected) continue;
    ctx.globalAlpha = search ? 0.08 : (hasSelection ? 0.09 : 0.14);
    ctx.fillStyle = entry.color;
    ctx.beginPath();
    ctx.arc(entry.screen.x, entry.screen.y, baseRadius * 0.78, 0, Math.PI * 2);
    ctx.fill();
  }

  for (const entry of drawPoints) {
    if (!entry.isSelected) continue;
    const { point, screen } = entry;
    let drewThumb = false;
    let thumbDrawSize = 0;
    if (showThumbs) {
      if (screen.x < -thumbSize || screen.x > w + thumbSize || screen.y < -thumbSize || screen.y > h + thumbSize) continue;
      const size = clamp(thumbSize * (0.88 + 0.12 * Math.min(1.25, screen.persp || 1)), 34, 84);
      const cellX = Math.floor(screen.x / (size + 7));
      const cellY = Math.floor(screen.y / (size + 7));
      const key = cellX + ':' + cellY;
      if (!occupied.has(key) && thumbDrawn < 90) {
        occupied.add(key);
        const item = state.itemMap.get(point.id);
        if (item) {
          drawMapThumb(ctx, screen, item, size, entry.color, entry.isHit);
          thumbDrawn += 1;
          drewThumb = true;
          thumbDrawSize = size;
        }
      }
      if (!drewThumb) {
        ctx.globalAlpha = 0.26;
        ctx.fillStyle = entry.color;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, Math.max(1.6, baseRadius * 0.55), 0, Math.PI * 2);
        ctx.fill();
      }
    } else {
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = entry.color;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, baseRadius * 2.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = state.mapHoverId === point.id ? 1 : 0.94;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, baseRadius * (entry.isHit ? 1.3 : 1), 0, Math.PI * 2);
      ctx.fill();
    }
    const ringRadius = drewThumb ? thumbDrawSize * 0.62 : Math.max(baseRadius + 5, baseRadius);
    if (entry.isHit) {
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = '#ffe39a';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, ringRadius, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (state.mapHoverId === point.id) {
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, ringRadius + 2.5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
  drawMapSearchMark(ctx, geom, bounds, points);
}

function mapPointAt(clientX, clientY) {
  if (!els.mapCanvas || !mapActiveData()) return null;
  const geom = sizeMapCanvas();
  if (!geom) return null;
  const rect = els.mapCanvas.getBoundingClientRect();
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const points = mapVisiblePoints();
  if (!points.length) return null;
  const bounds = mapBounds(points);
  let best = null;
  let bestDistance = 15;
  for (const point of points) {
    const screen = mapScreenPoint(point, geom, bounds);
    const distance = Math.hypot(screen.x - x, screen.y - y);
    if (distance < bestDistance) {
      best = { point, screen };
      bestDistance = distance;
    }
  }
  return best;
}

function scheduleMapHover(clientX, clientY) {
  if (mapHoverRaf) return;
  mapHoverRaf = requestAnimationFrame(() => {
    mapHoverRaf = 0;
    updateMapHover(clientX, clientY);
  });
}

function updateMapHover(clientX, clientY) {
  if (state.type !== 'map' || els.mapView.hidden) return;
  const hit = mapPointAt(clientX, clientY);
  const nextId = hit ? hit.point.id : null;
  if (nextId !== state.mapHoverId) {
    state.mapHoverId = nextId;
    drawMap();
  }
  if (!hit) {
    if (els.mapTip) els.mapTip.hidden = true;
    if (!mapPreviewItem || !els.mapPreview || els.mapPreview.hidden) scheduleMapPreviewHide();
    return;
  }
  clearTimeout(mapPreviewHideTimer);
  showMapTip(hit);
  scheduleMapPreview(hit);
}

function showMapTip(hit) {
  const item = state.itemMap.get(hit.point.id);
  if (!item || !els.mapTip || !els.mapStage) return;
  const detail = item.kind === 'video'
    ? (item.duration ? formatDuration(item.duration) : '视频')
    : (item.width && item.height ? item.width + '×' + item.height : '图片');
  els.mapTipName.textContent = item.name;
  els.mapTipMeta.textContent = (item.kind === 'video' ? '视频' : '图片') + ' · ' + detail;
  els.mapTip.hidden = false;
  const stageRect = els.mapStage.getBoundingClientRect();
  const tipWidth = els.mapTip.offsetWidth || 196;
  const tipHeight = els.mapTip.offsetHeight || 150;
  let left = hit.screen.x + 16;
  if (left + tipWidth > stageRect.width - 8) left = hit.screen.x - tipWidth - 16;
  left = clamp(left, 8, Math.max(8, stageRect.width - tipWidth - 8));
  let top = hit.screen.y + 16;
  if (top + tipHeight > stageRect.height - 8) top = hit.screen.y - tipHeight - 16;
  top = clamp(top, 8, Math.max(8, stageRect.height - tipHeight - 8));
  els.mapTip.style.left = left + 'px';
  els.mapTip.style.top = top + 'px';
  els.mapTipImg.removeAttribute('src');
  getThumb(item, { priority: true }).then((url) => {
    if (state.mapHoverId === item.id && url && els.mapTip && !els.mapTip.hidden) els.mapTipImg.src = url;
  }).catch(() => {
    if (state.mapHoverId === item.id && els.mapTip && !els.mapTip.hidden) els.mapTipImg.src = mediaUrl(item);
  });
}

function hideMapTip(redraw = true) {
  if (mapHoverRaf) { cancelAnimationFrame(mapHoverRaf); mapHoverRaf = 0; }
  if (els.mapTip) els.mapTip.hidden = true;
  const hadHover = state.mapHoverId !== null;
  state.mapHoverId = null;
  if (redraw && hadHover && state.type === 'map' && mapActiveData()) drawMap();
}

function positionMapPreview() {
  if (!els.mapPreview || !els.mapStage || !mapPreviewHit) return;
  const stageRect = els.mapStage.getBoundingClientRect();
  const expanded = els.mapPreview.classList.contains('is-expanded');
  const width = expanded ? 320 : 190;
  const height = expanded ? 330 : 190;
  let left = mapPreviewHit.screen.x + 22;
  if (left + width > stageRect.width - 10) left = mapPreviewHit.screen.x - width - 22;
  left = clamp(left, 10, Math.max(10, stageRect.width - width - 10));
  let top = mapPreviewHit.screen.y - height * 0.35;
  top = clamp(top, 10, Math.max(10, stageRect.height - height - 10));
  els.mapPreview.style.left = left + 'px';
  els.mapPreview.style.top = top + 'px';
}

function scheduleMapPreview(hit) {
  if (!hit || state.mapScale < 1.5) { hideMapPreview(); return; }
  if (mapPreviewItem && mapPreviewItem.id === hit.point.id && els.mapPreview && !els.mapPreview.hidden) {
    mapPreviewHit = hit;
    positionMapPreview();
    return;
  }
  clearTimeout(mapPreviewTimer);
  mapPreviewHit = hit;
  mapPreviewTimer = setTimeout(() => showMapPreview(hit), 260);
}

function scheduleMapPreviewHide() {
  if (!els.mapPreview || els.mapPreview.hidden) return;
  clearTimeout(mapPreviewHideTimer);
  mapPreviewHideTimer = setTimeout(() => hideMapPreview(), 180);
}

function showMapPreview(hit) {
  if (!hit || !els.mapPreview || !els.mapPreviewMedia) return;
  const item = state.itemMap.get(hit.point.id);
  if (!item || state.type !== 'map' || state.mapScale < 1.5) return;
  clearTimeout(mapPreviewHideTimer);
  clearTimeout(mapPreviewExpandTimer);
  mapPreviewTimer = 0;
  mapPreviewItem = item;
  mapPreviewHit = hit;
  els.mapPreviewMedia.replaceChildren();
  els.mapPreview.classList.remove('is-expanded', 'is-video', 'is-image');
  if (item.kind === 'video') {
    const video = document.createElement('video');
    video.src = mediaUrl(item);
    video.autoplay = true;
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'metadata';
    els.mapPreviewMedia.append(video);
    els.mapPreview.classList.add('is-video');
    video.play().catch(() => {});
    mapPreviewExpandTimer = setTimeout(() => {
      if (!mapPreviewItem || mapPreviewItem.id !== item.id || !els.mapPreview || els.mapPreview.hidden) return;
      els.mapPreview.classList.add('is-expanded');
      positionMapPreview();
      const playing = els.mapPreviewMedia.querySelector('video');
      if (playing) {
        playing.muted = false;
        playing.volume = 0.85;
        playing.play().catch(() => { playing.muted = true; });
      }
    }, 1500);
  } else {
    const img = document.createElement('img');
    img.alt = item.name;
    els.mapPreviewMedia.append(img);
    els.mapPreview.classList.add('is-image');
    getThumb(item, { priority: true }).then((url) => {
      if (mapPreviewItem && mapPreviewItem.id === item.id && img.isConnected) img.src = url || mediaUrl(item);
    }).catch(() => {
      if (mapPreviewItem && mapPreviewItem.id === item.id && img.isConnected) img.src = mediaUrl(item);
    });
    mapPreviewExpandTimer = setTimeout(() => {
      if (mapPreviewItem && mapPreviewItem.id === item.id && els.mapPreview && !els.mapPreview.hidden) {
        els.mapPreview.classList.add('is-expanded');
        positionMapPreview();
      }
    }, 1200);
  }
  els.mapPreviewName.textContent = item.name;
  els.mapPreview.hidden = false;
  positionMapPreview();
}

function hideMapPreview() {
  clearTimeout(mapPreviewTimer);
  clearTimeout(mapPreviewHideTimer);
  clearTimeout(mapPreviewExpandTimer);
  mapPreviewTimer = 0;
  mapPreviewItem = null;
  mapPreviewHit = null;
  if (!els.mapPreview) return;
  const video = els.mapPreviewMedia ? els.mapPreviewMedia.querySelector('video') : null;
  if (video) {
    try { video.pause(); } catch (err) { /* ignore */ }
    video.removeAttribute('src');
    try { video.load(); } catch (err) { /* ignore */ }
  }
  if (els.mapPreviewMedia) els.mapPreviewMedia.replaceChildren();
  els.mapPreview.hidden = true;
  els.mapPreview.classList.remove('is-expanded', 'is-video', 'is-image');
}

function openMapItem(item) {
  if (!item) return;
  const points = mapVisiblePoints();
  const ids = points.map((point) => state.itemMap.get(point.id)).filter(Boolean);
  if (!ids.length) return;
  let index = ids.findIndex((entry) => entry.id === item.id);
  if (index < 0) { ids.unshift(item); index = 0; }
  hideMapPreview();
  closeTagPopover(0);
  closeStackPopover(0);
  player.open(ids, index, { source: '相似性地图' });
}

function handleMapPointerMove(event) {
  if (!mapActiveData() || els.mapView.hidden) return;
  if (mapDrag.active) {
    const dx = event.clientX - mapDrag.startX;
    const dy = event.clientY - mapDrag.startY;
    if (Math.hypot(dx, dy) > 3) mapDrag.moved = true;
    if (mapDrag.moved && state.mapMode === '3d') {
      state.mapYaw = mapDrag.yaw + dx * 0.007;
      state.mapPitch = clamp(mapDrag.pitch + dy * 0.006, -1.1, 1.1);
      hideMapTip(false);
      hideMapPreview();
      drawMap();
    } else if (mapDrag.moved && state.mapScale > 1) {
      state.mapPanX = mapDrag.panX + dx;
      state.mapPanY = mapDrag.panY + dy;
      clampMapPan();
      drawMap();
    }
    return;
  }
  scheduleMapHover(event.clientX, event.clientY);
}

function handleMapPointerDown(event) {
  if (event.button !== 0 || !mapActiveData() || els.mapView.hidden) return;
  mapDrag.active = true;
  mapDrag.moved = false;
  mapDrag.startX = event.clientX;
  mapDrag.startY = event.clientY;
  mapDrag.panX = state.mapPanX;
  mapDrag.panY = state.mapPanY;
  mapDrag.yaw = state.mapYaw;
  mapDrag.pitch = state.mapPitch;
  mapDrag.pointerId = event.pointerId;
  if (els.mapCanvas.setPointerCapture) {
    try { els.mapCanvas.setPointerCapture(event.pointerId); } catch (err) { /* ignore */ }
  }
  els.mapCanvas.classList.add('is-dragging');
  hideMapTip(false);
  hideMapPreview();
}

function handleMapPointerUp(event) {
  if (!mapDrag.active) return;
  const moved = mapDrag.moved;
  mapDrag.active = false;
  mapDrag.moved = false;
  if (els.mapCanvas.classList) els.mapCanvas.classList.remove('is-dragging');
  if (els.mapCanvas.releasePointerCapture && mapDrag.pointerId !== null) {
    try { els.mapCanvas.releasePointerCapture(mapDrag.pointerId); } catch (err) { /* ignore */ }
  }
  mapDrag.pointerId = null;
  if (!moved) openMapAt(event.clientX, event.clientY);
}

function clampMapPan() {
  if (!els.mapCanvas) return;
  const rect = els.mapCanvas.getBoundingClientRect();
  const maxX = Math.max(0, (rect.width / 2) * (state.mapScale - 1));
  const maxY = Math.max(0, (rect.height / 2) * (state.mapScale - 1));
  state.mapPanX = clamp(state.mapPanX, -maxX, maxX);
  state.mapPanY = clamp(state.mapPanY, -maxY, maxY);
}

function handleMapWheel(event) {
  if (!mapActiveData() || els.mapView.hidden) return;
  event.preventDefault();
  if (!els.mapCanvas) return;
  const rect = els.mapCanvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const mx = event.clientX - rect.left;
  const my = event.clientY - rect.top;
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const oldScale = state.mapScale;
  const factor = event.deltaY < 0 ? 1.2 : 1 / 1.2;
  const nextScale = clamp(oldScale * factor, 1, 8);
  if (Math.abs(nextScale - oldScale) < 0.001) {
    if (oldScale === 1) { state.mapPanX = 0; state.mapPanY = 0; }
    return;
  }
  const worldX = (mx - cx - state.mapPanX) / oldScale;
  const worldY = (my - cy - state.mapPanY) / oldScale;
  state.mapScale = nextScale;
  state.mapPanX = mx - cx - worldX * nextScale;
  state.mapPanY = my - cy - worldY * nextScale;
  clampMapPan();
  hideMapTip(false);
  hideMapPreview();
  drawMap();
}

function resetMapView() {
  state.mapScale = 1;
  state.mapPanX = 0;
  state.mapPanY = 0;
  state.mapHoverId = null;
  state.mapYaw = -0.52;
  state.mapPitch = 0.26;
  map3dFit = 1;
  map3dFitKey = '';
  mapDrag.active = false;
  mapDrag.moved = false;
  if (els.mapTip) els.mapTip.hidden = true;
  hideMapPreview();
  drawMap();
}

function openMapAt(clientX, clientY) {
  const hit = mapPointAt(clientX, clientY);
  if (!hit) return;
  openMapItem(state.itemMap.get(hit.point.id));
}

function playMapCluster() {
  if (!mapActiveData()) return;
  const points = mapVisiblePoints().filter((point) => state.aiMapSelected === null || String(point.cluster) === String(state.aiMapSelected));
  const pool = points.map((point) => state.itemMap.get(point.id)).filter(Boolean);
  if (!pool.length) { toast('这个簇里没有可播放的媒体', { type: 'error' }); return; }
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [pool[index], pool[swap]] = [pool[swap], pool[index]];
  }
  let label = '全部';
  if (state.aiMapSelected !== null) {
    if (String(state.aiMapSelected) === '-1') label = '未聚类';
    else {
      const index = mapClusters().filter((cluster) => cluster.id >= 0).findIndex((cluster) => String(cluster.id) === String(state.aiMapSelected));
      label = '簇 ' + (index + 1);
    }
  }
  player.open(pool, 0, { source: '相似性地图 · ' + label });
}

async function runMapSearch(query) {
  const text = String(query || '').trim();
  if (!text) return;
  if (!aiEnabled() || !aiInstalled()) {
    toast('需要先开启并安装本地 AI', { type: 'error' });
    return;
  }
  if (state.type !== 'map') openMapTab();
  els.mapSearchInput.value = text;
  const data = mapActiveData();
  if (!data) {
    state.mapSearchPending = text;
    reloadMap(false);
    return;
  }
  state.mapSearchPending = '';
  if (els.mapSearchResults) els.mapSearchResults.hidden = false;
  if (els.mapResultsTitle) els.mapResultsTitle.textContent = '语义：' + text;
  if (els.mapResultsMeta) els.mapResultsMeta.textContent = '正在搜索…';
  if (els.mapResultsList) els.mapResultsList.replaceChildren();
  try {
    const result = await api('/api/ai/search', { body: { query: text, limit: 120 } });
    const pointIds = new Set(mapVisiblePoints().map((point) => point.id));
    const rows = (result.items || [])
      .filter((row) => row && pointIds.has(row.id) && state.itemMap.has(row.id))
      .sort((a, b) => Number(b.score) - Number(a.score));
    if (!rows.length) {
      state.mapSearch = null;
      if (els.mapResultsMeta) els.mapResultsMeta.textContent = '没有命中当前范围';
      drawMap();
      toast('这个范围里没有语义命中的媒体');
      return;
    }
    const scoreMap = new Map(rows.map((row) => [row.id, Number(row.score) || 0]));
    const top = rows.slice(0, 30);
    const minScore = Math.min(...top.map((row) => Number(row.score) || 0));
    const pointsById = new Map(mapVisiblePoints().map((point) => [point.id, point]));
    let wx = 0;
    let wy = 0;
    let wz = 0;
    let wsum = 0;
    for (const row of top) {
      const point = pointsById.get(row.id);
      if (!point) continue;
      const weight = Math.pow(Math.max(0.001, (Number(row.score) || 0) - minScore), 2);
      wx += Number(point.x) * weight;
      wy += Number(point.y) * weight;
      wz += (Number(point.z) || 0) * weight;
      wsum += weight;
    }
    const landing = wsum > 0 ? { x: wx / wsum, y: wy / wsum, z: wz / wsum } : null;
    state.mapSearch = {
      query: text,
      rows,
      ids: new Set(rows.map((row) => row.id)),
      scoreMap,
      landing,
      total: rows.length
    };
    renderMapSearchResults();
    drawMap();
  } catch (err) {
    if (els.mapResultsMeta) els.mapResultsMeta.textContent = err.message || '搜索失败';
    toast(err.message || '地图语义搜索失败', { type: 'error' });
  }
}

function renderMapSearchResults() {
  const search = state.mapSearch;
  if (!search || !els.mapResultsList) return;
  if (els.mapSearchResults) els.mapSearchResults.hidden = false;
  if (els.mapResultsTitle) els.mapResultsTitle.textContent = '语义：' + search.query;
  if (els.mapResultsMeta) els.mapResultsMeta.textContent = '命中 ' + search.total + ' 项 · 前 ' + Math.min(search.rows.length, 24) + ' 项';
  els.mapResultsList.replaceChildren();
  for (const row of search.rows.slice(0, 24)) {
    const item = state.itemMap.get(row.id);
    if (!item) continue;
    const card = el('button', 'map-result-card');
    card.type = 'button';
    card.dataset.mapResult = item.id;
    const thumb = el('div', 'map-result-thumb');
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    thumb.append(img);
    const score = Math.round((Number(row.score) || 0) * 100);
    thumb.append(el('span', 'map-result-score', score + '%'));
    const text = el('div', 'map-result-text');
    text.append(el('strong', 'map-result-name', item.name));
    text.append(el('span', 'map-result-meta', (item.kind === 'video' ? '视频' : '图片') + (item.duration ? ' · ' + formatDuration(item.duration) : '')));
    card.append(thumb, text);
    getThumb(item, { priority: false }).then((url) => {
      if (url && img.isConnected) img.src = url;
    }).catch(() => {});
    els.mapResultsList.append(card);
  }
}

function openMapResult(item) {
  if (!item) return;
  const search = state.mapSearch;
  const rows = search ? search.rows.map((row) => state.itemMap.get(row.id)).filter(Boolean) : [];
  const ids = rows.length ? rows : mapVisiblePoints().map((point) => state.itemMap.get(point.id)).filter(Boolean);
  let index = ids.findIndex((entry) => entry.id === item.id);
  if (index < 0) { ids.unshift(item); index = 0; }
  hideMapPreview();
  closeTagPopover(0);
  closeStackPopover(0);
  player.open(ids, index, { source: '相似性地图 · 语义「' + (search ? search.query : '') + '」' });
}

function clearMapSearch() {
  state.mapSearch = null;
  if (els.mapSearchResults) {
    els.mapSearchResults.hidden = true;
    els.mapSearchResults.classList.remove('is-top');
  }
  if (els.mapResultsList) els.mapResultsList.replaceChildren();
  drawMap();
}

function hideMapLayer() {
  if (!els.mapView) return;
  els.mapView.hidden = true;
  if (els.mapTip) els.mapTip.hidden = true;
  hideMapPreview();
  if (mapHoverRaf) { cancelAnimationFrame(mapHoverRaf); mapHoverRaf = 0; }
  state.mapHoverId = null;
  mapDrag.active = false;
  mapDrag.moved = false;
  if (els.mapCanvas) els.mapCanvas.classList.remove('is-dragging');
}

async function clearWeakTags() {
  if (!window.confirm('清除所有自动生成的弱标签？手动标签会保留。')) return;
  try {
    const result = await api('/api/tags', { body: { action: 'clear-weak' } });
    applyTagsPayload(result);
    toast('已清除 ' + result.removed + ' 个弱标签');
  } catch (err) {
    toast(err.message || '无法清除弱标签', { type: 'error' });
  }
}

async function openExtensionDialog() {
  els.extensionDialog.showModal();
  els.extensionPath.textContent = 'extension';
  try {
    const data = await api('/api/extension');
    if (data.path) els.extensionPath.textContent = data.path;
  } catch (err) { /* ignore */ }
}

async function installBrowserExtension(browser) {
  try {
    const data = await api('/api/extension/install', { method: 'POST', body: { browser } });
    if (data.path) els.extensionPath.textContent = data.path;
    if (!data.openedBrowser) toast('没找到 ' + (browser === 'chrome' ? 'Chrome' : 'Edge') + '，请手动打开扩展页', { type: 'error' });
    else toast('已打开扩展页和插件文件夹');
  } catch (err) {
    toast(err.message || '无法打开扩展页', { type: 'error' });
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制路径');
  } catch (err) {
    toast('复制失败，请手动选择路径', { type: 'error' });
  }
}

function createCard(entry, index) {
  const isStack = entry.type === 'stack';
  const item = entry.cover;
  const card = el('article', 'card' + (isStack ? ' is-stack' : ''));
  card.tabIndex = 0;
  card.draggable = true;
  card.classList.add('is-draggable');
  card.dataset.key = entry.key;
  card.style.setProperty('--delay', Math.min(index, 14) * 18 + 'ms');
  card._entry = entry;
  card._renderSig = entryRenderSignature(entry);
  const ratioItem = isStack ? entry.cover : item;
  card._aspect = ratioItem && ratioItem.width > 0 && ratioItem.height > 0 ? ratioItem.width / ratioItem.height : 1.08;
  card.setAttribute('aria-label', isStack ? '分组 ' + entry.name : entry.name);
  if (state.likes[item.id]) card.classList.add('is-liked');
  if (state.blocks[item.id]) card.classList.add('is-blocked');
  if (state.selected.has(item.id)) card.classList.add('is-selected');

  const frame = el('div', 'card-frame');
  const media = el('div', 'card-media loading');
  const fallback = el('div', 'card-fallback');
  fallback.append(icon(isStack ? 'stack' : item.kind === 'video' ? 'video' : 'image'));
  media.append(fallback);
  const img = document.createElement('img');
  img.className = 'card-thumb';
  img.alt = '';
  img.decoding = 'async';
  img.loading = 'lazy';
  media.append(img);
  const privacyMask = el('div', 'privacy-mask');
  privacyMask.append(icon('lock'), el('span', '', '隐私模式'));
  media.append(privacyMask);
  frame.append(media);
  frame.append(el('div', 'card-shade'));

  const top = el('div', 'card-top');
  const badges = el('div', 'badges');
  if (isStack) {
    badges.append(makeBadge('stack', entry.items.length + ' 项', 'badge-stack'));
    appendHevcBadge(badges, entry.items, '含 HEVC');
  } else if (item.kind === 'video') {
    badges.append(makeBadge('video', item.duration ? formatDuration(item.duration) : '视频'));
    if (item.playable === false) badges.append(makeBadge(null, '不支持播放', 'badge-blocked'));
    else appendHevcBadge(badges, [item], '需 Edge');
  } else if (String(item.ext || '').toLowerCase() === 'gif') {
    badges.append(makeBadge('image', 'GIF'));
  }
  if (state.blocks[item.id]) badges.append(makeBadge('eye-off', '已屏蔽', 'badge-blocked'));
  else if (!isStack && state.likes[item.id]) badges.append(makeBadge('heart', '喜欢', 'badge-like'));
  top.append(badges);

  const quick = el('div', 'card-quick');
  if (!isStack) {
    const likeBtn = el('button', 'quick-btn' + (state.likes[item.id] ? ' liked' : ''));
    likeBtn.type = 'button';
    likeBtn.title = state.likes[item.id] ? '取消喜欢' : '喜欢';
    likeBtn.append(icon('heart'));
    likeBtn.addEventListener('click', (event) => { event.stopPropagation(); toggleLike(item); });
    const blockBtn = el('button', 'quick-btn' + (state.blocks[item.id] ? ' blocked' : ''));
    blockBtn.type = 'button';
    blockBtn.title = state.blocks[item.id] ? '取消屏蔽' : '屏蔽';
    blockBtn.append(icon('eye-off'));
    blockBtn.addEventListener('click', (event) => { event.stopPropagation(); toggleBlock(item); });
    quick.append(likeBtn, blockBtn);
  }
  const trashBtn = el('button', 'quick-btn card-trash-btn');
  trashBtn.type = 'button';
  trashBtn.title = isStack ? '把整组移入待删除' : '移入待删除';
  trashBtn.append(icon('trash'));
  trashBtn.addEventListener('click', (event) => { event.stopPropagation(); addEntryToTrash(entry); });
  quick.append(trashBtn);
  top.append(quick);
  frame.append(top);

  if (!isStack && item.kind === 'video' && item.playable !== false) {
    const play = el('div', 'card-play');
    play.append(icon('play'));
    frame.append(play);
  }

  const hoverbar = el('div', 'card-hoverbar');
  if (isStack) {
    const expand = el('button', 'hover-chip');
    expand.type = 'button';
    expand.append(icon('stack'), document.createTextNode('展开'));
    expand.addEventListener('click', (event) => { event.stopPropagation(); openStackModal(entry); });
    hoverbar.append(expand);
  }
  const detailBtn = el('button', 'hover-chip card-detail-btn');
  detailBtn.type = 'button';
  detailBtn.title = '更多信息';
  detailBtn.append(icon('info'));
  detailBtn.addEventListener('click', (event) => { event.stopPropagation(); openCardDetail(card, entry); });
  hoverbar.append(detailBtn);
  const reveal = el('button', 'hover-chip');
  reveal.type = 'button';
  reveal.title = '在资源管理器中显示';
  reveal.append(icon('folder'));
  reveal.addEventListener('click', (event) => { event.stopPropagation(); revealItem(item); });
  hoverbar.append(reveal);
  frame.append(hoverbar);

  const info = el('div', 'card-info');
  const title = el('div', 'card-title', isStack ? entry.name : item.name);
  title.title = isStack ? entry.name : item.path;
  info.append(title);
  const sub = el('div', 'card-sub');
  if (isStack) {
    const images = entry.items.filter((i) => i.kind === 'image').length;
    const videos = entry.items.length - images;
    const parts = [];
    if (images) parts.push(images + ' 图');
    if (videos) parts.push(videos + ' 视频');
    sub.append(document.createTextNode(parts.join(' · ')));
    sub.append(el('span', 'sep', '·'), el('span', 'sub-item', formatRelative(entry.time)));
  } else {
    sub.append(document.createTextNode(formatRelative(itemTime(item)) || formatDate(itemTime(item))));
    sub.append(el('span', 'sep', '·'));
    sub.append(el('span', 'sub-item', item.kind === 'video' ? (item.duration ? formatDuration(item.duration) : formatBytes(item.size)) : formatBytes(item.size)));
    if (item.width && item.height) {
      sub.append(el('span', 'sep', '·'));
      sub.append(el('span', 'sub-item', item.width + '×' + item.height));
    }
  }
  info.append(sub);
  frame.append(info);
  const tagDots = renderCardTagDots(entry.items);
  if (tagDots) frame.append(tagDots);
  card.append(frame);

  card.addEventListener('click', (event) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      if (!isStack) toggleSelection(item);
      return;
    }
    if (state.selectMode) {
      if (isStack) { toast('分组请展开后选择单项'); return; }
      toggleSelection(item);
      return;
    }
    closeTagPopover(0);
    openEntry(entry);
  });
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (state.selectMode && !isStack) toggleSelection(item);
      else openEntry(entry);
    }
  });
  card.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openCardMenu(event, entry);
  });

  card.addEventListener('dragstart', (event) => {
    if (event.target.closest('button')) { event.preventDefault(); return; }
    const ids = isStack ? entry.items.map((member) => member.id) : [item.id];
    beginItemDrag(event, {
      ids,
      fromStackId: isStack ? entry.stack.id : (item.stackId || null),
      label: isStack ? entry.name : item.name
    });
  });
  card.addEventListener('dragend', endItemDrag);
  card.addEventListener('dragover', (event) => {
    if (!canDropOnEntry(entry)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    card.classList.add('is-drop-target');
  });
  card.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && card.contains(event.relatedTarget)) return;
    card.classList.remove('is-drop-target');
  });
  card.addEventListener('drop', (event) => {
    if (!canDropOnEntry(entry)) return;
    event.preventDefault();
    event.stopPropagation();
    const drag = state.drag;
    state.dragDropped = true;
    card.classList.remove('is-drop-target');
    if (entry.type === 'stack') addToGroup({ targetStackId: entry.stack.id }, drag);
    else addToGroup({ targetId: entry.item.id }, drag);
  });

  let hoverTimer = 0;
  let hoverRaf = 0;
  let hoverPointX = 0;
  let dockOpensLeft = false;
  let dockWidth = expectedTagDockWidth(entry);
  const syncDockGeometry = (rect) => {
    const vw = window.innerWidth || document.documentElement.clientWidth;
    dockWidth = expectedTagDockWidth(entry);
    // The dock flips to the left when there is no room on the right. Mirror the
    // trigger zone with it, otherwise the pointer would have to travel far.
    dockOpensLeft = rect.right + dockWidth + 8 > vw - 10;
  };
  const inTagZone = (x, rect) => (dockOpensLeft
    ? x <= rect.left + rect.width / 3
    : x >= rect.left + rect.width * (2 / 3));
  const handleDockPointer = (x) => {
    if (state.drag) return;
    if (inTagZone(x, card.getBoundingClientRect())) {
      if (!(tagPopoverCard === card && tagPopover && !tagPopover.hidden)) scheduleTagPopover(card, entry);
      return;
    }
    clearTimeout(tagPopoverTimer);
    tagPopoverTimer = 0;
    if (tagPopoverCard === card && tagPopover && !tagPopover.hidden && !tagPopover.matches(':hover') && !tagDockInputActive) {
      scheduleCloseTagPopover(60);
    }
  };
  card.addEventListener('mouseenter', (event) => {
    closeSearchSuggest();
    if (suppressHoverPreview) return;
    const enterRect = card.getBoundingClientRect();
    syncDockGeometry(enterRect);
    if (inTagZone(event.clientX, enterRect)) scheduleTagPopover(card, entry);
    if (isStack) {
      if (entry.cover && entry.cover.kind === 'image') card.classList.add('privacy-revealed');
      scheduleStackPopover(card, entry);
      return;
    }
    clearTimeout(hoverTimer);
    const delay = clamp(Number(state.settings.hoverDelay) || 0, 0, 2000);
    hoverTimer = setTimeout(() => {
      card._hoverTimer = 0;
      startHoverPreview(card, entry);
    }, delay);
    card._hoverTimer = hoverTimer;
  });
  card.addEventListener('mousemove', (event) => {
    if (state.drag) return;
    hoverPointX = event.clientX;
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      if (!card.isConnected) return;
      handleDockPointer(hoverPointX);
    });
  });
  card.addEventListener('mouseleave', (event) => {
    clearTimeout(hoverTimer);
    card._hoverTimer = 0;
    cancelAnimationFrame(hoverRaf);
    hoverRaf = 0;
    const toDock = !!(event.relatedTarget && tagPopover && tagPopover.contains(event.relatedTarget));
    const toStage = !!(event.relatedTarget && event.relatedTarget.closest && event.relatedTarget.closest('.hover-stage'));
    if (toStage) {
      clearTimeout(tagPopoverCloseTimer);
      clearTimeout(hoverStageExitTimer);
      return;
    }
    if (toDock) {
      clearTimeout(tagPopoverCloseTimer);
    } else {
      scheduleCloseTagPopover(card.classList.contains('preview-zoomed') ? 90 : 60);
      stopHoverPreview(card);
    }
    if (isStack) scheduleCloseStackPopover();
  });

  return card;
}

function hydrateCard(card) {
  if (!card || card._hydrated) return;
  card._hydrated = true;
  const entry = card._entry;
  if (!entry) return;
  const media = card.querySelector('.card-media');
  const img = card.querySelector('.card-thumb');
  if (!media || !img) return;
  getThumb(entry.cover).then((url) => {
    if (!card.isConnected) return;
    media.classList.remove('loading');
    if (!url) {
      media.classList.add('no-thumb');
      return;
    }
    img.addEventListener('load', () => { media.classList.remove('loading'); media.classList.add('has-thumb'); }, { once: true });
    img.addEventListener('error', () => { media.classList.add('is-broken'); media.classList.remove('loading'); }, { once: true });
    img.src = url;
  }).catch(() => {
    media.classList.remove('loading');
    media.classList.add('no-thumb');
  });
}

function syncHoverStageMarks() {
  if (!hoverStage || hoverStage.hidden || !hoverStageItem) return;
  const button = hoverStage.querySelector('.hover-stage-like');
  if (!button) return;
  const liked = !!state.likes[hoverStageItem.id];
  button.classList.toggle('liked', liked);
  button.title = liked ? '取消喜欢' : '喜欢';
}

function ensureHoverStage() {
  if (hoverStage) return hoverStage;
  hoverStage = el('div', 'hover-stage');
  hoverStage.hidden = true;
  hoverStage.addEventListener('mouseenter', () => {
    clearTimeout(hoverStageExitTimer);
    clearTimeout(hoverStageHideTimer);
  });
  hoverStage.addEventListener('mouseleave', () => {
    clearTimeout(hoverStageExitTimer);
    hoverStageExitTimer = setTimeout(() => {
      if (tagPopover && (tagPopover.matches(':hover') || tagPopover.contains(document.activeElement))) return;
      if (hoverStageCard) stopHoverPreview(hoverStageCard);
    }, 180);
  });
  hoverStage.addEventListener('click', (event) => {
    if (event.target.closest('.hover-stage-tag-zone, .hover-stage-controls')) return;
    if (hoverStageCard && hoverStageCard._entry) openEntry(hoverStageCard._entry);
  });
  document.body.append(hoverStage);
  return hoverStage;
}

function expandHoverPreview(card, entry, item = entry.cover) {
  if (!card || !card.isConnected || state.drag) return;
  if (cardDetail && !cardDetail.hidden) closeCardDetail();
  const preview = card._preview;
  if (!preview || !preview.isConnected) return;
  if (hoverStageCard && hoverStageCard !== card) collapseHoverPreview(hoverStageCard);
  const rect = card.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  let aspect = card._aspect > 0 ? card._aspect : 1.08;
  if (preview.tagName === 'VIDEO' && preview.videoWidth && preview.videoHeight) {
    aspect = preview.videoWidth / preview.videoHeight;
  }
  // Stack items can live inside a top-layer <dialog>; move the stage there so it
  // is not painted behind the dialog backdrop. The dialog temporarily allows
  // overflow so the enlarged stage can extend past the dialog box.
  const dialogHost = card.closest('dialog[open]');
  const stageHost = dialogHost || document.body;
  if (dialogHost) dialogHost.classList.add('has-hover-stage');
  const maxWidth = vw * 0.72;
  const maxHeight = vh * 0.78;
  let width = clamp(rect.width * 2.45, 380, maxWidth);
  let height = width / aspect;
  if (height > maxHeight) { height = maxHeight; width = height * aspect; }
  if (width > maxWidth) { width = maxWidth; height = width / aspect; }
  const boundLeft = 16;
  const boundRight = vw - 16;
  const boundTop = 72;
  const boundBottom = vh - 40;
  const left = clamp(rect.left + rect.width / 2 - width / 2, boundLeft, Math.max(boundLeft, boundRight - width));
  const top = clamp(rect.top + rect.height / 2 - height / 2, boundTop, Math.max(boundTop, boundBottom - height));

  const stage = ensureHoverStage();
  if (stage.parentNode !== stageHost) {
    const oldHost = stage.parentNode && stage.parentNode.closest ? stage.parentNode.closest('dialog') : null;
    if (oldHost) oldHost.classList.remove('has-hover-stage');
    stageHost.append(stage);
  }
  clearTimeout(hoverStageHideTimer);
  stage.hidden = false;
  stage.classList.remove('open', 'is-muted', 'is-privacy-muted');
  stage.replaceChildren();
  if (preview.tagName === 'VIDEO') {
    try { preview.pause(); } catch (err) { /* ignore */ }
  }

  const media = document.createElement(preview.tagName === 'VIDEO' ? 'video' : 'img');
  media.className = 'hover-stage-media';
  media.src = mediaUrl(item);
  media.alt = '';
  if (media.tagName === 'VIDEO') {
    const privacyMuted = !!state.settings.privacyMode;
    media.loop = true;
    media.playsInline = true;
    media.preload = 'auto';
    media.muted = privacyMuted;
    media.defaultMuted = privacyMuted;
    const volume = clamp(Number(state.settings.volume) || 0, 0, 1);
    media.volume = volume;
    if (privacyMuted) stage.classList.add('is-privacy-muted');
    const startAt = preview.currentTime || 0;
    media.addEventListener('loadedmetadata', () => {
      try { media.currentTime = startAt; } catch (err) { /* ignore */ }
      const attempt = media.play();
      if (attempt && attempt.catch && !privacyMuted) {
        attempt.catch(() => {
          media.muted = true;
          stage.classList.add('is-muted');
          const retry = media.play();
          if (retry && retry.catch) retry.catch(() => {});
        });
      }
    }, { once: true });
  }
  stage.append(media);
  hoverStageItem = item;

  const controls = el('div', 'hover-stage-controls' + (media.tagName === 'VIDEO' ? '' : ' is-image'));
  if (media.tagName === 'VIDEO') {
    const progressRow = el('div', 'hover-stage-progress');
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'hover-stage-range';
    range.min = '0';
    range.max = '1000';
    range.step = '1';
    range.value = '0';
    range.title = '拖动预览进度';
    const time = el('span', 'hover-stage-time', '0:00 / 0:00');
    const update = () => {
      const duration = Number(media.duration);
      if (!Number.isFinite(duration) || duration <= 0) return;
      const ratio = clamp(media.currentTime / duration, 0, 1);
      range.value = String(Math.round(ratio * 1000));
      time.textContent = (formatDuration(media.currentTime) || '0:00') + ' / ' + (formatDuration(duration) || '0:00');
    };
    media.addEventListener('loadedmetadata', update);
    media.addEventListener('timeupdate', update);
    range.addEventListener('input', () => {
      const duration = Number(media.duration);
      if (!Number.isFinite(duration) || duration <= 0) return;
      media.currentTime = (Number(range.value) / 1000) * duration;
      update();
    });
    for (const type of ['click', 'pointerdown', 'pointerup']) {
      range.addEventListener(type, (event) => event.stopPropagation());
    }
    progressRow.append(range, time);
    controls.append(progressRow);
  }
  const actions = el('div', 'hover-stage-actions');
  const likeBtn = el('button', 'hover-stage-action hover-stage-like' + (state.likes[item.id] ? ' liked' : ''));
  likeBtn.type = 'button';
  likeBtn.title = state.likes[item.id] ? '取消喜欢' : '喜欢';
  likeBtn.append(icon('heart'), document.createTextNode('喜欢'));
  likeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleLike(item);
    syncHoverStageMarks();
  });
  const similarBtn = el('button', 'hover-stage-action');
  similarBtn.type = 'button';
  similarBtn.title = '查找相似画面';
  similarBtn.append(icon('sparkles'), document.createTextNode('相似'));
  similarBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    findSimilar(item);
  });
  actions.append(likeBtn, similarBtn);
  controls.append(actions);
  stage.append(controls);

  for (const side of ['left', 'right']) {
    const zone = el('div', 'hover-stage-tag-zone is-' + side);
    zone.dataset.side = side;
    zone.addEventListener('mouseenter', () => {
      clearTimeout(hoverStageExitTimer);
      if (hoverStageCard !== card) return;
      openTagPopoverFor(zone, entry, { context: 'stage', side });
    });
    zone.addEventListener('mouseleave', () => {
      if (tagPopoverContext === 'stage') scheduleCloseTagPopover(180);
    });
    stage.append(zone);
  }

  stage.style.transition = 'none';
  stage.style.left = Math.round(rect.left) + 'px';
  stage.style.top = Math.round(rect.top) + 'px';
  stage.style.width = Math.round(rect.width) + 'px';
  stage.style.height = Math.round(rect.height) + 'px';
  stage.style.opacity = '0';
  void stage.offsetWidth;
  stage.style.transition = '';
  hoverStageCard = card;
  startHoverStageWatch();
  card.classList.add('preview-zoomed');
  card.classList.add('privacy-revealed');
  requestAnimationFrame(() => {
    if (hoverStageCard !== card) return;
    stage.style.left = Math.round(left) + 'px';
    stage.style.top = Math.round(top) + 'px';
    stage.style.width = Math.round(width) + 'px';
    stage.style.height = Math.round(height) + 'px';
    stage.style.opacity = '';
    stage.classList.add('open');
  });
}

function clearHoverStageWatch() {
  if (!hoverStageWatchTimer) return;
  clearInterval(hoverStageWatchTimer);
  hoverStageWatchTimer = 0;
}

// Mouseleave is not reliable when the pointer leaves the window, when a dialog
// opens under the cursor, or when the stage is covered by another layer. Keep a
// tiny watchdog while a stage is open so a video can never keep playing in the
// background after the pointer has gone elsewhere.
function startHoverStageWatch() {
  if (hoverStageWatchTimer) return;
  hoverStageWatchTimer = setInterval(() => {
    if (!hoverStageCard || !hoverStage || hoverStage.hidden) {
      clearHoverStageWatch();
      return;
    }
    const stageHover = hoverStage.matches(':hover');
    const cardHover = hoverStageCard.matches(':hover');
    const dockKeep = !!(tagPopover && !tagPopover.hidden && (tagPopover.matches(':hover') || tagPopover.contains(document.activeElement)));
    if (stageHover || cardHover || dockKeep) return;
    clearTimeout(hoverStageExitTimer);
    stopHoverPreview(hoverStageCard);
  }, 240);
}

// Hard reset used before the grid is rebuilt, privacy is toggled, or the player
// opens. Unlike collapseHoverPreview this does not depend on hoverStageCard
// still pointing at a connected card, so orphan stage media cannot survive.
function resetHoverStage() {
  clearTimeout(hoverStageHideTimer);
  clearTimeout(hoverStageExitTimer);
  clearHoverStageWatch();
  const card = hoverStageCard;
  hoverStageCard = null;
  hoverStageItem = null;
  if (card) {
    clearTimeout(card._hoverTimer);
    card._hoverTimer = 0;
    clearTimeout(card._zoomTimer);
    card._zoomTimer = 0;
    card.classList.remove('preview-zoomed', 'previewing', 'privacy-revealed');
    const play = card.querySelector('.card-play');
    if (play) play.classList.remove('playing');
  }
  if (!hoverStage) return;
  for (const video of hoverStage.querySelectorAll('video')) {
    try { video.pause(); video.removeAttribute('src'); video.load(); } catch (err) { /* ignore */ }
  }
  hoverStage.hidden = true;
  hoverStage.classList.remove('open', 'is-muted', 'is-privacy-muted');
  hoverStage.replaceChildren();
  hoverStage.style.cssText = '';
  const hostDialog = hoverStage.parentElement && hoverStage.parentElement.closest ? hoverStage.parentElement.closest('dialog') : null;
  if (hostDialog) hostDialog.classList.remove('has-hover-stage');
}

function stopAllHoverPreviews() {
  for (const card of $$('.card.previewing, .stack-item.previewing, .card.preview-zoomed, .stack-item.preview-zoomed')) {
    stopHoverPreview(card);
  }
  resetHoverStage();
}

function collapseHoverPreview(card) {
  if (!hoverStage || hoverStageCard !== card) return;
  const stage = hoverStage;
  if (tagPopoverContext === 'stage' && tagPopoverCard && stage.contains(tagPopoverCard)) closeTagPopover(0);
  hoverStageCard = null;
  hoverStageItem = null;
  clearHoverStageWatch();
  card.classList.remove('preview-zoomed');
  const media = stage.firstElementChild;
  if (media && media.tagName === 'VIDEO') { try { media.pause(); } catch (err) { /* ignore */ } }
  stage.classList.remove('open');
  stage.style.transition = 'opacity 0.09s ease';
  stage.style.opacity = '0';
  clearTimeout(hoverStageHideTimer);
  hoverStageHideTimer = setTimeout(() => {
    if (hoverStageCard) return;
    stage.hidden = true;
    stage.replaceChildren();
    stage.classList.remove('is-muted', 'is-privacy-muted');
    stage.style.cssText = '';
    const hostDialog = stage.parentElement && stage.parentElement.closest ? stage.parentElement.closest('dialog') : null;
    if (hostDialog) hostDialog.classList.remove('has-hover-stage');
  }, 100);
}

function startHoverPreview(card, entry, item = entry.cover) {
  if (!card || !card.isConnected) return;
  stopHoverPreview(card);
  const isStackItem = card.classList.contains('stack-item');
  // The full-screen stack overlay already shows each item at a comfortable
  // size. Expanding a second hover stage would only dim the card behind the
  // overlay, so keep playback inline there.
  const inStackOverlay = !!card.closest('.stack-popover');
  const media = isStackItem ? card : card.querySelector('.card-media');
  const play = card.querySelector('.card-play');
  if (!media) return;
  const previewClass = isStackItem ? 'stack-item-preview' : 'card-preview';
  if (item.kind === 'video') {
    if (item.playable === false) return;
    const video = document.createElement('video');
    video.className = previewClass;
    video.src = mediaUrl(item);
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('loadeddata', () => { video.classList.add('ready'); if (play) play.classList.add('playing'); });
    video.addEventListener('playing', () => {
      card.classList.add('privacy-revealed');
      if (!inStackOverlay && !card._zoomTimer) card._zoomTimer = setTimeout(() => expandHoverPreview(card, entry, item), 2000);
    }, { once: true });
    video.addEventListener('error', () => {
      clearTimeout(card._zoomTimer);
      card._zoomTimer = 0;
      video.remove();
      if (play) play.classList.remove('playing');
      card.classList.remove('privacy-revealed');
    });
    media.append(video);
    card._preview = video;
    card.classList.add('previewing');
    const promise = video.play();
    if (promise && promise.catch) promise.catch(() => {});
    return;
  }
  if (String(item.ext || '').toLowerCase() === 'gif') {
    const gif = document.createElement('img');
    gif.className = previewClass;
    gif.alt = '';
    gif.src = mediaUrl(item);
    gif.addEventListener('load', () => {
      gif.classList.add('ready');
      card.classList.add('privacy-revealed');
      if (!inStackOverlay && !card._zoomTimer) card._zoomTimer = setTimeout(() => expandHoverPreview(card, entry, item), 2000);
    });
    gif.addEventListener('error', () => gif.remove());
    media.append(gif);
    card._preview = gif;
    card.classList.add('previewing');
    return;
  }
  // Images reveal on hover; after the same dwell time they open the large stage.
  const image = isStackItem ? card.querySelector('.stack-item-thumb') : card.querySelector('.card-thumb');
  if (image) {
    card._preview = image;
    card.classList.add('privacy-revealed');
    if (!inStackOverlay && !card._zoomTimer) card._zoomTimer = setTimeout(() => expandHoverPreview(card, entry, item), 2000);
  }
}

function stopHoverPreview(card) {
  if (!card) return;
  clearTimeout(card._hoverTimer);
  card._hoverTimer = 0;
  clearTimeout(card._zoomTimer);
  card._zoomTimer = 0;
  collapseHoverPreview(card);
  card.classList.remove('preview-zoomed', 'previewing', 'privacy-revealed');
  const play = card.querySelector('.card-play');
  if (play) play.classList.remove('playing');
  const preview = card._preview;
  if (!preview) return;
  card._preview = null;
  if (preview.classList.contains('card-thumb') || preview.classList.contains('stack-item-thumb')) return;
  preview.classList.remove('ready');
  if (preview.tagName === 'VIDEO') {
    try { preview.pause(); preview.removeAttribute('src'); preview.load(); } catch (err) { /* ignore */ }
  }
  setTimeout(() => { if (preview.parentNode) preview.remove(); }, 180);
}

function stopStackPreviews(root) {
  if (!root) return;
  root.querySelectorAll('.stack-item').forEach((cell) => stopHoverPreview(cell));
}

function ensureCardDetail() {
  if (cardDetail) return;
  const root = el('div', 'card-detail');
  root.id = 'cardDetailPopover';
  root.hidden = true;
  const head = el('div', 'card-detail-head');
  const title = el('strong', '', '');
  title.id = 'cardDetailTitle';
  const close = el('button', 'card-detail-close');
  close.type = 'button';
  close.title = '关闭';
  close.append(icon('close'));
  close.addEventListener('click', closeCardDetail);
  head.append(title, close);
  const body = el('dl', 'card-detail-body');
  body.id = 'cardDetailBody';
  const actions = el('div', 'card-detail-actions');
  const reveal = el('button', 'btn btn-ghost btn-sm');
  reveal.type = 'button';
  reveal.append(icon('folder'), document.createTextNode('在文件夹中显示'));
  reveal.addEventListener('click', () => { if (cardDetailEntry) revealItem(cardDetailEntry.cover); });
  actions.append(reveal);
  root.append(head, body, actions);
  document.body.append(root);
  cardDetail = root;
}

function closeCardDetail() {
  if (cardDetail) cardDetail.hidden = true;
  cardDetailEntry = null;
}

function openCardDetail(card, entry) {
  ensureCardDetail();
  closeTagPopover(0);
  cardDetailEntry = entry;
  const cover = entry.cover;
  const isStack = entry.type === 'stack';
  const title = cardDetail.querySelector('.card-detail-head strong');
  title.textContent = isStack ? entry.name : cover.name;
  const body = cardDetail.querySelector('.card-detail-body');
  body.replaceChildren();
  const rows = [];
  if (isStack) {
    const images = entry.items.filter((item) => item.kind === 'image').length;
    const videos = entry.items.length - images;
    const bytes = entry.items.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
    rows.push(['类型', '分组 · ' + entry.items.length + ' 项']);
    rows.push(['包含', images + ' 张图片 · ' + videos + ' 个视频']);
    rows.push(['时间', formatDate(entry.time) + ' · ' + formatRelative(entry.time)]);
    rows.push(['总大小', formatBytes(bytes)]);
  } else {
    const ext = String(cover.ext || '').toUpperCase();
    rows.push(['类型', cover.kind === 'image' ? '图片 · ' + ext : '视频 · ' + ext + (cover.playable === false ? '（不支持播放）' : '')]);
    if (cover.width && cover.height) rows.push(['尺寸', cover.width + ' × ' + cover.height]);
    if (cover.kind === 'video') rows.push(['时长', formatDuration(cover.duration) || '未知']);
    rows.push(['大小', formatBytes(cover.size)]);
    rows.push(['时间', formatDate(itemTime(cover)) + ' · ' + formatRelative(itemTime(cover))]);
    const stat = state.mediaStats[cover.id] || {};
    rows.push(['观看', '播放 ' + (stat.plays || 0) + ' · 主动打开 ' + (stat.opens || 0) + ' · 跳过 ' + (stat.skips || 0)]);
  }
  const found = tagsOfItems(entry.items);
  rows.push([isStack ? '共有标签' : '标签', found.length ? found.map((info) => info.tag.name + (info.manual ? '' : '（弱）')).join('、') : '未打标签']);
  rows.push(['位置', isStack ? (entry.items[0] ? entry.items[0].path : '') : cover.path]);
  for (const [label, value] of rows) {
    const row = el('div', 'card-detail-row');
    row.append(el('dt', '', label), el('dd', '', value));
    body.append(row);
  }
  cardDetail.hidden = false;
  const rect = card.getBoundingClientRect();
  const width = cardDetail.offsetWidth || 320;
  const height = cardDetail.offsetHeight || 240;
  let left = clamp(rect.left, 12, Math.max(12, window.innerWidth - width - 12));
  let top = rect.bottom + 10;
  if (top + height > window.innerHeight - 12) top = Math.max(12, rect.top - height - 10);
  cardDetail.style.left = Math.round(left) + 'px';
  cardDetail.style.top = Math.round(top) + 'px';
}

function openEntry(entry) {
  if (!entry) return;
  closeStackPopover(0);
  closeTagPopover(0);
  // Opening the player while a stage is still on screen used to leave the
  // stage video playing behind the player. Tear every page preview down first.
  stopAllHoverPreviews();
  if (entry.type === 'stack') {
    recordOpen(entry.cover);
    player.open(entry.items, 0, { source: '分组 · ' + entry.name });
    return;
  }
  const item = entry.item;
  recordOpen(item);
  const list = flattenEntries();
  const index = list.findIndex((candidate) => candidate.id === item.id);
  const source = state.semantic.active ? '语义搜索 · ' + state.semantic.query : '媒体库';
  player.open(list.length ? list : [item], Math.max(0, index), { source });
}

function flattenEntries() {
  const out = [];
  for (const entry of state.entries) {
    for (const item of entry.items) out.push(item);
  }
  return out;
}

function shufflePlay() {
  closeStackPopover(0);
  if (!state.library || !state.library.items.length) {
    toast('先选择一个媒体文件夹', { type: 'error' });
    return;
  }
  const list = buildRandomPlaylist();
  if (!list.length) return;
  const start = list.length > 1 && list[0].id === state.lastPlayedId ? 1 : 0;
  const random = state.settings.random;
  const bits = [];
  if (random.recency !== 'random') bits.push(RECENCY_LABELS[random.recency]);
  if (random.affinity && random.affinity !== 'random') bits.push(AFFINITY_LABELS[random.affinity]);
  const source = '随机 · ' + (TYPE_LABELS[random.type] || '全部') + (bits.length ? ' · ' + bits.join(' · ') : '');
  player.open(list, start, { source });
}

function buildRandomPlaylist() {
  const random = state.settings.random;
  const showBlocked = blockedVisible();
  let pool = (state.library.items || []).filter((item) => showBlocked || !state.blocks[item.id]);
  if (random.type === 'image' || random.type === 'video') pool = pool.filter((item) => item.kind === random.type);
  if (random.likedOnly) {
    const liked = pool.filter((item) => state.likes[item.id]);
    if (!liked.length) {
      toast('还没有喜欢的媒体，先喜欢一些吧', { type: 'error' });
      return [];
    }
    pool = liked;
  }
  if (!pool.length) { toast('没有符合当前偏好的媒体', { type: 'error' }); return []; }

  const times = pool.map((item) => itemTime(item));
  const minTime = Math.min(...times);
  const maxTime = Math.max(...times);
  const span = Math.max(1, maxTime - minTime);
  const strength = clamp(Number(random.strength) || 0, 0, 1);
  const range = DURATION_RANGES[random.duration] || null;

  function weightOf(item) {
    let weight = 1;
    if (item.kind === 'video' && range) {
      const duration = Number(item.duration);
      if (Number.isFinite(duration) && duration > 0) {
        const inside = duration >= range[0] && duration < range[1];
        weight *= inside ? 1 : 0.14;
      } else {
        weight *= 0.6;
      }
    }
    if (random.affinity && random.affinity !== 'random') {
      const stat = state.mediaStats[item.id] || {};
      const plays = Math.max(0, Number(stat.plays) || 0);
      const opens = Math.max(0, Number(stat.opens) || 0);
      const skips = Math.max(0, Number(stat.skips) || 0);
      const engagement = plays + opens * 1.5 + (state.likes[item.id] ? 3 : 0);
      const familiarity = Math.log1p(engagement);
      if (random.affinity === 'favorite') {
        weight *= 1 + strength * familiarity * 1.6;
      } else if (random.affinity === 'rare') {
        weight /= 1 + strength * familiarity * 1.6;
      } else {
        const skipRate = skips / (plays + opens + skips + 1);
        const pull = strength * skipRate * 4;
        if (random.affinity === 'skipped') weight *= 1 + pull;
        else if (random.affinity === 'avoidskipped') weight /= 1 + pull;
      }
    }
    if (random.recency !== 'random' && span > 0) {
      const rank = clamp((itemTime(item) - minTime) / span, 0, 1);
      const score = random.recency === 'newer' ? rank : 1 - rank;
      weight *= Math.exp((score - 0.5) * strength * 3.2);
    }
    return Math.max(0.02, weight);
  }

  function keyFor(item) {
    const u = Math.random() || 0.0000001;
    return -Math.log(u) / weightOf(item);
  }

  if (random.stackMode === 'group') {
    const groups = new Map();
    for (const item of pool) {
      const groupKey = item.stackId && state.stackMap.has(item.stackId) ? 's:' + item.stackId : 'i:' + item.id;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(item);
    }
    const chosen = [];
    for (const group of groups.values()) {
      let best = null;
      let bestKey = Infinity;
      for (const item of group) {
        const key = keyFor(item);
        if (key < bestKey) { bestKey = key; best = item; }
      }
      if (best) chosen.push({ item: best, key: bestKey });
    }
    chosen.sort((a, b) => a.key - b.key);
    return chosen.map((entry) => entry.item);
  }

  const ordered = pool.map((item) => ({ item, key: keyFor(item) }));
  ordered.sort((a, b) => a.key - b.key);
  return ordered.map((entry) => entry.item);
}

async function setSetting(path, value, options = {}) {
  setDeep(state.settings, path, value);
  if (path === 'theme') setTheme(value);
  if (path === 'gridSize') {
    els.grid.dataset.size = value;
    els.settingGridSize.value = value;
    $$('#densityButtons [data-size]').forEach((button) => button.classList.toggle('active', button.getAttribute('data-size') === value));
    if (els.grid.dataset.layout === 'flow') layoutFlowGrid();
  }
  if (path === 'gridLayout') {
    const layout = value === 'flow' ? 'flow' : 'grid';
    els.grid.dataset.layout = layout;
    if (els.settingGridLayout) els.settingGridLayout.value = layout;
    $$('#layoutButtons [data-layout]').forEach((button) => button.classList.toggle('active', button.getAttribute('data-layout') === layout));
    // Flow mode positions cards inline; clear those before handing layout back
    // to CSS grid, otherwise the cards keep their old absolute coordinates.
    for (const card of $$('.card', els.grid)) {
      card.style.width = '';
      card.style.height = '';
      card.style.left = '';
      card.style.top = '';
    }
    els.grid.style.height = '';
    if (layout === 'flow') layoutFlowGrid();
  }
  if (path === 'privacyMode') {
    applyPrivacyMode(!!value);
    toast(value ? '隐私模式已开启：只有悬停时才显示画面' : '隐私模式已关闭');
  }
  if (path === 'showBlocked') {
    els.settingShowBlocked.checked = !!value;
    els.showBlockedBtn.classList.toggle('active', !!value);
    els.showBlockedBtn.title = value ? '隐藏已屏蔽媒体' : '显示已屏蔽媒体';
    player.showBlocked = !!value;
    if (!value) pruneBlockedFromPlayer();
  }
  if (path === 'backgroundMode') els.settingBackgroundMode.checked = !!value;
  if (path === 'watchFolder') {
    els.settingWatchFolder.checked = !!value;
    state.watchActive = !!value;
    updateWatchStatus();
  }
  if (path === 'volume') els.settingVolume.value = String(value);
  if (path === 'imageDuration') els.settingImageDuration.value = String(value);
  if (path === 'hoverDelay') els.settingHoverDelay.value = String(value);
  if (path === 'autoplay') els.settingAutoplay.checked = !!value;
  if (path === 'random.strength') {
    els.randomStrength.value = String(value);
    els.randomStrengthValue.textContent = Math.round(Number(value) * 100) + '%';
  }
  player.configure({ settings: state.settings, likes: state.likes, blocks: state.blocks, stats: state.mediaStats, tags: state.tags, itemTags: state.itemTags, showBlocked: state.settings.showBlocked });
  if (path === 'showBlocked') renderAll({ resetScroll: false, patch: true });
  if (path === 'watchFolder') updateWatchStatus();
  if (!options.quiet) updateStatus();
  queueSettingsSave(path, value);
}

let settingsSaveTimer = 0;
function queueSettingsSave(path, value) {
  state.settingsPending = deepMerge(state.settingsPending || {}, pathToObject(path, value));
  clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(savePendingSettings, 280);
}

async function savePendingSettings() {
  const patch = state.settingsPending;
  state.settingsPending = null;
  if (!patch) return;
  try {
    await api('/api/settings', { body: patch });
  } catch (err) {
    toast(err.message || '保存设置失败', { type: 'error' });
  }
}

async function toggleLike(item) {
  if (!item) return;
  const wasLiked = !!state.likes[item.id];
  if (wasLiked) delete state.likes[item.id];
  else state.likes[item.id] = { at: Date.now(), path: item.path };
  player.likes = state.likes;
  player.refreshFlags();
  syncHoverStageMarks();
  updateCardMarks();
  updateStatus();
  if (state.type === 'favorite') renderAll({ resetScroll: false, patch: true });
  try {
    await api('/api/like', { body: { id: item.id, value: !wasLiked } });
    toast(wasLiked ? '已取消喜欢' : '已喜欢', { icon: 'heart' });
  } catch (err) {
    if (wasLiked) state.likes[item.id] = { at: Date.now(), path: item.path };
    else delete state.likes[item.id];
    player.likes = state.likes;
    player.refreshFlags();
    syncHoverStageMarks();
    updateCardMarks();
    updateStatus();
    toast(err.message || '操作失败', { type: 'error' });
  }
}

function updateCardMarks() {
  $$('.card', els.grid).forEach((card) => {
    const entry = card._entry;
    if (!entry || entry.type === 'stack') return;
    const item = entry.cover;
    if (!item) return;
    const liked = !!state.likes[item.id];
    const blocked = !!state.blocks[item.id];
    card.classList.toggle('is-liked', liked);
    card.classList.toggle('is-blocked', blocked);
    const likeBtn = card.querySelector('.card-quick .quick-btn:first-child');
    if (likeBtn) {
      likeBtn.classList.toggle('liked', liked);
      likeBtn.title = liked ? '取消喜欢' : '喜欢';
    }
    const blockBtn = card.querySelector('.card-quick .quick-btn:nth-child(2)');
    if (blockBtn) {
      blockBtn.classList.toggle('blocked', blocked);
      blockBtn.title = blocked ? '取消屏蔽' : '屏蔽';
    }
  });
}

function pruneBlockedFromPlayer() {
  if (!player.isOpen) return;
  const onlyBlocked = activeTagFilterIds().includes(BLOCK_TAG_ID);
  if (!onlyBlocked && state.settings.showBlocked) return;
  const remaining = player.items.filter((candidate) => onlyBlocked ? !!state.blocks[candidate.id] : !state.blocks[candidate.id]);
  if (remaining.length === player.items.length) return;
  if (!remaining.length) { player.close('blocked'); return; }
  const currentId = player.item && player.item.id;
  const currentPos = remaining.findIndex((candidate) => candidate.id === currentId);
  const nextPos = currentPos >= 0 ? currentPos : Math.min(player.index, remaining.length - 1);
  player.setPlaylist(remaining, nextPos, player.source);
}

async function setBlockForItems(items, value) {
  const ids = [...new Set((items || []).map((item) => item && item.id).filter(Boolean))];
  if (!ids.length) return;
  const before = new Map(ids.map((id) => [id, state.blocks[id]]));
  for (const id of ids) {
    const item = items.find((candidate) => candidate && candidate.id === id);
    if (value) state.blocks[id] = { at: Date.now(), path: item ? item.path : '' };
    else delete state.blocks[id];
  }
  player.blocks = state.blocks;
  player.refreshFlags();
  pruneBlockedFromPlayer();
  if (tagPopover && !tagPopover.hidden) closeTagPopover(0);
  renderAll({ resetScroll: false, patch: true });
  updateStatus();
  if (els.tagsDialog && els.tagsDialog.open) renderTagList();
  try {
    await api('/api/block', { body: { ids, value } });
    toast(value ? '已屏蔽 ' + ids.length + ' 项' : '已取消屏蔽 ' + ids.length + ' 项', { icon: value ? 'eye-off' : 'eye' });
  } catch (err) {
    for (const id of ids) {
      if (before.get(id)) state.blocks[id] = before.get(id);
      else delete state.blocks[id];
    }
    player.blocks = state.blocks;
    player.refreshFlags();
    renderAll({ resetScroll: false, patch: true });
    updateStatus();
    if (tagPopoverEntry) renderTagDock(tagPopoverEntry, tagDockExpanded);
    toast(err.message || '操作失败', { type: 'error' });
  }
}

async function toggleBlock(item) {
  if (!item) return;
  const wasBlocked = !!state.blocks[item.id];
  if (wasBlocked) delete state.blocks[item.id];
  else state.blocks[item.id] = { at: Date.now(), path: item.path };
  player.blocks = state.blocks;
  player.refreshFlags();
  pruneBlockedFromPlayer();
  renderAll({ resetScroll: false, patch: true });
  updateStatus();
  try {
    await api('/api/block', { body: { id: item.id, value: !wasBlocked } });
    toast(wasBlocked ? '已取消屏蔽' : '已屏蔽，可在右上角重新显示', { icon: wasBlocked ? 'eye' : 'eye-off' });
  } catch (err) {
    if (wasBlocked) state.blocks[item.id] = { at: Date.now(), path: item.path };
    else delete state.blocks[item.id];
    player.blocks = state.blocks;
    player.refreshFlags();
    renderAll({ resetScroll: false, patch: true });
    updateStatus();
    toast(err.message || '操作失败', { type: 'error' });
  }
}

function toggleSelection(item) {
  if (!item) return;
  if (state.selected.has(item.id)) state.selected.delete(item.id);
  else state.selected.add(item.id);
  const card = $$('.card', els.grid).find((node) => node._entry && node._entry.cover && node._entry.cover.id === item.id);
  if (card) card.classList.toggle('is-selected', state.selected.has(item.id));
  updateSelectionBar();
}

function toggleSelectMode() {
  if (!state.library) { toast('先选择一个媒体文件夹', { type: 'error' }); return; }
  state.selectMode = !state.selectMode;
  if (!state.selectMode) state.selected.clear();
  updateSelectionBar();
  updateFilters();
  toast(state.selectMode ? '选择两张或更多卡片，然后合并为组' : '已退出选择模式', { duration: 3000 });
}

function updateSelectionBar() {
  const count = state.selected.size;
  els.selectionCount.textContent = String(count);
  els.selectionBar.hidden = !state.selectMode || count === 0;
  els.mergeBtn.disabled = count < 2;
}

function clearSelection() {
  state.selected.clear();
  state.selectMode = false;
  $$('.card.is-selected', els.grid).forEach((card) => card.classList.remove('is-selected'));
  updateSelectionBar();
  updateFilters();
}

async function mergeSelected() {
  const ids = Array.from(state.selected);
  if (ids.length < 2) { toast('至少选择两项', { type: 'error' }); return; }
  els.mergeBtn.disabled = true;
  try {
    const result = await api('/api/groups/merge', { body: { ids } });
    if (result.library) setLibrary(result.library, { resetScroll: false, patch: true });
    clearSelection();
    toast('已合并为一个分组');
  } catch (err) {
    toast(err.message || '合并失败', { type: 'error' });
  } finally {
    els.mergeBtn.disabled = false;
  }
}

function ensureStackDialog() {
  if (stackDialog) return;
  stackDialog = el('dialog', 'modal stack-modal');
  stackDialog.innerHTML =
    '<div class="modal-inner">' +
      '<div class="modal-head">' +
        '<div><p class="eyebrow">STACK</p><h2 id="stackTitle"></h2></div>' +
        '<div class="stack-modal-actions">' +
          '<button id="stackPlayBtn" class="btn btn-primary btn-sm" type="button">播放整组</button>' +
          '<button id="stackShuffleBtn" class="btn btn-ghost btn-sm" type="button">随机本组</button>' +
          '<button id="stackRenameBtn" class="btn btn-ghost btn-sm" type="button">改名</button>' +
          '<button id="stackSplitBtn" class="btn btn-ghost btn-sm" type="button">拆分</button>' +
          '<button id="stackCloseBtn" class="icon-btn" type="button" aria-label="关闭"><svg class="icon"><use href="#i-close"></use></svg></button>' +
        '</div>' +
      '</div>' +
      '<div class="stack-head-info"><span id="stackMeta"></span><span class="stack-hint">拖动缩略图到其他卡片可归组 · 点左上角设封面</span></div>' +
      '<div id="stackGrid" class="stack-grid"></div>' +
    '</div>';
  document.body.append(stackDialog);
  stackRefs = {
    title: document.getElementById('stackTitle'),
    meta: document.getElementById('stackMeta'),
    grid: document.getElementById('stackGrid'),
    play: document.getElementById('stackPlayBtn'),
    shuffle: document.getElementById('stackShuffleBtn'),
    rename: document.getElementById('stackRenameBtn'),
    split: document.getElementById('stackSplitBtn'),
    close: document.getElementById('stackCloseBtn')
  };
  stackRefs.close.addEventListener('click', () => stackDialog.close());
  stackDialog.addEventListener('click', (event) => { if (event.target === stackDialog) stackDialog.close(); });
  stackDialog.addEventListener('close', () => {
    hideCardMenu();
    if (tagPopoverCard && stackDialog.contains(tagPopoverCard)) closeTagPopover(0);
    stopStackPreviews(stackDialog);
  });
  stackRefs.play.addEventListener('click', () => {
    const entry = state.currentStackEntry;
    if (!entry) return;
    stackDialog.close();
    player.open(entry.items, 0, { source: '分组 · ' + entry.name });
  });
  stackRefs.shuffle.addEventListener('click', () => {
    const entry = state.currentStackEntry;
    if (!entry) return;
    const list = entry.items.slice();
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    stackDialog.close();
    player.open(list, 0, { source: '分组随机 · ' + entry.name });
  });
  stackRefs.rename.addEventListener('click', () => renameStack(state.currentStackEntry));
  stackRefs.title.title = '双击也可以改名';
  stackRefs.title.addEventListener('dblclick', () => renameStack(state.currentStackEntry));
  stackRefs.split.addEventListener('click', async () => {
    const entry = state.currentStackEntry;
    if (!entry) return;
    try {
      const result = await api('/api/groups/split', { body: { stackId: entry.stack.id } });
      if (result.library) setLibrary(result.library, { resetScroll: false, patch: true });
      stackDialog.close();
      toast('已拆散分组');
    } catch (err) {
      toast(err.message || '拆分失败', { type: 'error' });
    }
  });
}

function findStackEntry(stackId) {
  return state.entries.find((entry) => entry.type === 'stack' && entry.stack.id === stackId) || null;
}

async function renameStack(entry) {
  if (!entry || entry.type !== 'stack' || state.groupBusy) return;
  const name = window.prompt('新的分组名称（留空恢复默认）', entry.name);
  if (name === null) return;
  const nextName = name.trim();
  if (nextName === entry.name) return;
  state.groupBusy = true;
  try {
    const stackId = entry.stack.id;
    const wasModal = !!(stackDialog && stackDialog.open);
    const result = await api('/api/groups/rename', { body: { stackId, name: nextName } });
    if (result.library) {
      setLibrary(result.library, { resetScroll: false, patch: true });
      if (wasModal) {
        const next = findStackEntry(stackId);
        if (next) openStackModal(next);
        else if (stackDialog) stackDialog.close();
      }
      toast(nextName ? '已重命名分组' : '已恢复默认分组名称');
    }
  } catch (err) {
    toast(err.message || '重命名分组失败', { type: 'error' });
  } finally {
    state.groupBusy = false;
  }
}

function updateStackItemTagButton(button, item) {
  if (!button) return;
  const found = tagsOfItems([item]);
  button.classList.toggle('has-tags', found.length > 0);
  const first = found[0];
  button.style.setProperty('--tag-color', first ? first.tag.color : '#7c9cff');
  button.title = found.length
    ? '标签：' + found.map((info) => info.tag.name + (info.manual ? '' : '（弱）')).join('、') + ' · 点击编辑'
    : '给这个子项打标签';
}

function createStackItem(item, entry, compact) {
  const cell = el('div', 'stack-item' + (compact ? ' is-compact' : ''));
  cell.tabIndex = 0;
  cell.draggable = true;
  cell.dataset.id = item.id;
  cell.setAttribute('role', 'button');
  cell.setAttribute('aria-label', item.name);
  cell.title = item.name + ' · 拖动到其他卡片归组，拖到空白处移出分组';
  if (entry.stack.coverId === item.id) cell.classList.add('is-cover');
  cell._aspect = item.width > 0 && item.height > 0 ? item.width / item.height : 1;

  const img = document.createElement('img');
  img.className = 'stack-item-thumb';
  img.alt = '';
  img.loading = 'eager';
  img.decoding = 'async';
  cell.classList.add('is-loading');
  img.addEventListener('load', () => cell.classList.remove('is-loading', 'is-broken'));
  img.addEventListener('error', () => {
    cell.classList.remove('is-loading');
    if (!img.dataset.thumb) cell.classList.add('is-broken');
  });
  if (item.kind === 'image' && (item.size || 0) <= 4 * 1024 * 1024) img.src = mediaUrl(item);
  getThumb(item, { priority: true }).then((url) => {
    if (!url) { cell.classList.remove('is-loading'); if (!img.src) cell.classList.add('is-broken'); return; }
    img.dataset.thumb = '1';
    img.src = url;
  }).catch(() => { cell.classList.remove('is-loading'); });
  cell.append(img);
  cell.append(el('span', 'stack-item-name', item.name));

  const coverBtn = el('button', 'stack-cover-btn' + (entry.stack.coverId === item.id ? ' active' : ''));
  coverBtn.type = 'button';
  coverBtn.title = entry.stack.coverId === item.id ? '当前封面' : '设为分组封面';
  coverBtn.append(icon('check'), document.createTextNode(entry.stack.coverId === item.id ? '封面' : '设封面'));
  coverBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    setStackCover(entry, item);
  });
  cell.append(coverBtn);

  const like = el('span', 'stack-item-like' + (state.likes[item.id] ? ' liked' : ''));
  like.append(icon('heart'));
  like.title = '喜欢';
  like.addEventListener('click', (event) => { event.stopPropagation(); toggleLike(item); like.classList.toggle('liked', !!state.likes[item.id]); });
  cell.append(like);

  const itemEntry = {
    type: 'item', key: 'item:' + item.id, item, items: [item], cover: item,
    time: itemTime(item), name: item.name, size: item.size || 0, duration: item.duration || 0
  };
  cell._entry = itemEntry;
  const tagBtn = el('button', 'stack-item-tag');
  tagBtn.type = 'button';
  tagBtn.dataset.id = item.id;
  tagBtn.append(icon('tag'));
  updateStackItemTagButton(tagBtn, item);
  tagBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    stopHoverPreview(cell);
    openTagPopover(cell, itemEntry);
  });
  cell.append(tagBtn);

  const play = () => {
    stopHoverPreview(cell);
    const index = Math.max(0, entry.items.findIndex((member) => member.id === item.id));
    if (stackDialog && stackDialog.open) stackDialog.close();
    closeStackPopover(0);
    recordOpen(item);
    player.open(entry.items, index, { source: '分组 · ' + entry.name });
  };
  cell.addEventListener('click', play);
  cell.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); play(); }
  });
  cell.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    stopHoverPreview(cell);
    if (tagPopoverCard === cell) closeTagPopover(0);
    openCardMenu(event, itemEntry, stackDialog && stackDialog.open ? stackDialog : null);
  });
  cell.addEventListener('mouseenter', () => startHoverPreview(cell, entry, item));
  cell.addEventListener('mouseleave', () => {
    stopHoverPreview(cell);
    // A clicked tag button opens the dock without a hover timer. Close it as
    // soon as the pointer leaves the cell, unless the pointer reached the dock.
    if (tagPopoverCard === cell) scheduleCloseTagPopover(220);
  });
  cell.addEventListener('dragstart', (event) => {
    stopHoverPreview(cell);
    beginItemDrag(event, { ids: [item.id], fromStackId: entry.stack.id, label: item.name });
  });
  cell.addEventListener('dragend', endItemDrag);
  return cell;
}

async function setStackCover(entry, item) {
  if (!entry || !item || state.groupBusy) return;
  if (entry.stack.coverId === item.id) { toast('已经是这个分组的封面'); return; }
  state.groupBusy = true;
  try {
    const stackId = entry.stack.id;
    const wasModal = !!(stackDialog && stackDialog.open);
    const result = await api('/api/groups/cover', { body: { stackId, id: item.id } });
    if (result.library) {
      setLibrary(result.library, { resetScroll: false, patch: true });
      toast('已设为分组封面', { icon: 'check' });
      if (wasModal) {
        const next = findStackEntry(stackId);
        if (next) openStackModal(next);
        else if (stackDialog) stackDialog.close();
      }
    }
  } catch (err) {
    toast(err.message || '设置封面失败', { type: 'error' });
  } finally {
    state.groupBusy = false;
  }
}

function openStackModal(entry) {
  if (!entry || entry.type !== 'stack') return;
  closeStackPopover(0);
  ensureStackDialog();
  state.currentStackEntry = entry;
  stackRefs.title.textContent = entry.name;
  const images = entry.items.filter((item) => item.kind === 'image').length;
  const videos = entry.items.length - images;
  stackRefs.meta.textContent = entry.items.length + ' 项 · ' + images + ' 张图片 · ' + videos + ' 个视频 · ' + formatBytes(entry.size);
  stackRefs.grid.replaceChildren();
  entry.items.forEach((item) => stackRefs.grid.append(createStackItem(item, entry, false)));
  if (!stackDialog.open) stackDialog.showModal();
}

function stackTagDockOpen() {
  return !!(
    tagPopover && !tagPopover.hidden &&
    tagPopoverCard && stackPopover && !stackPopover.hidden &&
    stackPopover.contains(tagPopoverCard)
  );
}

function ensureStackPopover() {
  if (stackPopover) return;
  stackPopover = el('div', 'stack-popover');
  stackPopover.hidden = true;
  stackPopover.setAttribute('role', 'dialog');
  stackPopover.setAttribute('aria-label', '分组散布预览');
  stackPopover.innerHTML =
    '<div class="stack-pop-shell">' +
      '<div class="stack-pop-head" id="stackPopHead">' +
        '<div class="stack-pop-title"><span class="eyebrow">STACK</span><strong id="stackPopTitle"></strong><span id="stackPopMeta"></span></div>' +
        '<div class="stack-pop-actions">' +
          '<button id="stackPopPin" class="stack-pop-pin" type="button" title="固定散布视图">点击固定</button>' +
          '<button id="stackPopPlay" class="btn btn-primary btn-sm" type="button">播放整组</button>' +
          '<button id="stackPopManage" class="btn btn-ghost btn-sm" type="button">管理</button>' +
          '<button id="stackPopClose" class="stack-pop-close" type="button" aria-label="收拢分组" title="收拢 (Esc)"><svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg></button>' +
        '</div>' +
      '</div>' +
      '<div id="stackPopGrid" class="stack-pop-grid"></div>' +
    '</div>';
  document.body.append(stackPopover);
  stackPopoverRefs = {
    title: document.getElementById('stackPopTitle'),
    meta: document.getElementById('stackPopMeta'),
    grid: document.getElementById('stackPopGrid'),
    head: document.getElementById('stackPopHead'),
    pin: document.getElementById('stackPopPin'),
    play: document.getElementById('stackPopPlay'),
    manage: document.getElementById('stackPopManage'),
    close: document.getElementById('stackPopClose')
  };
  const keepOpen = () => clearTimeout(stackPopoverCloseTimer);
  stackPopoverRefs.grid.addEventListener('mouseover', (event) => {
    if (event.target.closest('.stack-item')) keepOpen();
  });
  stackPopoverRefs.head.addEventListener('mouseenter', keepOpen);
  stackPopoverRefs.head.addEventListener('mouseleave', () => scheduleCloseStackPopover());
  // A local scatter preview has no modal backdrop. Track the pointer against the
  // scattered cards instead of closing as soon as it leaves the source card.
  document.addEventListener('pointermove', (event) => {
    if (!stackPopover || stackPopover.hidden || stackPopoverPinned) return;
    if (pointInStackZone(event.clientX, event.clientY)) {
      clearTimeout(stackPopoverCloseTimer);
      return;
    }
    scheduleCloseStackPopover(320);
  }, { passive: true });
  // First click on the source stack pins the scatter; when pinned, a second
  // click surfaces the stack's normal open action. Outside clicks still pass
  // through, so another card or the player can take over normally.
  document.addEventListener('click', (event) => {
    if (!stackPopover || stackPopover.hidden || !stackPopoverSourceCard) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('#tagPopover') || target.closest('.stack-popover')) return;
    if (stackPopoverSourceCard.contains(target)) {
      if (target.closest('button, a, input, textarea, select')) return;
      event.preventDefault();
      event.stopPropagation();
      if (stackPopoverPinned) closeStackPopover();
      else pinStackPopover();
      return;
    }
    if (!stackPopoverPinned) closeStackPopover();
  }, true);
  stackPopoverRefs.pin.addEventListener('click', () => pinStackPopover());
  stackPopoverRefs.play.addEventListener('click', () => {
    const entry = stackPopoverEntry;
    if (!entry) return;
    closeStackPopover(0);
    player.open(entry.items, 0, { source: '分组 · ' + entry.name });
  });
  stackPopoverRefs.manage.addEventListener('click', () => {
    const entry = stackPopoverEntry;
    if (!entry) return;
    closeStackPopover(0);
    openStackModal(entry);
  });
  stackPopoverRefs.close.addEventListener('click', () => closeStackPopover());
  window.addEventListener('resize', () => closeStackPopover(0));
  document.getElementById('main').addEventListener('scroll', () => {
    if (stackTagDockOpen()) return;
    closeStackPopover(0);
  }, { passive: true });
}

function stackPreviewCardWidth(count, vw, vh) {
  let width = count <= 2 ? 194 : count <= 4 ? 176 : count <= 8 ? 156 : 132;
  if (vw < 1180) width *= 0.92;
  if (vh < 760) width *= 0.9;
  return Math.round(clamp(width, 104, 208));
}

function buildStackPreviewLayout(card, entry) {
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  const main = document.getElementById('main');
  const mainRect = main ? main.getBoundingClientRect() : null;
  const safe = {
    left: 12,
    right: vw - 12,
    top: Math.max(10, (mainRect ? mainRect.top : 0) + 6),
    bottom: Math.min(vh - 12, (mainRect ? mainRect.bottom : vh) - 8)
  };
  const src = card.getBoundingClientRect();
  const count = Math.max(1, entry.items.length);
  const width = Math.min(stackPreviewCardWidth(count, vw, vh), vw - 40, vh - 40);
  const sourceRect = { left: src.left, top: src.top, right: src.right, bottom: src.bottom };
  let cols = count <= 2 ? 2 : count <= 4 ? 2 : count <= 9 ? 3 : 4;
  const gap = count > 8 ? 12 : 14;
  const headH = 39;
  const headGap = 10;
  const gridSize = (n, w, c) => ({
    width: c * w + (c - 1) * gap,
    height: Math.ceil(n / c) * w + (Math.ceil(n / c) - 1) * gap
  });
  let g = gridSize(count, width, cols);
  // If a compact 4-column cloud is too tall for the visible content, add a
  // column instead of letting it run under the footer.
  const safeH = safe.bottom - safe.top;
  const safeW = safe.right - safe.left;
  if (g.height > safeH - headH - headGap - 16 && cols < 6) {
    while (cols < 6) {
      cols += 1;
      g = gridSize(count, width, cols);
      if (g.height <= safeH - headH - headGap - 16) break;
    }
  }
  const fit = g.width <= safeW && g.height <= safeH - headH - headGap - 16;
  const clampLeft = (left) => clamp(left, safe.left, Math.max(safe.left, safe.right - g.width));
  const clampTop = (top) => clamp(top, safe.top + headH + headGap, Math.max(safe.top + headH + headGap, safe.bottom - g.height));
  const sides = [];
  // Prefer opening into the larger free area beside the source card.
  const rightRoom = safe.right - (src.right + 18);
  const leftRoom = (src.left - 18) - safe.left;
  const belowRoom = safe.bottom - (src.bottom + 18);
  const aboveRoom = (src.top - 18) - (safe.top + headH + headGap);
  if (fit && rightRoom >= g.width) sides.push('right');
  if (fit && belowRoom >= g.height) sides.push('below');
  if (fit && leftRoom >= g.width) sides.push('left');
  if (fit && aboveRoom >= g.height) sides.push('above');
  let anchor = 'right';
  let left = clampLeft(src.right + 18);
  let top = clampTop(src.top);
  if (sides.length) {
    anchor = sides[0];
  }
  if (anchor === 'below') {
    left = clampLeft(src.left);
    // Leave room for the pill between the source card and the grid.
    top = clamp(src.bottom + headH + 26, safe.top + headH + headGap, Math.max(safe.top + headH + headGap, safe.bottom - g.height));
  } else if (anchor === 'left') {
    left = clampLeft(src.left - 18 - g.width);
    top = clampTop(src.top);
  } else if (anchor === 'above') {
    left = clampLeft(src.left);
    top = clamp(src.top - 18 - g.height, safe.top + headH + headGap, Math.max(safe.top + headH + headGap, safe.bottom - g.height));
  }
  // Fallback for a tiny window: center a narrower cloud in the content area.
  if (!sides.length) {
    cols = Math.max(1, Math.min(cols, Math.floor((safeW + gap) / (width + gap))));
    g = gridSize(count, width, cols);
    left = clampLeft(safe.left + (safeW - g.width) / 2);
    top = clamp(safe.top + headH + headGap, safe.top + headH + headGap, Math.max(safe.top + headH + headGap, safe.bottom - g.height));
    anchor = 'fallback';
  }
  const positions = [];
  const rows = Math.ceil(count / cols);
  for (let i = 0; i < count; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    positions.push({
      x: left + col * (width + gap),
      y: top + row * (width + gap)
    });
  }
  const usedCols = Math.min(cols, count);
  const usedRows = rows;
  const bounds = {
    left,
    top,
    right: left + usedCols * width + (usedCols - 1) * gap,
    bottom: top + usedRows * width + (usedRows - 1) * gap
  };
  return {
    width,
    cols,
    gap,
    positions,
    sourceRect,
    sourceCenter: { x: src.left + src.width / 2, y: src.top + src.height / 2 },
    clusterCenter: { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 },
    bounds,
    safe,
    anchor
  };
}

function pointInStackZone(x, y) {
  if (!stackPopover || stackPopover.hidden) return false;
  const rects = [];
  if (stackPopoverSourceCard && stackPopoverSourceCard.isConnected) {
    rects.push(stackPopoverSourceCard.getBoundingClientRect());
  }
  if (stackPopoverRefs && stackPopoverRefs.grid) {
    for (const item of stackPopoverRefs.grid.children) rects.push(item.getBoundingClientRect());
  }
  if (stackPopoverRefs && stackPopoverRefs.head) rects.push(stackPopoverRefs.head.getBoundingClientRect());
  if (tagPopover && !tagPopover.hidden && tagPopoverCard && stackPopover.contains(tagPopoverCard)) {
    rects.push(tagPopover.getBoundingClientRect());
  }
  if (!rects.length) return false;
  const pad = 24;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  rects.forEach((rect) => {
    minX = Math.min(minX, rect.left);
    minY = Math.min(minY, rect.top);
    maxX = Math.max(maxX, rect.right);
    maxY = Math.max(maxY, rect.bottom);
  });
  return x >= minX - pad && x <= maxX + pad && y >= minY - pad && y <= maxY + pad;
}

function positionStackHead() {
  if (!stackPopoverRefs || !stackPopoverRefs.head || !stackPopoverLayout) return;
  const head = stackPopoverRefs.head;
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const layout = stackPopoverLayout;
  const headW = head.offsetWidth || 260;
  const headH = head.offsetHeight || 39;
  const gap = 8;
  let left = clamp(layout.bounds.left, 12, Math.max(12, vw - headW - 12));
  let top = layout.bounds.top - headH - gap;
  if (top < layout.safe.top) {
    // Put the pill in the free gap between the source card and the cloud.
    top = Math.min(layout.safe.bottom - headH - 8, layout.bounds.bottom + gap);
    if (layout.anchor === 'below') {
      left = clamp(layout.sourceRect.left, 12, Math.max(12, vw - headW - 12));
      top = Math.min(layout.bounds.top - headH - gap, layout.safe.bottom - headH - 8);
    }
  }
  head.style.left = Math.round(left) + 'px';
  head.style.top = Math.round(Math.max(layout.safe.top, top)) + 'px';
}

function applyStackPreviewLayout(items, layout) {
  stackPopover.style.setProperty('--stack-card-w', layout.width + 'px');
  items.forEach((item, index) => {
    const pos = layout.positions[index];
    if (!pos) return;
    item.style.setProperty('--x', pos.x + 'px');
    item.style.setProperty('--y', pos.y + 'px');
    item.style.setProperty('--s', '1');
  });
  positionStackHead();
}

function scheduleStackPopover(card, entry) {
  if (!card || !entry || state.drag || state.selectMode) return;
  if (stackDialog && stackDialog.open) return;
  if (stackPopoverEntry && stackPopover && !stackPopover.hidden && stackPopoverEntry.stack.id === entry.stack.id) {
    clearTimeout(stackPopoverTimer);
    clearTimeout(stackPopoverCloseTimer);
    return;
  }
  clearTimeout(stackPopoverTimer);
  clearTimeout(stackPopoverCloseTimer);
  stackPopoverTimer = setTimeout(() => openStackPopover(card, entry), 900);
}

function openStackPopover(card, entry) {
  if (!card || !card.isConnected || state.drag || !entry) return;
  if (stackDialog && stackDialog.open) return;
  ensureStackPopover();
  clearTimeout(stackPopoverTimer);
  clearTimeout(stackPopoverCloseTimer);
  clearTimeout(stackPopoverHideTimer);
  const previousSource = stackPopoverSourceCard;
  if (previousSource && previousSource !== card) previousSource.classList.remove('is-stack-preview-source');
  stackPopoverEntry = entry;
  stackPopoverSourceCard = card;
  stackPopoverPinned = false;
  stackPopover.hidden = false;
  stackPopover.classList.remove('open', 'pinned');
  stackPopoverRefs.title.textContent = entry.name;
  const images = entry.items.filter((item) => item.kind === 'image').length;
  const videos = entry.items.length - images;
  stackPopoverRefs.meta.textContent = entry.items.length + ' 项 · ' + images + ' 图 · ' + videos + ' 视频';
  const layout = buildStackPreviewLayout(card, entry);
  stackPopoverLayout = layout;
  stackPopover.style.setProperty('--stack-card-w', layout.width + 'px');
  stopStackPreviews(stackPopover);
  stackPopoverRefs.grid.replaceChildren();
  entry.items.forEach((item) => stackPopoverRefs.grid.append(createStackItem(item, entry, true)));
  const startX = layout.sourceCenter.x - layout.width / 2;
  const startY = layout.sourceCenter.y - layout.width / 2;
  const items = [...stackPopoverRefs.grid.children];
  items.forEach((item) => {
    item.style.setProperty('--x', startX + 'px');
    item.style.setProperty('--y', startY + 'px');
    item.style.setProperty('--s', '0.22');
  });
  void stackPopoverRefs.grid.offsetWidth;
  applyStackPreviewLayout(items, layout);
  card.classList.add('is-stack-preview-source');
  requestAnimationFrame(() => {
    if (stackPopover && !stackPopover.hidden && stackPopoverEntry === entry) stackPopover.classList.add('open');
  });
}

function pinStackPopover() {
  if (!stackPopover || stackPopover.hidden || stackPopoverPinned) return;
  stackPopoverPinned = true;
  clearTimeout(stackPopoverCloseTimer);
  stackPopover.classList.add('pinned');
  requestAnimationFrame(() => positionStackHead());
}

function scheduleCloseStackPopover(delay = 380) {
  clearTimeout(stackPopoverTimer);
  clearTimeout(stackPopoverCloseTimer);
  if (!stackPopoverEntry || stackPopoverPinned) return;
  // Keep the scatter alive while its tag dock is open. The dock is a sibling of
  // the preview in the body, so moving the pointer onto it looks like leaving.
  if (stackTagDockOpen()) return;
  stackPopoverCloseTimer = setTimeout(() => closeStackPopover(), delay);
}

function closeStackPopover(immediate = false) {
  clearTimeout(stackPopoverTimer);
  clearTimeout(stackPopoverCloseTimer);
  if (!stackPopover || stackPopover.hidden || !stackPopoverEntry) return;
  const items = [...stackPopoverRefs.grid.children];
  const layout = stackPopoverLayout;
  const center = layout ? layout.sourceCenter : null;
  if (center) {
    const width = layout.width || 140;
    items.forEach((item) => {
      item.style.setProperty('--x', (center.x - width / 2) + 'px');
      item.style.setProperty('--y', (center.y - width / 2) + 'px');
      item.style.setProperty('--s', '0.22');
    });
  }
  const closeDock = !!(tagPopoverCard && stackPopover.contains(tagPopoverCard));
  const source = stackPopoverSourceCard;
  stopStackPreviews(stackPopover);
  stackPopover.classList.remove('pinned');
  stackPopoverPinned = false;
  if (source) source.classList.remove('is-stack-preview-source');
  stackPopoverEntry = null;
  stackPopoverLayout = null;
  stackPopoverSourceCard = null;
  clearTimeout(stackPopoverHideTimer);
  const finish = () => {
    if (!stackPopover || stackPopoverEntry) return;
    stackPopover.classList.remove('open');
    stackPopover.hidden = true;
    stackPopoverRefs.grid.replaceChildren();
    stackPopoverRefs.head.style.left = '';
    stackPopoverRefs.head.style.top = '';
  };
  if (immediate) finish();
  else stackPopoverHideTimer = setTimeout(finish, 260);
  if (closeDock) closeTagPopover(0);
}

function ensureDragUi() {
  if (dragHint) return;
  dragHint = el('div', 'drag-hint');
  dragHint.hidden = true;
  document.body.append(dragHint);
}

function showDragHint(payload) {
  ensureDragUi();
  const canRemove = payload && payload.fromStackId && payload.ids.length === 1;
  dragHint.textContent = canRemove
    ? '拖到另一张卡片归组 · 拖到空白处移出分组'
    : '拖到另一张卡片或分组上归组';
  dragHint.hidden = false;
  requestAnimationFrame(() => { if (dragHint) dragHint.classList.add('show'); });
}

function hideDragHint() {
  if (!dragHint) return;
  dragHint.classList.remove('show');
  dragHint.hidden = true;
}

function beginItemDrag(event, payload) {
  if (!payload || !payload.ids || !payload.ids.length) return;
  event.stopPropagation();
  state.drag = payload;
  state.dragDropped = false;
  // Keep the <dialog> in the DOM while the native drag is starting: closing it
  // here removes the drag source and Chromium cancels the whole drag. The
  // is-drag-out class makes the dialog invisible and click-through instead.
  const dragDialog = stackDialog && stackDialog.open ? stackDialog : null;
  if (dragDialog) {
    dragDialog.classList.add('is-drag-out');
    // The dialog is modal, so the page behind it is inert until it closes.
    // Wait for the first real drag event (dragstart alone is too early, closing
    // there removes the source and cancels the drag), then close it to make the
    // grid droppable while the native drag continues.
    const closeOnDrag = () => {
      if (state.drag !== payload) return;
      document.removeEventListener('drag', closeOnDrag, true);
      if (dragCloseHandler === closeOnDrag) dragCloseHandler = null;
      if (dragDialog.open) dragDialog.close();
    };
    dragCloseHandler = closeOnDrag;
    document.addEventListener('drag', closeOnDrag, true);
  }
  closeStackPopover(0);
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', payload.ids[0]);
    try { event.dataTransfer.setData('application/x-hplayer-item', JSON.stringify(payload)); } catch (err) { /* ignore */ }
  }
  document.body.classList.add('is-dragging');
  showDragHint(payload);
}

function endItemDrag() {
  if (dragCloseHandler) {
    document.removeEventListener('drag', dragCloseHandler, true);
    dragCloseHandler = null;
  }
  const dialog = stackDialog;
  const dropped = state.dragDropped;
  state.drag = null;
  state.dragDropped = false;
  if (dialog && dialog.classList.contains('is-drag-out')) {
    dialog.classList.remove('is-drag-out');
    if (dropped && dialog.open) dialog.close();
  }
  document.body.classList.remove('is-dragging', 'is-drag-out');
  const main = document.getElementById('main');
  if (main) main.classList.remove('is-drag-out');
  $$('.card.is-drop-target').forEach((card) => card.classList.remove('is-drop-target'));
  hideDragHint();
}

function canDropOnEntry(entry) {
  const drag = state.drag;
  if (!drag || !drag.ids || !drag.ids.length || !entry) return false;
  if (entry.type === 'stack') return drag.ids.some((id) => !entry.items.some((item) => item.id === id));
  if (entry.type === 'item') return !drag.ids.includes(entry.item.id);
  return false;
}

async function addToGroup(target, drag) {
  if (!drag || !drag.ids || !drag.ids.length || state.groupBusy) return;
  state.groupBusy = true;
  try {
    const result = await api('/api/groups/add', { body: { ...target, ids: drag.ids } });
    if (result.library) setLibrary(result.library, { resetScroll: false, patch: true });
    toast(target.targetStackId ? '已加入分组' : '已归为一组', { icon: 'stack' });
  } catch (err) {
    toast(err.message || '归组失败', { type: 'error' });
  } finally {
    state.groupBusy = false;
  }
}

async function removeFromStack(stackId, id) {
  if (!stackId || !id || state.groupBusy) return;
  state.groupBusy = true;
  try {
    const result = await api('/api/groups/remove', { body: { stackId, id } });
    if (result.library) setLibrary(result.library, { resetScroll: false, patch: true });
    toast('已移出分组', { icon: 'split' });
  } catch (err) {
    toast(err.message || '移出分组失败', { type: 'error' });
  } finally {
    state.groupBusy = false;
  }
}

function bindBlankDrop() {
  const main = document.getElementById('main');
  if (!main || main._dropBound) return;
  main._dropBound = true;
  main.addEventListener('dragover', (event) => {
    const drag = state.drag;
    if (!drag) return;
    // Always consume the native drag. Dropping a Stack on blank space must not
    // fall through to the browser's default drop navigation.
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (!drag.fromStackId || drag.ids.length !== 1) return;
    if (event.target.closest && event.target.closest('.card')) return;
    main.classList.add('is-drag-out');
  });
  main.addEventListener('dragleave', (event) => {
    if (event.relatedTarget && main.contains(event.relatedTarget)) return;
    main.classList.remove('is-drag-out');
  });
  main.addEventListener('drop', (event) => {
    const drag = state.drag;
    if (!drag) return;
    event.preventDefault();
    if (!drag.fromStackId || drag.ids.length !== 1) return;
    if (event.target.closest && event.target.closest('.card')) return;
    state.dragDropped = true;
    main.classList.remove('is-drag-out');
    removeFromStack(drag.fromStackId, drag.ids[0]);
  });
}

async function chooseFolderPath() {
  els.browseFolderBtn.disabled = true;
  try {
    const result = await api('/api/pick-folder', { method: 'POST' });
    if (result && result.path) {
      els.folderPathInput.value = result.path;
      els.folderPathInput.focus();
    }
  } catch (err) {
    toast(err.message || '无法打开系统文件夹选择器，请手动输入路径', { type: 'error', duration: 5000 });
  } finally {
    els.browseFolderBtn.disabled = false;
  }
}

async function pickAndAddSource() {
  try {
    const result = await api('/api/pick-folder', { method: 'POST' });
    if (!result || !result.path) return;
    await addSource(result.path);
  } catch (err) {
    toast(err.message || '无法打开系统文件夹选择器，请手动输入路径', { type: 'error', duration: 5000 });
    openFolderDialog(state.root || '');
  }
}

function applySourcePayload(result, options = {}) {
  if (result && result.state) applyServerState(result.state);
  if (result && result.library) {
    setLibrary(result.library, { resetScroll: options.resetScroll !== false });
  } else if ((state.sources || []).length) {
    setLibrary({ items: [], stacks: [], sources: state.sources, stats: {} }, { resetScroll: true });
  } else {
    state.library = null;
    state.itemMap = new Map();
    state.stackMap = new Map();
    showWelcome();
  }
  if (els.sourcesDialog && els.sourcesDialog.open) renderSources();
}

function openFolderDialog(prefill) {
  renderRecentFolders();
  els.folderPathInput.value = prefill !== undefined ? prefill : (state.root || '');
  if (!els.folderDialog.open) els.folderDialog.showModal();
  setTimeout(() => els.folderPathInput.focus(), 80);
}

function renderRecentFolders() {
  els.recentFolders.replaceChildren();
  if (!state.recentRoots.length) {
    els.recentFolders.append(el('div', 'recent-title', '还没有最近打开的文件夹'));
    return;
  }
  els.recentFolders.append(el('div', 'recent-title', '最近打开'));
  state.recentRoots.forEach((root) => {
    const button = el('button', 'recent-item');
    button.type = 'button';
    button.dataset.path = root;
    button.title = root;
    button.append(icon('folder'), el('span', '', root));
    els.recentFolders.append(button);
  });
}

async function addSource(root) {
  if (!root) return;
  if (state.scanning) { toast('正在扫描，请稍候'); return; }
  const previousStatus = els.scanStatus.textContent;
  state.scanning = true;
  state.selfScan = true;
  setScanStatus('扫描中…');
  document.getElementById('main').setAttribute('aria-busy', 'true');
  try {
    const result = await api('/api/sources/add', { body: { path: root } });
    applySourcePayload(result, { resetScroll: true });
    state.lastSelfScanDone = Date.now();
    if (els.folderDialog.open) els.folderDialog.close();
    const lib = result.library || state.library;
    const count = lib ? lib.items.length : 0;
    toast(result.existing ? '这个源已经在列表里，已重新启用' : '已添加媒体源「' + (result.source ? result.source.name : root) + '」，共 ' + count + ' 项媒体', { duration: 3600 });
    setScanStatus('已扫描 ' + count + ' 项');
  } catch (err) {
    toast(err.message || '添加媒体源失败', { type: 'error', duration: 5000 });
    setScanStatus(previousStatus);
  } finally {
    state.scanning = false;
    state.selfScan = false;
    document.getElementById('main').removeAttribute('aria-busy');
  }
}

async function rescanSources() {
  const sources = state.sources || [];
  if (!sources.length || !sources.some((source) => source.enabled)) { openSourcesDialog(); return; }
  if (state.scanning) { toast('正在扫描，请稍候'); return; }
  const previousStatus = els.scanStatus.textContent;
  state.scanning = true;
  state.selfScan = true;
  setScanStatus('扫描中…');
  document.getElementById('main').setAttribute('aria-busy', 'true');
  try {
    const result = await api('/api/sources/rescan', { method: 'POST', body: {} });
    applySourcePayload(result, { resetScroll: false });
    state.lastSelfScanDone = Date.now();
    const lib = result.library || state.library;
    toast('已重新扫描 ' + (lib ? lib.items.length : 0) + ' 项媒体', { duration: 3000 });
    setScanStatus('已扫描 ' + (lib ? lib.items.length : 0) + ' 项');
  } catch (err) {
    toast(err.message || '重新扫描失败', { type: 'error', duration: 5000 });
    setScanStatus(previousStatus);
  } finally {
    state.scanning = false;
    state.selfScan = false;
    document.getElementById('main').removeAttribute('aria-busy');
  }
}

function renderImportSources() {
  const sources = (state.sources || []).filter((source) => source.enabled);
  const targets = [els.importSourceSelect, els.localSourceSelect].filter(Boolean);
  for (const select of targets) {
    const previous = select.value || localStorage.getItem('hplayer.import-source') || '';
    select.replaceChildren();
    if (!sources.length) {
      const option = el('option', '', '没有启用的媒体源');
      option.value = '';
      select.append(option);
      select.disabled = true;
      continue;
    }
    select.disabled = false;
    for (const source of sources) {
      const option = el('option', '', (source.name || baseName(source.path)) + ' · ' + source.path);
      option.value = source.id;
      select.append(option);
    }
    const match = sources.find((source) => source.id === previous) || sources[0];
    select.value = match.id;
  }
}

function openImportDialog(mode) {
  syncLeftSidebarTabs('import');
  openSideDialog(els.importDialog);
  setImportMode(mode || state.localImportMode || 'link');
  if (els.importDedupe) els.importDedupe.checked = state.settings.dedupeOnImport !== false;
  if (els.localRemoveSource) els.localRemoveSource.checked = false;
  renderImportSources();
  renderLocalImportFiles();
  if (state.localImportMode === 'link') els.importUrlInput.focus();
  api('/api/sources').then((data) => {
    if (!data) return;
    state.sources = Array.isArray(data.sources) ? data.sources : state.sources;
    renderImportSources();
  }).catch(() => {});
  if (state.importJob && state.importJob.status === 'running') {
    els.importProgress.hidden = false;
    updateImportProgress(state.importJob, state.importQueue);
    pollImport();
  }
}

function setImportMode(mode) {
  state.localImportMode = mode === 'local' ? 'local' : 'link';
  for (const button of $$('[data-import-mode]')) {
    button.classList.toggle('active', button.getAttribute('data-import-mode') === state.localImportMode);
  }
  els.importLinkPane.hidden = state.localImportMode !== 'link';
  els.importLocalPane.hidden = state.localImportMode !== 'local';
  const activePane = state.localImportMode === 'local' ? els.importLocalPane : els.importLinkPane;
  const activeFoot = activePane && activePane.querySelector('.modal-foot');
  if (activePane && els.importProgress && activeFoot && els.importProgress.parentElement !== activePane) {
    activePane.insertBefore(els.importProgress, activeFoot);
  }
  if (els.importDialogTitle) {
    els.importDialogTitle.textContent = state.localImportMode === 'local' ? '从本地文件入库' : '从链接导入';
  }
  for (const button of $$('[data-import-mode]')) {
    button.setAttribute('aria-selected', button.classList.contains('active') ? 'true' : 'false');
  }
  if (state.localImportMode === 'local') {
    renderLocalImportFiles();
    els.localPickBtn.focus({ preventScroll: true });
  } else {
    els.importUrlInput.focus({ preventScroll: true });
  }
}

function localImportTotalBytes() {
  return state.localImportFiles.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
}

function localImportGroupFor(path) {
  return state.localImportGroups.find((group) => group.enabled && group.paths.includes(path)) || null;
}

function localImportJobRunning() {
  return !!(state.importJob && state.importJob.status === 'running');
}

function syncLocalSelectionUi() {
  if (!els.localFileList) return;
  const count = state.localImportSelected.size;
  if (els.localSelectAll) {
    const total = state.localImportFiles.length;
    els.localSelectAll.checked = total > 0 && count === total;
    els.localSelectAll.indeterminate = count > 0 && count < total;
    els.localSelectAll.disabled = !total || state.localImportBusy;
  }
  const busy = state.localImportBusy || localImportJobRunning();
  if (els.localGroupBtn) els.localGroupBtn.disabled = busy || count < 2;
  if (els.localUngroupBtn) els.localUngroupBtn.disabled = busy || count < 1;
  for (const row of $$('.local-file-row', els.localFileList)) {
    const input = row.querySelector('[data-local-path]');
    if (!input) continue;
    row.classList.toggle('is-selected', input.checked);
  }
  if (els.localClearBtn) els.localClearBtn.disabled = busy || !state.localImportFiles.length;
  if (els.localStartBtn) els.localStartBtn.disabled = busy || !state.localImportFiles.length;
  if (els.localPickBtn) els.localPickBtn.disabled = busy;
  if (els.localRemoveSource) els.localRemoveSource.disabled = busy || !state.localImportFiles.length;
  if (els.localSourceSelect) {
    els.localSourceSelect.disabled = busy || !(state.sources || []).some((source) => source.enabled);
  }
}

function renderLocalImportFiles() {
  if (!els.localFileList) return;
  const files = state.localImportFiles;
  const groups = state.localImportGroups;
  const totalBytes = localImportTotalBytes();
  els.localPickSummary.textContent = files.length
    ? files.length + ' 个文件 · ' + formatBytes(totalBytes)
    : '还没有选择文件';
  els.localNotice.hidden = !files.length;
  if (files.length) {
    els.localNotice.textContent = groups.length
      ? '识别到 ' + groups.length + ' 组可能属于同一套的文件，已默认聚合。请确认要保留的分组；不需要的可以取消，也可以自己勾选文件重新组合。'
      : '没有识别到明显的同组文件。可以勾选 2 个以上文件后点「合成一组」，或直接入库为独立媒体。';
  }
  els.localGroups.hidden = !files.length || !groups.length;
  els.localGroups.replaceChildren();
  for (const group of groups) {
    const card = el('div', 'local-group' + (group.enabled ? ' is-on' : ''));
    const line = el('label', 'local-group-line');
    const check = el('input');
    check.type = 'checkbox';
    check.checked = !!group.enabled;
    check.dataset.localGroupToggle = group.id;
    const text = el('div', 'local-group-text');
    text.append(el('strong', '', group.label || '未命名分组'));
    text.append(el('span', '', (group.reason || '相似文件') + ' · ' + group.paths.length + ' 个文件'));
    line.append(check, text);
    const remove = el('button', 'icon-btn local-group-remove');
    remove.type = 'button';
    remove.title = '取消这个分组';
    remove.dataset.localGroupRemove = group.id;
    remove.append(icon('close'));
    card.append(line, remove);
    const names = el('div', 'local-group-names', group.paths.slice(0, 3).map((item) => baseName(item)).join(' · ') + (group.paths.length > 3 ? ' …' : ''));
    card.append(names);
    els.localGroups.append(card);
  }
  els.localFilesToolbar.hidden = !files.length;
  els.localFileList.hidden = !files.length;
  els.localFileList.replaceChildren();
  for (const file of files) {
    const row = el('label', 'local-file-row');
    const check = el('input');
    check.type = 'checkbox';
    check.dataset.localPath = file.path;
    check.checked = state.localImportSelected.has(file.path);
    const main = el('div', 'local-file-main');
    main.append(el('span', 'local-file-name', file.name));
    const bits = [file.kind === 'video' ? '视频' : '图片', formatBytes(Number(file.size) || 0)];
    if (file.mtimeMs) bits.push(new Date(file.mtimeMs).toLocaleDateString('zh-CN'));
    main.append(el('span', 'local-file-meta', bits.join(' · ')));
    row.append(check, main);
    const group = localImportGroupFor(file.path);
    if (group) row.append(el('span', 'local-file-badge', group.label || '已分组'));
    row.classList.toggle('is-selected', check.checked);
    els.localFileList.append(row);
  }
  const source = (state.sources || []).find((entry) => entry.id === els.localSourceSelect.value);
  els.localFootHint.textContent = source
    ? '将复制到：' + (source.name || baseName(source.path)) + ' / HolyPlayer 导入'
    : '请先添加并启用一个媒体源';
  syncLocalSelectionUi();
}

function clearLocalImport(silent) {
  state.localImportFiles = [];
  state.localImportGroups = [];
  state.localImportSelected.clear();
  state.localImportBusy = false;
  if (els.localFileList) renderLocalImportFiles();
  if (!silent) {
    if (els.importProgress) els.importProgress.hidden = true;
    if (els.localPickBtn) els.localPickBtn.disabled = false;
  }
}

async function pickLocalFiles() {
  if (state.localImportBusy) return;
  state.localImportBusy = true;
  const label = els.localPickBtn.innerHTML;
  els.localPickBtn.textContent = '正在选择…';
  syncLocalSelectionUi();
  try {
    const data = await api('/api/local-import/pick', { body: {} });
    const files = Array.isArray(data.files) ? data.files : [];
    if (data.cancelled) return;
    if (!files.length) { toast('没有选择文件'); return; }
    state.localImportFiles = files;
    state.localImportGroups = (Array.isArray(data.suggestedGroups) ? data.suggestedGroups : []).map((group, index) => ({
      id: 'lg_' + index + '_' + group.label,
      label: group.label || '相似文件',
      reason: group.reason || '',
      paths: Array.isArray(group.paths) ? group.paths.filter((item) => files.some((file) => file.path === item)) : [],
      enabled: true
    })).filter((group) => group.paths.length >= 2);
    state.localImportSelected.clear();
    if (data.primarySourceId && Array.from(els.localSourceSelect.options).some((option) => option.value === data.primarySourceId)) {
      els.localSourceSelect.value = data.primarySourceId;
    }
    renderLocalImportFiles();
    const count = state.localImportFiles.length;
    if (state.localImportGroups.length) {
      toast('已选择 ' + count + ' 个文件，识别到 ' + state.localImportGroups.length + ' 个可能的分组', { duration: 3600 });
    } else {
      toast('已选择 ' + count + ' 个文件', { duration: 2600 });
    }
  } catch (err) {
    toast(err.message || '选择文件失败', { type: 'error', duration: 5000 });
  } finally {
    state.localImportBusy = false;
    els.localPickBtn.innerHTML = label;
    syncLocalSelectionUi();
  }
}

function toggleLocalSelectAll(checked) {
  state.localImportSelected.clear();
  if (checked) {
    for (const file of state.localImportFiles) state.localImportSelected.add(file.path);
  }
  renderLocalImportFiles();
}

function groupSelectedLocalFiles() {
  const paths = state.localImportFiles.map((file) => file.path).filter((path) => state.localImportSelected.has(path));
  if (paths.length < 2) { toast('请至少勾选 2 个文件'); return; }
  const selectedSet = new Set(paths);
  for (const group of state.localImportGroups) {
    group.paths = group.paths.filter((path) => !selectedSet.has(path));
  }
  state.localImportGroups = state.localImportGroups.filter((group) => group.paths.length >= 2);
  state.localImportGroups.push({
    id: 'lg_manual_' + Date.now().toString(36),
    label: '手动组合 · ' + paths.length + ' 项',
    reason: '手动选择',
    paths,
    enabled: true
  });
  state.localImportSelected.clear();
  renderLocalImportFiles();
}

function ungroupSelectedLocalFiles() {
  const selected = state.localImportSelected;
  if (!selected.size) { toast('请先勾选要移出分组的文件'); return; }
  for (const group of state.localImportGroups) {
    group.paths = group.paths.filter((path) => !selected.has(path));
  }
  state.localImportGroups = state.localImportGroups.filter((group) => group.paths.length >= 2);
  selected.clear();
  renderLocalImportFiles();
}

async function startLocalImport() {
  if (state.localImportBusy || localImportJobRunning()) { toast('已有导入任务正在进行'); return; }
  if (!state.localImportFiles.length) { toast('请先选择文件'); return; }
  const sourceId = els.localSourceSelect.value;
  if (!sourceId) { toast('请先添加并启用一个媒体源', { type: 'error' }); return; }
  localStorage.setItem('hplayer.import-source', sourceId);
  state.localImportBusy = true;
  els.localStartBtn.disabled = true;
  els.localStartBtn.textContent = '正在准备…';
  try {
    const groups = state.localImportGroups
      .filter((group) => group.enabled && group.paths.length >= 2)
      .map((group) => ({ label: group.label, paths: group.paths }));
    const data = await api('/api/local-import/start', {
      body: {
        sourceId,
        paths: state.localImportFiles.map((file) => file.path),
        groups,
        dedupe: els.importDedupe ? els.importDedupe.checked : true,
        removeSource: els.localRemoveSource ? els.localRemoveSource.checked : false
      }
    });
    state.importJob = data.job;
    state.importNotified = false;
    updateImportProgress(data.job);
    pollImport();
  } catch (err) {
    toast(err.message || '无法开始本地导入', { type: 'error', duration: 6000 });
  } finally {
    state.localImportBusy = false;
    els.localStartBtn.textContent = '开始入库';
    syncLocalSelectionUi();
  }
}

function importKindLabel(kind) {
  if (kind === 'gofile') return 'Gofile 目录';
  if (kind === 'twitter') return 'Twitter 媒体';
  if (kind === 'telegram') return 'Telegram 媒体';
  return '直链';
}

function renderImportPreview() {
  const data = state.importResolve;
  if (!els.importPreview) return;
  if (!data || !Array.isArray(data.groups) || !data.groups.length) {
    els.importPreview.hidden = true;
    els.importPreview.replaceChildren();
    return;
  }
  els.importPreview.replaceChildren();
  let totalFiles = 0;
  for (const group of data.groups) {
    const files = Array.isArray(group.files) ? group.files : [];
    totalFiles += files.length;
    const card = el('div', 'import-group');
    const head = el('div', 'import-group-head');
    head.append(el('strong', '', group.title || '未命名来源'));
    head.append(el('span', 'import-kind', importKindLabel(group.kind)));
    const bytes = files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
    head.append(el('span', 'import-meta', files.length + ' 个文件' + (bytes ? ' · ' + formatBytes(bytes) : '')));
    card.append(head);
    const list = el('div', 'import-file-list');
    for (const file of files.slice(0, 8)) {
      list.append(el('span', 'import-file', file.name || file.url));
    }
    if (files.length > 8) list.append(el('span', 'import-file more', '还有 ' + (files.length - 8) + ' 个…'));
    card.append(list);
    els.importPreview.append(card);
  }
  const summary = el('p', 'import-summary', '共 ' + data.groups.length + ' 个来源 · ' + totalFiles + ' 个文件');
  els.importPreview.prepend(summary);
  els.importPreview.hidden = false;
  els.importStartBtn.disabled = false;
}

async function resolveImport() {
  const urls = els.importUrlInput.value.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  if (!urls.length) { els.importUrlInput.focus(); toast('请先粘贴链接'); return; }
  els.importResolveBtn.disabled = true;
  const label = els.importResolveBtn.textContent;
  els.importResolveBtn.textContent = '解析中…';
  els.importStartBtn.disabled = true;
  state.importResolve = null;
  els.importPreview.hidden = true;
  try {
    const data = await api('/api/import/resolve', { body: { urls } });
    state.importResolve = data;
    renderImportPreview();
    const groups = data.groups || [];
    const count = groups.reduce((sum, group) => sum + (group.files ? group.files.length : 0), 0);
    toast('已解析 ' + groups.length + ' 个来源，' + count + ' 个文件', { duration: 2600 });
  } catch (err) {
    toast(err.message || '解析失败', { type: 'error', duration: 6000 });
  } finally {
    els.importResolveBtn.disabled = false;
    els.importResolveBtn.textContent = label;
  }
}

function renderImportQueue(queue) {
  if (!els.importQueue) return;
  const items = Array.isArray(queue) ? queue : [];
  state.importQueue = items;
  els.importQueue.hidden = !items.length;
  if (els.importQueueCount) els.importQueueCount.textContent = String(items.length);
  if (!els.importQueueList) return;
  els.importQueueList.replaceChildren(...items.map((queued) => {
    const li = document.createElement('li');
    const title = document.createElement('span');
    title.className = 'import-queue-name';
    const groupTitle = queued.groups && queued.groups[0] && queued.groups[0].title;
    title.textContent = (queued.queuePosition ? queued.queuePosition + '. ' : '') + (groupTitle || queued.current || '等待开始');
    const meta = document.createElement('span');
    meta.className = 'import-queue-meta';
    const fileCount = Number(queued.fileCount)
      || (Array.isArray(queued.groups) ? queued.groups.reduce((total, group) => total + (Number(group.files) || 0), 0) : 0);
    meta.textContent = fileCount + ' 个文件';
    li.append(title, meta);
    return li;
  }));
}

function updateImportProgress(job, queue) {
  if (!job) return;
  if (Array.isArray(queue)) renderImportQueue(queue);
  syncImportTask(job);
  if (!els.importProgress) return;
  els.importProgress.hidden = false;
  const status = job.status || 'running';
  let percent = 0;
  if (status === 'done') percent = 100;
  else if (job.bytesTotal > 0) percent = Math.min(98, Math.round((job.bytesDone / job.bytesTotal) * 100));
  else if (job.fileCount > 0) percent = Math.min(98, Math.round((job.imported / job.fileCount) * 100));
  els.importBarFill.style.width = percent + '%';
  let text = '';
  if (status === 'done') {
    if (job.mode === 'local') {
      const bits = ['入库完成：' + job.imported + ' 个文件'];
      if (job.skipped) bits.push('跳过 ' + job.skipped + ' 个重复');
      if (job.grouped) bits.push('形成 ' + job.grouped + ' 个分组');
      if (job.removedOriginal) bits.push('已移除原文件 ' + job.removedOriginal + ' 个');
      if (job.removeFailed) bits.push('原文件移除失败 ' + job.removeFailed + ' 个');
      if (job.failed) bits.push('失败 ' + job.failed + ' 个');
      text = bits.join(' · ');
    } else {
      text = '导入完成：' + job.imported + ' 个文件' + (job.skipped ? '，跳过 ' + job.skipped + ' 个重复' : '') + (job.stack ? '，已按来源归拢分组' : '');
    }
  } else if (status === 'error') {
    text = '导入失败：' + (job.error || '未知错误');
  } else if (status === 'cancelled') {
    text = '已取消导入';
  } else if (status === 'queued') {
    text = '已加入队列' + (job.queuePosition ? '，排在第 ' + job.queuePosition + ' 位' : '') + '，前面的任务结束后自动开始';
  } else if (job.phase === 'scanning') {
    text = '正在扫描媒体库…';
  } else if (job.mode === 'local' && job.phase === 'copying') {
    text = '正在复制 ' + Math.min(job.fileIndex + 1, job.fileCount) + '/' + job.fileCount + ' 个文件' +
      (job.current ? ' · ' + job.current : '') +
      (job.bytesDone ? ' · ' + formatBytes(job.bytesDone) + ' / ' + formatBytes(job.bytesTotal) : '');
  } else if (job.phase === 'receiving') {
    text = '正在接收 Telegram 媒体 ' + Math.min(job.fileIndex + 1, job.fileCount) + '/' + job.fileCount + ' 个文件' +
      (job.current ? ' · ' + job.current : '') +
      (job.bytesDone ? ' · ' + formatBytes(job.bytesDone) : '');
  } else {
    text = '正在下载 ' + Math.min(job.groupIndex + 1, job.groupCount) + '/' + job.groupCount + ' 个来源 · ' +
      Math.min(job.fileIndex + 1, job.fileCount) + '/' + job.fileCount + ' 个文件' +
      (job.current ? ' · ' + job.current : '') +
      (job.bytesDone ? ' · ' + formatBytes(job.bytesDone) : '');
  }
  if (job.queueLength && status !== 'queued') text += ' · 排队 ' + job.queueLength + ' 个';
  els.importProgressText.textContent = text;
  els.importProgress.classList.toggle('is-error', status === 'error');
  els.importCancelBtn.hidden = status !== 'running';
  els.importStartBtn.disabled = status === 'running' || status === 'queued';
}

function applyImportOutcome(job, data) {
  if (!job) return;
  syncImportTask(job);
  state.importJob = job;
  if (data && data.state) applyServerState(data.state);
  if (data && data.library) setLibrary(data.library, { resetScroll: false });
  if (els.importDialog.open) updateImportProgress(job, data && data.queue);
  renderImportSources();
  if (job.status === 'done' && job.mode === 'local') {
    if (els.localFileList) clearLocalImport(true);
    syncLocalSelectionUi();
  }
  if (job.status === 'done' && !state.importNotified) {
    state.importNotified = true;
    if (job.mode === 'local') {
      const bits = ['入库完成：' + job.imported + ' 个文件'];
      if (job.skipped) bits.push('跳过 ' + job.skipped + ' 个重复');
      if (job.grouped) bits.push('形成 ' + job.grouped + ' 个分组');
      if (job.removedOriginal) bits.push('已移除原文件 ' + job.removedOriginal + ' 个');
      if (job.removeFailed) bits.push('原文件移除失败 ' + job.removeFailed + ' 个');
      if (job.failed) bits.push('失败 ' + job.failed + ' 个');
      toast(bits.join(' · '), { duration: 3800 });
    } else {
      toast('导入完成：' + job.imported + ' 个文件' + (job.skipped ? '，跳过 ' + job.skipped + ' 个重复' : ''), { duration: 3200 });
    }
  } else if (job.status === 'error' && !state.importNotified) {
    state.importNotified = true;
    toast('导入失败：' + (job.error || '未知错误'), { type: 'error', duration: 6000 });
  } else if (job.status === 'cancelled' && !state.importNotified) {
    state.importNotified = true;
    toast('已取消导入');
  }
}

async function pollImport() {
  clearTimeout(state.importTimer);
  if (!state.importJob || state.importPollBusy) return;
  state.importPollBusy = true;
  try {
    const data = await api('/api/import/status');
    applyImportOutcome(data.job, data);
    if (data.job && data.job.status === 'running') {
      state.importTimer = setTimeout(pollImport, 700);
    }
  } catch (err) {
    if (state.importJob && state.importJob.status === 'running') {
      state.importTimer = setTimeout(pollImport, 1500);
    }
  } finally {
    state.importPollBusy = false;
  }
}

async function startImport() {
  if (!state.importResolve) { toast('请先解析链接'); return; }
  const sourceId = els.importSourceSelect.value;
  if (!sourceId) { toast('请先添加并启用一个媒体源', { type: 'error' }); return; }
  localStorage.setItem('hplayer.import-source', sourceId);
  els.importStartBtn.disabled = true;
  try {
    const data = await api('/api/import/start', {
      body: { resolveId: state.importResolve.resolveId, sourceId, stack: els.importStack.checked, dedupe: els.importDedupe ? els.importDedupe.checked : true }
    });
    state.importJob = data.job;
    state.importNotified = false;
    updateImportProgress(data.job, data.queue);
    if (data.job.status === 'running') pollImport();
  } catch (err) {
    els.importStartBtn.disabled = false;
    toast(err.message || '无法开始导入', { type: 'error', duration: 6000 });
  }
}

async function cancelImport() {
  try {
    await api('/api/import/cancel', { body: {} });
    toast('正在取消导入…');
    pollImport();
  } catch (err) {
    toast(err.message || '取消失败', { type: 'error' });
  }
}

function openSourcesDialog() {
  renderSources();
  syncMergeSelects();
  syncLeftSidebarTabs('sources');
  openSideDialog(els.sourcesDialog);
  api('/api/sources').then((data) => {
    if (!data) return;
    state.sources = Array.isArray(data.sources) ? data.sources : state.sources;
    const sources = state.sources || [];
    if (data.library) setLibrary(data.library, { resetScroll: false });
    else if (sources.length) setLibrary({ items: [], stacks: [], sources, stats: {} }, { resetScroll: false });
    else showWelcome();
    renderSources();
    syncMergeSelects();
  }).catch(() => {});
}

function renderSources() {
  if (!els.sourceList) return;
  els.sourceList.replaceChildren();
  const sources = state.sources || [];
  if (!sources.length) {
    els.sourceList.append(el('div', 'source-empty', '还没有媒体源。点下面的「添加媒体源」选择一个文件夹。'));
    return;
  }
  for (const source of sources) {
    const row = el('div', 'source-item' + (source.enabled ? '' : ' is-disabled'));
    const toggle = el('input', 'source-toggle');
    toggle.type = 'checkbox';
    toggle.checked = !!source.enabled;
    toggle.disabled = state.sourceBusy;
    toggle.title = source.enabled ? '从媒体库中停用' : '加入媒体库';
    toggle.dataset.sourceToggle = source.id;
    const main = el('div', 'source-main');
    const nameRow = el('div', 'source-name-row');
    nameRow.append(el('span', 'source-name', source.name || baseName(source.path) || source.path));
    if (!source.enabled) nameRow.append(el('span', 'source-badge off', '已停用'));
    else if (source.watchActive) nameRow.append(el('span', 'source-badge', '监听中'));
    main.append(nameRow, el('div', 'source-path', source.path));
    const metaBits = [(source.itemCount || 0) + ' 项'];
    if (!source.enabled) metaBits.push('未加入库');
    else if (source.watchActive) metaBits.push('实时监听');
    const meta = el('div', 'source-meta', metaBits.join(' · '));
    if (source.scannedAt) meta.title = '上次扫描：' + formatDate(source.scannedAt);
    const actions = el('div', 'source-actions');
    const reveal = el('button', 'icon-btn');
    reveal.type = 'button';
    reveal.title = '在资源管理器中打开';
    reveal.dataset.sourceReveal = source.id;
    reveal.append(icon('folder'));
    const remove = el('button', 'icon-btn');
    remove.type = 'button';
    remove.title = '从列表移除（不删除文件）';
    remove.dataset.sourceRemove = source.id;
    remove.append(icon('close'));
    actions.append(reveal, remove);
    row.append(toggle, main, meta, actions);
    els.sourceList.append(row);
  }
}

function syncMergeSelects() {
  if (!els.mergeSourceSelect || !els.mergeTargetSelect) return;
  const sources = state.sources || [];
  const previousSource = els.mergeSourceSelect.value;
  const previousTarget = els.mergeTargetSelect.value;
  els.mergeSourceSelect.replaceChildren();
  els.mergeTargetSelect.replaceChildren();
  for (const source of sources) {
    const label = (source.name || baseName(source.path)) + ' · ' + source.path;
    const option = el('option', '', label);
    option.value = source.id;
    els.mergeSourceSelect.append(option);
    const targetOption = el('option', '', label);
    targetOption.value = source.id;
    els.mergeTargetSelect.append(targetOption);
  }
  if (sources.some((source) => source.id === previousSource)) els.mergeSourceSelect.value = previousSource;
  if (sources.some((source) => source.id === previousTarget)) els.mergeTargetSelect.value = previousTarget;
  const canMerge = sources.length >= 2 && !state.sourceBusy;
  els.mergeSourceSelect.disabled = !canMerge;
  els.mergeTargetSelect.disabled = !canMerge;
  els.mergeSourcesBtn.disabled = !canMerge;
  if (canMerge) syncMergeTargets();
}

function syncMergeTargets() {
  if (!els.mergeSourceSelect || !els.mergeTargetSelect) return;
  const sourceId = els.mergeSourceSelect.value;
  if (els.mergeTargetSelect.value === sourceId) {
    const other = (state.sources || []).find((source) => source.id !== sourceId);
    if (other) els.mergeTargetSelect.value = other.id;
  }
}

async function toggleSource(id, enabled) {
  if (state.sourceBusy) return;
  state.sourceBusy = true;
  renderSources();
  try {
    const result = await api('/api/sources/toggle', { body: { id, enabled: !!enabled } });
    applySourcePayload(result, { resetScroll: false });
    toast(enabled ? '已启用媒体源' : '已停用媒体源', { duration: 2200 });
  } catch (err) {
    toast(err.message || '切换媒体源失败', { type: 'error' });
    renderSources();
  } finally {
    state.sourceBusy = false;
    syncMergeSelects();
  }
}

async function removeSource(id) {
  if (state.sourceBusy) return;
  const source = (state.sources || []).find((item) => item.id === id);
  if (!source) return;
  if (!confirm('从媒体库列表移除「' + (source.name || source.path) + '」？\n\n只会移除索引，不会删除文件夹里的任何文件。')) return;
  state.sourceBusy = true;
  renderSources();
  try {
    const result = await api('/api/sources/remove', { body: { id } });
    applySourcePayload(result, { resetScroll: false });
    toast('已移除媒体源（文件未删除）', { duration: 2600 });
  } catch (err) {
    toast(err.message || '移除媒体源失败', { type: 'error' });
  } finally {
    state.sourceBusy = false;
    syncMergeSelects();
  }
}

async function revealSource(id) {
  try { await api('/api/sources/reveal', { body: { id } }); }
  catch (err) { toast(err.message || '无法打开文件夹', { type: 'error' }); }
}

async function mergeSources() {
  if (state.sourceBusy) return;
  const sourceId = els.mergeSourceSelect.value;
  const targetId = els.mergeTargetSelect.value;
  const source = (state.sources || []).find((item) => item.id === sourceId);
  const target = (state.sources || []).find((item) => item.id === targetId);
  if (!source || !target || source.id === target.id) { toast('请选择两个不同的媒体源'); return; }
  const message = '把「' + source.name + '」合并到「' + target.name + '」？\n\n' +
    '源中的所有文件会移动到目标源（保留子文件夹，同名文件自动改名）。\n' +
    '完成后旧源会从列表移除，空的旧文件夹会被删除。\n\n此操作不可撤销。';
  if (!confirm(message)) return;
  state.sourceBusy = true;
  els.mergeSourcesBtn.disabled = true;
  els.mergeProgress.hidden = false;
  els.mergeProgress.classList.remove('is-error');
  els.mergeProgress.textContent = '正在准备合并…';
  try {
    const result = await api('/api/sources/merge', { body: { sourceId, targetId } });
    state.mergeJob = result.job;
    pollMergeJob(result.job.id);
  } catch (err) {
    state.sourceBusy = false;
    els.mergeSourcesBtn.disabled = false;
    els.mergeProgress.classList.add('is-error');
    els.mergeProgress.textContent = err.message || '合并失败';
    toast(err.message || '合并失败', { type: 'error', duration: 5000 });
  }
}

function updateMergeProgress(job) {
  if (!els.mergeProgress) return;
  if (!job) { els.mergeProgress.hidden = true; return; }
  els.mergeProgress.hidden = false;
  const base = '已移动 ' + job.moved + ' / ' + job.total + ' 个文件';
  const extra = [];
  if (job.renamed) extra.push('重名改名 ' + job.renamed);
  if (job.failed) extra.push('失败 ' + job.failed);
  if (job.skipped) extra.push('跳过 ' + job.skipped);
  els.mergeProgress.textContent = (job.status === 'running' ? '正在合并：' + base : base) + (extra.length ? ' · ' + extra.join(' · ') : '') + (job.current ? ' · ' + job.current : '');
}

async function pollMergeJob(id) {
  clearTimeout(state.mergeTimer);
  try {
    const result = await api('/api/sources/merge-status?id=' + encodeURIComponent(id));
    const job = result.job;
    state.mergeJob = job;
    syncMergeTask(job);
    updateMergeProgress(job);
    if (job.status === 'running') {
      state.mergeTimer = setTimeout(() => pollMergeJob(id), 700);
      return;
    }
    state.sourceBusy = false;
    if (result.state) applyServerState(result.state);
    if (result.library) setLibrary(result.library, { resetScroll: false });
    if (els.sourcesDialog && els.sourcesDialog.open) { renderSources(); syncMergeSelects(); }
    if (job.status === 'done') {
      els.mergeProgress.textContent = '合并完成：移动 ' + job.moved + ' 个文件' + (job.renamed ? '，重名改名 ' + job.renamed : '');
      toast('媒体源合并完成', { duration: 3600 });
    } else if (job.status === 'partial') {
      els.mergeProgress.classList.add('is-error');
      els.mergeProgress.textContent = '部分完成：移动 ' + job.moved + ' 个，失败 ' + job.failed + ' 个，跳过 ' + job.skipped + ' 个。旧源保留，可检查后重试。';
      toast('合并部分完成，旧源已保留', { type: 'error', duration: 6000 });
    } else {
      els.mergeProgress.classList.add('is-error');
      els.mergeProgress.textContent = '合并失败：' + (job.error || '未知错误');
      toast(job.error || '合并失败', { type: 'error', duration: 6000 });
    }
  } catch (err) {
    state.sourceBusy = false;
    els.mergeProgress.classList.add('is-error');
    els.mergeProgress.textContent = err.message || '无法读取合并进度';
    toast(err.message || '无法读取合并进度', { type: 'error' });
  }
}

function prunePlayerForSources() {
  if (!player.isOpen) return;
  if (!state.library || !state.library.items.length) { player.close('source'); return; }
  const remaining = player.items.filter((item) => state.itemMap.has(item.id));
  if (!remaining.length) { player.close('source'); return; }
  if (remaining.length === player.items.length) return;
  let position = remaining.findIndex((item) => player.item && item.id === player.item.id);
  if (position < 0) position = Math.min(player.index, remaining.length - 1);
  player.setPlaylist(remaining, position, player.source);
}

function setScanStatus(text) {
  els.scanStatus.textContent = text || '';
}

async function revealItem(item) {
  if (!item) return;
  try { await api('/api/reveal', { body: { id: item.id } }); }
  catch (err) { toast(err.message || '无法打开资源管理器', { type: 'error' }); }
}

async function openExternal(item) {
  if (!item) return;
  try { await api('/api/open', { body: { id: item.id } }); }
  catch (err) { toast(err.message || '无法用系统程序打开', { type: 'error' }); }
}

async function openInEdge() {
  try {
    await api('/api/open-browser', { body: { browser: 'edge' } });
    toast('已用 Microsoft Edge 打开 HolyPlayer');
  } catch (err) {
    toast(err.message || '无法启动 Microsoft Edge', { type: 'error', duration: 5000 });
  }
}

function openSettings() {
  syncSettingsUi();
  if (!els.settingsDialog.open) els.settingsDialog.showModal();
}

async function resetGroups() {
  if (!confirm('重置所有手动合并、拆分和封面设置？媒体文件不会被修改。')) return;
  try {
    const result = await api('/api/groups/reset', { method: 'POST' });
    if (result.library) setLibrary(result.library, { resetScroll: false });
    toast('已重置全部分组');
  } catch (err) { toast(err.message || '重置失败', { type: 'error' }); }
}

async function resetMarks() {
  if (!confirm('清空所有喜欢与屏蔽标记？观看统计会保留。')) return;
  try {
    const result = await api('/api/reset', { body: { scope: 'state' } });
    if (result.state) applyServerState(result.state);
    if (result.library) setLibrary(result.library, { resetScroll: false });
    toast('已清空喜欢与屏蔽');
  } catch (err) { toast(err.message || '操作失败', { type: 'error' }); }
}

async function resetStats() {
  if (!confirm('清空所有播放、主动打开和跳过统计？喜欢、屏蔽和分组不会受影响。')) return;
  try {
    const result = await api('/api/reset', { body: { scope: 'stats' } });
    if (result.state) applyServerState(result.state);
    player.stats = state.mediaStats;
    if (player.isOpen) player.renderInfo();
    toast('已清空观看统计');
  } catch (err) { toast(err.message || '操作失败', { type: 'error' }); }
}

async function clearThumbnails() {
  try {
    await clearThumbCache();
    if (state.library) renderAll({ resetScroll: false });
    toast('已清空缩略图缓存');
  } catch (err) { toast(err.message || '清空失败', { type: 'error' }); }
}

async function resetAll() {
  if (!confirm('清空全部本地数据？包括媒体库索引、喜欢、屏蔽和设置。媒体文件本身不会被删除。')) return;
  try {
    const result = await api('/api/reset', { body: { scope: 'all' } });
    if (result.state) applyServerState(result.state);
    state.library = null;
    state.itemMap = new Map();
    state.stackMap = new Map();
    state.entries = [];
    state.selected.clear();
    state.selectMode = false;
    if (els.settingsDialog.open) els.settingsDialog.close();
    if (player.isOpen) player.close('reset');
    showWelcome();
    syncSettingsUi();
    updateWatchStatus();
    updateStatus();
    clearThumbCache().catch(() => {});
    toast('已清空全部本地数据');
  } catch (err) { toast(err.message || '操作失败', { type: 'error' }); }
}

function handleVideoMeta(item, meta) {
  if (!item || !meta) return;
  if (Number.isFinite(meta.duration) && meta.duration > 0) item.duration = meta.duration;
  if (Number.isFinite(meta.width) && meta.width > 0) item.width = meta.width;
  if (Number.isFinite(meta.height) && meta.height > 0) item.height = meta.height;
  if (player.item && player.item.id === item.id) player.renderInfo();
  state.metaQueue.set(item.id, {
    id: item.id,
    duration: Number.isFinite(meta.duration) ? meta.duration : undefined,
    width: Number.isFinite(meta.width) ? meta.width : undefined,
    height: Number.isFinite(meta.height) ? meta.height : undefined
  });
  clearTimeout(state.metaTimer);
  state.metaTimer = setTimeout(saveMetaQueue, 900);
}

async function saveMetaQueue() {
  const updates = Array.from(state.metaQueue.values());
  state.metaQueue.clear();
  if (!updates.length) return;
  try { await api('/api/metadata', { body: { updates } }); }
  catch (err) { /* non-critical */ }
}

function setupSse() {
  if (!('EventSource' in window)) return;
  try { sse = new EventSource('/api/events'); }
  catch (err) { return; }
  sse.onmessage = (event) => {
    let data;
    try { data = JSON.parse(event.data); }
    catch (err) { return; }
    if (!data || !data.type) return;
    if (data.type === 'scan-start') {
      registerTask('scan', { title: '扫描媒体库', detail: '正在扫描媒体源…', indeterminate: true });
      if (!state.selfScan) {
        state.scanning = true;
        setScanStatus('扫描中…');
      }
    } else if (data.type === 'scan-progress') {
      updateTask('scan', { detail: '已发现 ' + (data.count || 0) + ' 项' });
      setScanStatus('扫描中… ' + (data.count || 0) + ' 项');
    } else if (data.type === 'source-error') {
      const source = (state.sources || []).find((item) => item.id === data.sourceId);
      if (!state.selfScan) toast('媒体源扫描失败：' + (source ? source.name : data.root || '') + ' · ' + (data.error || '未知错误'), { type: 'error', duration: 5000 });
    } else if (data.type === 'source-done') {
      const source = (state.sources || []).find((item) => item.id === data.sourceId);
      if (source) source.itemCount = data.count || 0;
    } else if (data.type === 'scan-done') {
      finishTask('scan', 'done', '已扫描 ' + (data.count || 0) + ' 项');
      state.scanning = false;
      if (!state.selfScan && Date.now() - state.lastSelfScanDone > 1500) {
        refreshLibrary();
      }
      if (data.hadError) setScanStatus('扫描完成，部分源失败');
      else setScanStatus('已扫描 ' + (data.count || 0) + ' 项');
    } else if (data.type === 'scan-error') {
      finishTask('scan', 'error', data.error || '扫描失败');
      state.scanning = false;
      setScanStatus('扫描失败');
      if (!state.selfScan) toast(data.error || '扫描失败', { type: 'error' });
    } else if (data.type === 'fs-change') {
      if (!state.settings.watchFolder) return;
      if (!state.scanning) setScanStatus('检测到媒体源变化…');
    } else if (data.type === 'watch-error') {
      const source = (state.sources || []).find((item) => item.id === data.sourceId);
      if (!source) return;
      source.watchActive = false;
      updateWatchStatus();
      toast('无法实时监听「' + source.name + '」：' + (data.error || '未知错误'), { type: 'error' });
    } else if (data.type === 'import-start' || data.type === 'import-progress') {
      if (data.job) {
        state.importJob = data.job;
        updateImportProgress(data.job, data.queue);
        if (data.type === 'import-start' && data.job.status === 'running') pollImport();
      }
    } else if (data.type === 'import-done') {
      applyImportOutcome(data.job, data);
    } else if (data.type === 'import-error' || data.type === 'import-cancelled') {
      applyImportOutcome(data.job, data);
    } else if (data.type === 'trash-update') {
      if (data.state) applyServerState(data.state);
      if (data.library) setLibrary(data.library, { resetScroll: false, patch: true });
      renderTrashCount();
    } else if (data.type === 'tags-update') {
      applyTagsPayload({ tags: data.tags, itemTags: data.itemTags });
    } else if (data.type === 'source-merge-start' || data.type === 'source-merge-progress') {
      if (data.job) {
        state.mergeJob = data.job;
        syncMergeTask(data.job);
        if (els.sourcesDialog && els.sourcesDialog.open) updateMergeProgress(data.job);
      }
    } else if (data.type === 'source-merge-done') {
      state.sourceBusy = false;
      state.mergeJob = data.job || state.mergeJob;
      syncMergeTask(state.mergeJob);
      if (data.state) applyServerState(data.state);
      if (data.library) setLibrary(data.library, { resetScroll: false });
      renderSources();
      syncMergeSelects();
      updateMergeProgress(data.job);
    } else if (data.type === 'source-merge-error') {
      state.sourceBusy = false;
      state.mergeJob = data.job || state.mergeJob;
      syncMergeTask({ ...(state.mergeJob || {}), status: 'error', error: data.error });
      if (data.job) updateMergeProgress({ ...data.job, status: 'error', error: data.error });
      renderSources();
      syncMergeSelects();
    }
  };
  sse.onerror = () => { /* EventSource reconnects automatically */ };
}

init();
