import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

const ITEMS = [
  {
    id: 'a1b2c3d4e5f60718',
    name: 'sunset_01.jpg',
    path: 'Z:\\media\\sunset_01.jpg',
    kind: 'image',
    width: 1600,
    height: 1000,
    size: 123456,
    birthtimeMs: 1760000000000,
    stackId: 's_demo',
    playable: true
  },
  {
    id: '1122334455667788',
    name: 'clip.mp4',
    path: 'Z:\\media\\clip.mp4',
    kind: 'video',
    width: 1920,
    height: 1080,
    duration: 12.5,
    size: 987654,
    birthtimeMs: 1750000000000,
    stackId: null,
    playable: true
  }
];

const STACKS = [
  { id: 's_demo', label: 'SUNSET', auto: true, itemIds: ['a1b2c3d4e5f60718'], coverId: 'a1b2c3d4e5f60718' }
];

const STATE = {
  likes: {},
  blocks: {},
  itemTags: { a1b2c3d4e5f60718: { t_demo: 'manual' } },
  mediaStats: { a1b2c3d4e5f60718: { plays: 2, opens: 1, skips: 0 } },
  tags: [{ id: 't_demo', name: '测试', color: '#6ee7b7' }]
};

let assignBody = null;

function json(res, value, status = 200) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { resolve({}); }
    });
  });
}

async function startMock() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return json(res, { version: '0.13.2-test', root: 'Z:\\media', count: 2, scanning: false, watcher: true, sources: 1 });
    }
    if (req.method === 'GET' && url.pathname === '/api/ai/status') {
      return json(res, { enabled: true, installed: true, running: true, indexed: { indexed: 2, images: 1, videos: 1 } });
    }
    if (req.method === 'GET' && url.pathname === '/api/library') {
      return json(res, { items: ITEMS, stacks: STACKS, count: 2, root: 'Z:\\media' });
    }
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      return json(res, { version: '0.13.2-test', state: STATE, sources: [{ id: 'src_demo', path: 'Z:\\media', enabled: true }], cache: null });
    }
    if (req.method === 'GET' && url.pathname === '/api/sources') {
      return json(res, { sources: [{ id: 'src_demo', name: 'media', path: 'Z:\\media', enabled: true, count: 2, watchActive: true }] });
    }
    if (req.method === 'GET' && url.pathname === '/api/tags') {
      return json(res, { tags: STATE.tags, itemTags: STATE.itemTags });
    }
    if (req.method === 'POST' && url.pathname === '/api/tags/assign') {
      assignBody = await readBody(req);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/ai/search') {
      return json(res, { items: [{ id: 'a1b2c3d4e5f60718', score: 0.42 }, { id: '1122334455667788', score: 0.31 }] });
    }
    if (req.method === 'POST' && url.pathname === '/api/groups/merge') {
      return json(res, { library: { items: ITEMS, stacks: STACKS } });
    }
    return json(res, { error: 'not found: ' + url.pathname }, 404);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function startMcp(base) {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, HOLYPLAYER_URL: base },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const pending = new Map();
  const stderr = [];
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on('line', (line) => stderr.push(line));
  let nextId = 1;
  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('timeout waiting for ' + method + '; stderr: ' + stderr.join(' | ')));
      }, 5000);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function close() {
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  return { request, close, stderr };
}

test('MCP initializes, lists tools, reads library and applies tags', async () => {
  const mock = await startMock();
  const base = 'http://127.0.0.1:' + mock.address().port;
  const mcp = startMcp(base);
  try {
    const init = await mcp.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'holyplayer');
    assert.equal(init.result.serverInfo.version, PKG.version);
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.capabilities.tools.listChanged, false);

    const list = await mcp.request('tools/list');
    const names = list.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('holyplayer_status'));
    assert.ok(names.includes('holyplayer_list_items'));
    assert.ok(names.includes('holyplayer_assign_tag'));
    assert.ok(names.includes('holyplayer_ai_search'));
    assert.equal(names.length, 21);

    const status = await mcp.request('tools/call', { name: 'holyplayer_status', arguments: {} });
    const statusPayload = JSON.parse(status.result.content[0].text);
    assert.equal(statusPayload.status.version, '0.13.2-test');
    assert.equal(statusPayload.ai.running, true);

    const items = await mcp.request('tools/call', { name: 'holyplayer_list_items', arguments: { query: 'sunset', limit: 10 } });
    const itemPayload = JSON.parse(items.result.content[0].text);
    assert.equal(itemPayload.total, 1);
    assert.equal(itemPayload.items[0].name, 'sunset_01.jpg');
    assert.equal(itemPayload.items[0].tags[0].name, '测试');
    assert.equal(itemPayload.items[0].stack.label, 'SUNSET');

    const byTag = await mcp.request('tools/call', { name: 'holyplayer_list_items', arguments: { tag: '测试', limit: 10 } });
    assert.equal(JSON.parse(byTag.result.content[0].text).total, 1);
    const stackNameAsTag = await mcp.request('tools/call', { name: 'holyplayer_list_items', arguments: { tag: 'SUNSET', limit: 10 } });
    assert.equal(JSON.parse(stackNameAsTag.result.content[0].text).total, 0);

    const assign = await mcp.request('tools/call', {
      name: 'holyplayer_assign_tag',
      arguments: { ids: ['a1b2c3d4e5f60718'], tagName: '测试', value: true, mode: 'manual' }
    });
    const assignPayload = JSON.parse(assign.result.content[0].text);
    assert.equal(assignPayload.ok, true);
    assert.deepEqual(assignBody, { ids: ['a1b2c3d4e5f60718'], tagId: 't_demo', value: true, mode: 'manual' });

    const search = await mcp.request('tools/call', { name: 'holyplayer_ai_search', arguments: { query: 'sunset', limit: 5 } });
    const searchPayload = JSON.parse(search.result.content[0].text);
    assert.equal(searchPayload.count, 2);
    assert.equal(searchPayload.items[0].score, 0.42);
    assert.equal(searchPayload.items[0].name, 'sunset_01.jpg');

    const missing = await mcp.request('tools/call', { name: 'holyplayer_unknown', arguments: {} });
    assert.equal(missing.error.code, -32602);
  } finally {
    await mcp.close();
    await new Promise((resolve) => mock.close(resolve));
  }
});
