#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const PKG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SERVER_VERSION = PKG.version || '0.18.10';
const PROTOCOL_VERSION = '2024-11-05';
const PORT_START = 43110;
const PORT_END = 43119;
const DEFAULT_TIMEOUT = 15000;

let resolvedBase = null;

function log(...args) {
  console.error('[holyplayer-mcp]', ...args);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch (err) { reject(new Error('请求体不是有效 JSON')); }
    });
    req.on('error', reject);
  });
}

async function fetchJson(url, options = {}) {
  const { method = 'GET', body, timeout = DEFAULT_TIMEOUT } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); }
      catch { data = { raw: text }; }
    }
    if (!response.ok) {
      const error = new Error((data && data.error) || ('HTTP ' + response.status));
      error.status = response.status;
      throw error;
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('HolyPlayer 请求超时（' + Math.round(timeout / 1000) + ' 秒）');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function probe(base) {
  const status = await fetchJson(base + '/api/status', { timeout: 900 });
  if (!status || !status.version) throw new Error('不是 HolyPlayer 服务');
  return status;
}

async function resolveBase() {
  if (resolvedBase) return resolvedBase;

  const explicit = String(process.env.HOLYPLAYER_URL || '').trim().replace(/\/+$/, '');
  if (explicit) {
    try {
      await probe(explicit);
      resolvedBase = explicit;
      return resolvedBase;
    } catch (err) {
      throw new Error('无法连接 HOLYPLAYER_URL=' + explicit + '：' + (err.message || err));
    }
  }

  const singlePort = Number(process.env.HOLYPLAYER_PORT || 0);
  const ports = singlePort ? [singlePort] : Array.from({ length: PORT_END - PORT_START + 1 }, (_, i) => PORT_START + i);
  for (const port of ports) {
    const base = 'http://127.0.0.1:' + port;
    try {
      await probe(base);
      resolvedBase = base;
      return resolvedBase;
    } catch {
      // try next port
    }
  }
  throw new Error('没有找到正在运行的 HolyPlayer。请先打开 HolyPlayer.exe，或设置 HOLYPLAYER_URL / HOLYPLAYER_PORT。');
}

async function api(path, options = {}) {
  let base = await resolveBase();
  try {
    return await fetchJson(base + path, options);
  } catch (err) {
    if (err.status) throw err;
    resolvedBase = null;
    base = await resolveBase();
    return fetchJson(base + path, options);
  }
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function string(value) {
  return value === undefined || value === null ? '' : String(value);
}

function bool(value) {
  return value === true;
}

function compactItem(item, ctx) {
  const stack = item.stackId ? ctx.stackById.get(item.stackId) : null;
  const tags = ctx.tagsFor(item.id);
  return {
    id: item.id,
    name: item.name || (item.path ? item.path.split(/[\\/]/).pop() : ''),
    path: item.path,
    kind: item.kind,
    width: Number(item.width) || null,
    height: Number(item.height) || null,
    duration: Number.isFinite(Number(item.duration)) ? Number(item.duration) : null,
    size: Number(item.size) || 0,
    createdAt: Number(item.birthtimeMs || item.mtimeMs || item.ctimeMs || 0),
    playable: item.playable !== false,
    stack: stack ? { id: stack.id, label: stack.label, auto: !!stack.auto, count: stack.itemIds.length } : null,
    liked: !!ctx.state.likes[item.id],
    blocked: !!ctx.state.blocks[item.id],
    tags
  };
}

async function loadContext() {
  const [library, bootstrap] = await Promise.all([
    api('/api/library'),
    api('/api/bootstrap')
  ]);
  const state = (bootstrap && bootstrap.state) || {};
  const stacks = asArray(library && library.stacks);
  const stackById = new Map(stacks.map((stack) => [stack.id, stack]));
  const tags = asArray(state.tags);
  const tagNames = new Map(tags.map((tag) => [tag.id, tag.name]));
  const itemTags = state.itemTags || {};
  const tagsFor = (id) => Object.entries(itemTags[id] || {}).map(([tagId, mode]) => ({
    id: tagId,
    name: tagNames.get(tagId) || tagId,
    mode: mode === 'weak' ? 'weak' : 'manual'
  }));
  return {
    library: library || {},
    state,
    stacks,
    stackById,
    tags,
    tagsFor
  };
}

function resolveTagFrom(ctx, args) {
  const tagId = string(args && args.tagId);
  const tagName = string(args && args.tagName).trim().toLowerCase();
  const tags = asArray(ctx.tags);
  let tag = null;
  if (tagId) tag = tags.find((candidate) => candidate.id === tagId) || null;
  if (!tag && tagName) tag = tags.find((candidate) => string(candidate.name).toLowerCase() === tagName) || null;
  if (!tag) throw new Error('标签不存在：' + (tagId || tagName || '(未提供)'));
  return tag;
}

function normalizeIds(args) {
  const raw = Array.isArray(args && args.ids) ? args.ids : [args && args.id];
  return [...new Set(raw.map((value) => string(value)).filter(Boolean))];
}

function stackSummary(stack) {
  if (!stack) return null;
  return {
    id: stack.id,
    label: stack.label,
    auto: !!stack.auto,
    count: stack.itemIds.length,
    coverId: stack.coverId || null,
    itemIds: stack.itemIds
  };
}

function findStackForIds(library, ids) {
  return asArray(library && library.stacks).find((stack) => ids.every((id) => stack.itemIds.includes(id))) || null;
}

function toolResult(value) {
  return {
    content: [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2)
    }]
  };
}

function toolError(message) {
  return {
    content: [{ type: 'text', text: '错误：' + message }],
    isError: true
  };
}

const TOOLS = [
  {
    name: 'holyplayer_status',
    description: '查看 HolyPlayer 是否在运行、版本、当前媒体源、媒体数量、监听状态和 AI 状态。开始任何管理操作前先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const status = await api('/api/status');
      let ai = null;
      try { ai = await api('/api/ai/status'); }
      catch (err) { ai = { error: err.message }; }
      return { status, ai };
    }
  },
  {
    name: 'holyplayer_sources',
    description: '列出所有媒体源（文件夹），包含 id、名称、路径、是否启用、媒体数量和监听状态。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const data = await api('/api/sources');
      return { sources: asArray(data && data.sources) };
    }
  },
  {
    name: 'holyplayer_scan',
    description: '重新扫描一个媒体源，或扫描全部源。扫描只读取文件，不会移动或删除。大库可能需要几十秒。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceId: { type: 'string', description: '可选。只扫描这个源；不传则扫描全部启用的源。' },
        force: { type: 'boolean', description: '是否强制重新读取元数据，默认 true。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const sourceId = string(args && args.sourceId);
      const body = sourceId ? { id: sourceId } : {};
      await api('/api/sources/rescan', { method: 'POST', body, timeout: 180000 });
      const status = await api('/api/status');
      return { ok: true, sourceId: sourceId || 'all', status };
    }
  },
  {
    name: 'holyplayer_list_items',
    description: '分页浏览媒体库。支持按文件名/路径/标签搜索、按图片/视频筛选、按喜欢/屏蔽筛选、按 Stack 状态筛选。返回紧凑的媒体信息和标签。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '匹配文件名、路径、标签名或 Stack 名称。' },
        kind: { type: 'string', enum: ['image', 'video'], description: '只看图片或视频。' },
        tag: { type: 'string', description: '标签名或标签 id。' },
        liked: { type: 'boolean', description: 'true 只看喜欢，false 只看未喜欢。' },
        blocked: { type: 'boolean', description: 'true 只看屏蔽，false 只看未屏蔽。' },
        stack: { type: 'string', enum: ['all', 'in', 'out'], description: 'all 全部；in 只看 Stack 内；out 只看未分组。' },
        sort: { type: 'string', enum: ['newest', 'oldest', 'name', 'size', 'duration'], description: '排序方式，默认 newest。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回数量，默认 50。' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移，默认 0。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ctx = await loadContext();
      const query = string(args && args.query).trim().toLowerCase();
      const kind = string(args && args.kind);
      const tagFilter = string(args && args.tag).trim().toLowerCase();
      const stackMode = string(args && args.stack) || 'all';
      const sort = string(args && args.sort) || 'newest';
      const limit = Math.max(1, Math.min(200, Number(args && args.limit) || 50));
      const offset = Math.max(0, Number(args && args.offset) || 0);

      let rows = asArray(ctx.library.items).filter((item) => {
        if (kind && item.kind !== kind) return false;
        if (stackMode === 'in' && !item.stackId) return false;
        if (stackMode === 'out' && item.stackId) return false;
        if (typeof (args && args.liked) === 'boolean' && !!ctx.state.likes[item.id] !== args.liked) return false;
        if (typeof (args && args.blocked) === 'boolean' && !!ctx.state.blocks[item.id] !== args.blocked) return false;
        if (tagFilter) {
          const tags = ctx.tagsFor(item.id);
          const hit = tags.some((tag) => tag.id.toLowerCase() === tagFilter || tag.name.toLowerCase() === tagFilter);
          if (!hit) return false;
        }
        if (query) {
          const stack = item.stackId ? ctx.stackById.get(item.stackId) : null;
          const haystack = [item.name, item.path, stack && stack.label, ...ctx.tagsFor(item.id).map((tag) => tag.name)]
            .filter(Boolean).join('\n').toLowerCase();
          if (!haystack.includes(query)) return false;
        }
        return true;
      });

      const sorters = {
        newest: (a, b) => Number(b.birthtimeMs || b.mtimeMs || 0) - Number(a.birthtimeMs || a.mtimeMs || 0),
        oldest: (a, b) => Number(a.birthtimeMs || a.mtimeMs || 0) - Number(b.birthtimeMs || b.mtimeMs || 0),
        name: (a, b) => string(a.name).localeCompare(string(b.name), 'zh-CN'),
        size: (a, b) => Number(b.size || 0) - Number(a.size || 0),
        duration: (a, b) => Number(b.duration || 0) - Number(a.duration || 0)
      };
      rows = rows.slice().sort(sorters[sort] || sorters.newest);
      const total = rows.length;
      const page = rows.slice(offset, offset + limit).map((item) => compactItem(item, ctx));
      return { total, offset, limit, hasMore: offset + page.length < total, items: page };
    }
  },
  {
    name: 'holyplayer_get_item',
    description: '读取一个媒体的完整信息：元数据、所在 Stack、手动/弱标签、喜欢/屏蔽状态和观看统计。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '媒体 id。' } },
      required: ['id'],
      additionalProperties: false
    },
    handler: async (args) => {
      const id = string(args && args.id);
      if (!id) throw new Error('缺少 id');
      const ctx = await loadContext();
      const item = asArray(ctx.library.items).find((candidate) => candidate.id === id);
      if (!item) throw new Error('媒体不存在：' + id);
      const summary = compactItem(item, ctx);
      const stack = item.stackId ? ctx.stackById.get(item.stackId) : null;
      return {
        item: summary,
        stack: stackSummary(stack),
        stats: ctx.state.mediaStats[id] || { plays: 0, opens: 0, skips: 0 }
      };
    }
  },
  {
    name: 'holyplayer_list_stacks',
    description: '列出媒体库中的 Stack（自动分组和手动分组），包含 id、名称、成员数量、封面和成员 id。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '匹配 Stack 名称。' },
        limit: { type: 'integer', minimum: 1, maximum: 300, description: '返回数量，默认 100。' },
        offset: { type: 'integer', minimum: 0, description: '分页偏移。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ctx = await loadContext();
      const query = string(args && args.query).trim().toLowerCase();
      const limit = Math.max(1, Math.min(300, Number(args && args.limit) || 100));
      const offset = Math.max(0, Number(args && args.offset) || 0);
      const rows = ctx.stacks.filter((stack) => !query || string(stack.label).toLowerCase().includes(query));
      return {
        total: rows.length,
        offset,
        limit,
        hasMore: offset + limit < rows.length,
        stacks: rows.slice(offset, offset + limit).map(stackSummary)
      };
    }
  },
  {
    name: 'holyplayer_list_tags',
    description: '列出所有标签，以及每个标签的手动/弱标签数量。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const data = await api('/api/tags');
      const tags = asArray(data && data.tags);
      const itemTags = (data && data.itemTags) || {};
      const counts = new Map(tags.map((tag) => [tag.id, { manual: 0, weak: 0 }]));
      for (const map of Object.values(itemTags)) {
        for (const [tagId, mode] of Object.entries(map || {})) {
          const entry = counts.get(tagId);
          if (entry) entry[mode === 'weak' ? 'weak' : 'manual'] += 1;
        }
      }
      return {
        tags: tags.map((tag) => ({ ...tag, ...(counts.get(tag.id) || { manual: 0, weak: 0 }) }))
      };
    }
  },
  {
    name: 'holyplayer_create_tag',
    description: '创建一个标签。如果同名标签已经存在，直接返回已有标签（幂等）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '标签名，最多 24 个字符。' },
        color: { type: 'string', description: '可选颜色，例如 #6ee7b7。' }
      },
      required: ['name'],
      additionalProperties: false
    },
    handler: async (args) => {
      const name = string(args && args.name).trim();
      if (!name) throw new Error('缺少标签名');
      const existing = await api('/api/tags');
      const found = asArray(existing.tags).find((tag) => string(tag.name).toLowerCase() === name.toLowerCase());
      if (found) return { tag: found, existing: true };
      const data = await api('/api/tags', { method: 'POST', body: { action: 'create', name, color: args && args.color } });
      return { tag: data.tag, existing: false };
    }
  },
  {
    name: 'holyplayer_assign_tag',
    description: '给一个或多个媒体打标签，或移除标签。默认写手动标签；mode=weak 时写 AI 弱标签。不会覆盖已有手动标签。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '媒体 id 列表。' },
        id: { type: 'string', description: '单个媒体 id，和 ids 二选一。' },
        tagId: { type: 'string', description: '标签 id，和 tagName 二选一。' },
        tagName: { type: 'string', description: '标签名，和 tagId 二选一。' },
        value: { type: 'boolean', description: 'true 打标，false 移除，默认 true。' },
        mode: { type: 'string', enum: ['manual', 'weak'], description: 'manual 默认；weak 用于 AI 建议。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ids = normalizeIds(args);
      if (!ids.length) throw new Error('缺少媒体 id');
      const ctx = await loadContext();
      const tag = resolveTagFrom(ctx, args);
      const value = args && typeof args.value === 'boolean' ? args.value : true;
      const mode = args && args.mode === 'weak' ? 'weak' : 'manual';
      await api('/api/tags/assign', { method: 'POST', body: { ids, tagId: tag.id, value, mode }, timeout: 30000 });
      return { ok: true, tag, ids, value, mode };
    }
  },
  {
    name: 'holyplayer_delete_tag',
    description: '删除一个标签，并移除所有媒体上的这个标签。这个操作会改标签数据，但不会删除任何媒体文件。',
    inputSchema: {
      type: 'object',
      properties: {
        tagId: { type: 'string', description: '标签 id。' },
        tagName: { type: 'string', description: '标签名。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ctx = await loadContext();
      const tag = resolveTagFrom(ctx, args);
      const data = await api('/api/tags', { method: 'POST', body: { action: 'delete', id: tag.id } });
      return { ok: true, tag, removed: data.removed || 0 };
    }
  },
  {
    name: 'holyplayer_set_flags',
    description: '设置媒体喜欢或屏蔽状态。屏蔽只影响 HolyPlayer 的展示和随机池，不删除文件。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '媒体 id。' },
        liked: { type: 'boolean', description: '是否喜欢。' },
        blocked: { type: 'boolean', description: '是否屏蔽。' }
      },
      required: ['id'],
      additionalProperties: false
    },
    handler: async (args) => {
      const id = string(args && args.id);
      if (!id) throw new Error('缺少 id');
      if (typeof (args && args.liked) !== 'boolean' && typeof (args && args.blocked) !== 'boolean') {
        throw new Error('至少提供 liked 或 blocked');
      }
      const ctx = await loadContext();
      if (!asArray(ctx.library.items).some((item) => item.id === id)) throw new Error('媒体不存在：' + id);
      if (typeof args.liked === 'boolean') await api('/api/like', { method: 'POST', body: { id, value: args.liked } });
      if (typeof args.blocked === 'boolean') await api('/api/block', { method: 'POST', body: { id, value: args.blocked } });
      return { ok: true, id, liked: args.liked, blocked: args.blocked };
    }
  },
  {
    name: 'holyplayer_merge_items',
    description: '把两个或更多媒体合并成一个手动 Stack。只改分组，不移动文件。',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' }, description: '至少两个媒体 id。' } },
      required: ['ids'],
      additionalProperties: false
    },
    handler: async (args) => {
      const ids = normalizeIds(args);
      if (ids.length < 2) throw new Error('至少需要两个媒体 id');
      const data = await api('/api/groups/merge', { method: 'POST', body: { ids } });
      const stack = findStackForIds(data.library || {}, ids);
      return { ok: true, stack: stackSummary(stack) };
    }
  },
  {
    name: 'holyplayer_add_to_stack',
    description: '把一个或多个媒体加入已有 Stack，或拖到某个媒体上形成新 Stack。只改分组，不移动文件。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '要加入的媒体 id 列表。' },
        targetStackId: { type: 'string', description: '目标 Stack id。' },
        targetId: { type: 'string', description: '目标媒体 id；没有目标 Stack 时，以它为主创建新 Stack。' }
      },
      required: ['ids'],
      additionalProperties: false
    },
    handler: async (args) => {
      const ids = normalizeIds(args);
      if (!ids.length) throw new Error('缺少媒体 id');
      const targetStackId = string(args && args.targetStackId);
      const targetId = string(args && args.targetId);
      if (!targetStackId && !targetId) throw new Error('需要 targetStackId 或 targetId');
      const data = await api('/api/groups/add', { method: 'POST', body: { ids, targetStackId, targetId } });
      const stack = findStackForIds(data.library || {}, ids);
      return { ok: true, stack: stackSummary(stack) };
    }
  },
  {
    name: 'holyplayer_remove_from_stack',
    description: '把一个媒体从 Stack 中移出。自动 Stack 会记录为拆分，手动 Stack 会重建剩余分组。只改分组，不移动文件。',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', description: 'Stack id。' },
        id: { type: 'string', description: '要移出的媒体 id。' }
      },
      required: ['stackId', 'id'],
      additionalProperties: false
    },
    handler: async (args) => {
      const stackId = string(args && args.stackId);
      const id = string(args && args.id);
      if (!stackId || !id) throw new Error('需要 stackId 和 id');
      await api('/api/groups/remove', { method: 'POST', body: { stackId, id } });
      return { ok: true, stackId, id };
    }
  },
  {
    name: 'holyplayer_split_stack',
    description: '拆散一个 Stack。只改分组，不移动文件。',
    inputSchema: {
      type: 'object',
      properties: { stackId: { type: 'string', description: 'Stack id。' } },
      required: ['stackId'],
      additionalProperties: false
    },
    handler: async (args) => {
      const stackId = string(args && args.stackId);
      if (!stackId) throw new Error('缺少 stackId');
      await api('/api/groups/split', { method: 'POST', body: { stackId } });
      return { ok: true, stackId, split: true };
    }
  },
  {
    name: 'holyplayer_set_cover',
    description: '设置 Stack 封面。只改分组封面，不移动文件。',
    inputSchema: {
      type: 'object',
      properties: {
        stackId: { type: 'string', description: 'Stack id。' },
        id: { type: 'string', description: '作为封面的媒体 id，必须在 Stack 内。' }
      },
      required: ['stackId', 'id'],
      additionalProperties: false
    },
    handler: async (args) => {
      const stackId = string(args && args.stackId);
      const id = string(args && args.id);
      if (!stackId || !id) throw new Error('需要 stackId 和 id');
      await api('/api/groups/cover', { method: 'POST', body: { stackId, id } });
      return { ok: true, stackId, coverId: id };
    }
  },
  {
    name: 'holyplayer_ai_status',
    description: '查看本地 AI 模块状态：是否安装、是否运行、模型、索引数量。语义搜索前先检查。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => api('/api/ai/status')
  },
  {
    name: 'holyplayer_ai_search',
    description: '用自然语言按画面语义搜索媒体库。需要先建立 AI 索引。返回按相似度排序的媒体，附带 AI 分数。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '自然语言描述，例如“夜晚的街道”。' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回数量，默认 20。' }
      },
      required: ['query'],
      additionalProperties: false
    },
    handler: async (args) => {
      const query = string(args && args.query).trim();
      if (!query) throw new Error('缺少 query');
      const limit = Math.max(1, Math.min(100, Number(args && args.limit) || 20));
      const data = await api('/api/ai/search', { method: 'POST', body: { query, limit }, timeout: 120000 });
      const ctx = await loadContext();
      const rows = asArray(data && data.items).map((row) => {
        const item = asArray(ctx.library.items).find((candidate) => candidate.id === row.id);
        return item ? { ...compactItem(item, ctx), score: row.score, segmentStart: row.segmentStart ?? null } : row;
      });
      return { query, count: rows.length, items: rows };
    }
  },
  {
    name: 'holyplayer_ai_similar',
    description: '找与某个媒体画面相似的媒体。需要先建立 AI 索引。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '源媒体 id。' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回数量，默认 20。' }
      },
      required: ['id'],
      additionalProperties: false
    },
    handler: async (args) => {
      const id = string(args && args.id);
      if (!id) throw new Error('缺少 id');
      const limit = Math.max(1, Math.min(100, Number(args && args.limit) || 20));
      const data = await api('/api/ai/similar', { method: 'POST', body: { id, limit }, timeout: 120000 });
      const ctx = await loadContext();
      const rows = asArray(data && data.items).map((row) => {
        const item = asArray(ctx.library.items).find((candidate) => candidate.id === row.id);
        return item ? { ...compactItem(item, ctx), score: row.score, segmentStart: row.segmentStart ?? null } : row;
      });
      return { sourceId: id, count: rows.length, items: rows };
    }
  },
  {
    name: 'holyplayer_ai_preview_tag',
    description: '用 AI 预览一个标签的候选媒体：zero-shot 文本 + 手动样本的视觉原型，返回推荐阈值和候选列表。不会写入标签。',
    inputSchema: {
      type: 'object',
      properties: {
        tagId: { type: 'string', description: '标签 id。' },
        tagName: { type: 'string', description: '标签名。' },
        threshold: { type: 'number', description: '可选。手动指定阈值；不传则自动推荐。' },
        visualWeight: { type: 'number', description: '可选。手动样本画面权重 0–1；0 只看标签语义，1 只看手动样本。不传则按样本数自动。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ctx = await loadContext();
      const tag = resolveTagFrom(ctx, args);
      const data = await api('/api/ai/tag/preview', { method: 'POST', body: { tagId: tag.id, threshold: args && args.threshold, visualWeight: args && args.visualWeight }, timeout: 120000 });
      const preview = data.preview || {};
      return {
        tag: data.tag || tag,
        manualCount: data.manualCount || 0,
        threshold: preview.threshold,
        above: preview.above,
        visualCount: preview.visualCount,
        visualWeight: preview.visualWeight,
        autoVisualWeight: preview.autoVisualWeight,
        top: asArray(preview.top || preview.items).slice(0, 20),
        histogram: preview.histogram
      };
    }
  },
  {
    name: 'holyplayer_ai_apply_tag',
    description: '把 AI 标签预览结果应用为弱标签。只写弱标签，不会覆盖手动标签；不会删除媒体。',
    inputSchema: {
      type: 'object',
      properties: {
        tagId: { type: 'string', description: '标签 id。' },
        tagName: { type: 'string', description: '标签名。' },
        threshold: { type: 'number', description: '可选。手动指定阈值；不传则自动推荐。' },
        visualWeight: { type: 'number', description: '可选。手动样本画面权重 0–1；0 只看标签语义，1 只看手动样本。不传则按样本数自动。' }
      },
      additionalProperties: false
    },
    handler: async (args) => {
      const ctx = await loadContext();
      const tag = resolveTagFrom(ctx, args);
      const data = await api('/api/ai/tag/apply', { method: 'POST', body: { tagId: tag.id, threshold: args && args.threshold, visualWeight: args && args.visualWeight }, timeout: 180000 });
      return {
        ok: true,
        tag: data.tag || tag,
        applied: data.applied || 0,
        removed: data.removed || 0,
        threshold: data.threshold,
        above: data.above
      };
    }
  }
];

const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]));

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function handleRequest(message) {
  const id = message.id;
  const method = message.method;
  const params = message.params || {};

  if (method === 'initialize') {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requested.startsWith('202') ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'holyplayer', version: SERVER_VERSION }
      }
    };
  }

  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema
        }))
      }
    };
  }

  if (method === 'tools/call') {
    const name = string(params.name);
    const tool = TOOL_MAP.get(name);
    if (!tool) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: '未知工具：' + name } };
    }
    try {
      const value = await tool.handler(params.arguments || {});
      return { jsonrpc: '2.0', id, result: toolResult(value) };
    } catch (err) {
      log(name, err && err.stack ? err.stack : err);
      return { jsonrpc: '2.0', id, result: toolError(err && err.message ? err.message : String(err)) };
    }
  }

  if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: [] } };
  if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: [] } };

  return { jsonrpc: '2.0', id, error: { code: -32601, message: '未知方法：' + method } };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } });
    return;
  }

  if (message.id === undefined || message.id === null) {
    // notifications/initialized and other notifications need no response
    return;
  }

  try {
    const response = await handleRequest(message);
    send(response);
  } catch (err) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: err.message || String(err) } });
  }
});

rl.on('close', () => {
  process.exit(0);
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));

log('HolyPlayer MCP server v' + SERVER_VERSION + ' ready');
