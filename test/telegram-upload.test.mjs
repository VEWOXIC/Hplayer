import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
  '0000000a49444154789c6360000000020001e221bc33' +
  '0000000049454e44ae426082',
  'hex'
);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForServer(base, child, stderr) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('服务器提前退出：' + stderr.join(''));
    try {
      const response = await fetch(base + '/api/status');
      if (response.ok) {
        const data = await response.json();
        if (data && data.version) return data;
      }
    } catch (err) { /* not ready */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('等待服务器启动超时：' + stderr.join(''));
}

async function postJson(base, route, body) {
  const response = await fetch(base + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function begin(base, group, options = {}) {
  const result = await postJson(base, '/api/import/upload/begin', {
    groups: [group], sourceId: '', stack: true, dedupe: options.dedupe
  });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data.uploadId;
}

async function chunk(base, uploadId, gi, fi, offset, bytes) {
  const response = await fetch(base + '/api/import/upload/chunk?uploadId=' + encodeURIComponent(uploadId) +
    '&gi=' + gi + '&fi=' + fi + '&offset=' + offset, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function finish(base, uploadId) {
  const result = await postJson(base, '/api/import/upload/finish', { uploadId });
  return result;
}

function fileGroup(title, files) {
  return {
    title,
    kind: 'telegram',
    pageUrl: 'https://t.me/demo_channel/1',
    files: files.map((file) => ({ name: file.name, size: file.bytes.length, type: 'image/png' }))
  };
}

test('Telegram 分块上传 -> 写入 HolyPlayer 导入 -> 扫描并建立分组', { timeout: 120000 }, async (t) => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hplayer-tg-upload-'));
  const dataDir = path.join(baseDir, 'data');
  const sourceDir = path.join(baseDir, 'source');
  await fs.mkdir(sourceDir, { recursive: true });
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const stderr = [];
  const child = spawn(process.execPath, ['server.mjs', '--no-open'], {
    cwd: root,
    env: {
      ...process.env,
      HOLYPLAYER_PORT: String(port),
      HOLYPLAYER_DATA_DIR: dataDir,
      HOLYPLAYER_NO_OPEN: '1',
      HOLYPLAYER_NO_IDLE: '1'
    },
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe']
  });
  child.stderr.on('data', (buf) => stderr.push(buf.toString('utf8')));
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))]);
    }
    if (child.exitCode === null) child.kill('SIGKILL');
    await fs.rm(baseDir, { recursive: true, force: true });
  });

  await waitForServer(base, child, stderr);
  const added = await postJson(base, '/api/sources/add', { path: sourceDir });
  assert.equal(added.status, 200, JSON.stringify(added.data));

  const origin = 'chrome-extension://hplayer-test';
  const preflight = await fetch(base + '/api/import/upload/chunk', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-headers') || '', /content-type/i);

  const firstTitle = '测试单文件';
  const firstGroup = fileGroup(firstTitle, [{ name: 'telegram-demo-1.png', bytes: PNG }]);
  const firstId = await begin(base, firstGroup);
  const firstChunk = await chunk(base, firstId, 0, 0, 0, PNG);
  assert.equal(firstChunk.status, 200, JSON.stringify(firstChunk.data));
  assert.equal(firstChunk.data.received, PNG.length);
  const firstFinish = await finish(base, firstId);
  assert.equal(firstFinish.status, 200, JSON.stringify(firstFinish.data));
  assert.equal(firstFinish.data.job.status, 'done');
  assert.equal(firstFinish.data.job.imported, 1);

  const targetDir = path.join(sourceDir, 'HolyPlayer 导入', firstTitle);
  const saved = await fs.readFile(path.join(targetDir, 'telegram-demo-1.png'));
  assert.deepEqual(saved, PNG);

  const secondId = await begin(base, firstGroup);
  await chunk(base, secondId, 0, 0, 0, PNG);
  const secondFinish = await finish(base, secondId);
  assert.equal(secondFinish.status, 200, JSON.stringify(secondFinish.data));
  assert.equal(secondFinish.data.job.skipped, 1, '默认应按文件指纹跳过重复上传');
  await assert.rejects(fs.access(path.join(targetDir, 'telegram-demo-1 (1).png')));

  const forcedId = await begin(base, firstGroup, { dedupe: false });
  await chunk(base, forcedId, 0, 0, 0, PNG);
  const forcedFinish = await finish(base, forcedId);
  assert.equal(forcedFinish.status, 200, JSON.stringify(forcedFinish.data));
  assert.equal(forcedFinish.data.job.imported, 1, '关闭查重后应强制再入库一份');
  await fs.access(path.join(targetDir, 'telegram-demo-1 (1).png'));

  const albumTitle = '测试相册';
  const albumFiles = [
    { name: 'telegram-demo-2-1.png', bytes: PNG.subarray(0, 40) },
    { name: 'telegram-demo-2-2.png', bytes: Buffer.concat([PNG, Buffer.from('tail')]) }
  ];
  const albumId = await begin(base, fileGroup(albumTitle, albumFiles));
  for (let fi = 0; fi < albumFiles.length; fi += 1) {
    const result = await chunk(base, albumId, 0, fi, 0, albumFiles[fi].bytes);
    assert.equal(result.status, 200, JSON.stringify(result.data));
  }
  const albumFinish = await finish(base, albumId);
  assert.equal(albumFinish.status, 200, JSON.stringify(albumFinish.data));
  const albumStack = (albumFinish.data.library.stacks || []).find((stack) => stack.label === albumTitle);
  assert.ok(albumStack, '应建立相册分组');
  assert.equal(albumStack.itemIds.length, 2);

  const splitTitle = '测试分块';
  const splitBytes = Buffer.concat([PNG, Buffer.from('split')]);
  const splitGroup = fileGroup(splitTitle, [{ name: 'telegram-demo-split.png', bytes: splitBytes }]);
  const splitId = await begin(base, splitGroup);
  const splitHead = splitBytes.subarray(0, 40);
  const splitTail = splitBytes.subarray(40);
  const splitFirst = await chunk(base, splitId, 0, 0, 0, splitHead);
  assert.equal(splitFirst.status, 200, JSON.stringify(splitFirst.data));
  assert.equal(splitFirst.data.received, splitHead.length);
  const splitSecond = await chunk(base, splitId, 0, 0, splitHead.length, splitTail);
  assert.equal(splitSecond.status, 200, JSON.stringify(splitSecond.data));
  assert.equal(splitSecond.data.received, splitBytes.length);
  const splitFinish = await finish(base, splitId);
  assert.equal(splitFinish.status, 200, JSON.stringify(splitFinish.data));
  const splitSaved = await fs.readFile(path.join(sourceDir, 'HolyPlayer 导入', splitTitle, 'telegram-demo-split.png'));
  assert.deepEqual(splitSaved, splitBytes);

  const badOffsetId = await begin(base, fileGroup('测试位置', [{ name: 'telegram-demo-3.png', bytes: PNG }]));
  const badOffset = await chunk(base, badOffsetId, 0, 0, 5, PNG);
  assert.equal(badOffset.status, 409);
  assert.match(badOffset.data.error, /位置不连续/);
  const aborted = await postJson(base, '/api/import/upload/abort', { uploadId: badOffsetId });
  assert.equal(aborted.status, 200);
  await assert.rejects(fs.access(path.join(sourceDir, 'HolyPlayer 导入', '测试位置', 'telegram-demo-3.png')));

  const missingId = await begin(base, fileGroup('测试缺块', [
    { name: 'telegram-demo-4-1.png', bytes: PNG },
    { name: 'telegram-demo-4-2.png', bytes: PNG }
  ]));
  await chunk(base, missingId, 0, 0, 0, PNG);
  const missingFinish = await finish(base, missingId);
  assert.equal(missingFinish.status, 400);
  assert.match(missingFinish.data.error, /没有上传完成/);
  assert.equal(missingFinish.data.job.status, 'error');

  const skipTitle = '测试跳过坏文件';
  const skipGoodBytes = Buffer.concat([PNG, Buffer.from('skip-good')]);
  const skipFiles = [
    { name: 'telegram-demo-skip-good.png', bytes: skipGoodBytes },
    { name: 'telegram-demo-skip-bad.mp4', bytes: Buffer.from('not-a-video') }
  ];
  const skipId = await begin(base, fileGroup(skipTitle, skipFiles));
  const goodChunk = await chunk(base, skipId, 0, 0, 0, skipGoodBytes);
  assert.equal(goodChunk.status, 200, JSON.stringify(goodChunk.data));
  const skipped = await postJson(base, '/api/import/upload/skip', {
    uploadId: skipId, gi: 0, fi: 1, error: '客户端读取失败'
  });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.data));
  assert.equal(skipped.data.job.failed, 1);
  const skipFinish = await finish(base, skipId);
  assert.equal(skipFinish.status, 200, JSON.stringify(skipFinish.data));
  assert.equal(skipFinish.data.job.imported, 1, '坏文件被跳过后，好文件仍应入库');
  assert.equal(skipFinish.data.job.failed, 1);
  await fs.access(path.join(sourceDir, 'HolyPlayer 导入', skipTitle, 'telegram-demo-skip-good.png'));
  await assert.rejects(fs.access(path.join(sourceDir, 'HolyPlayer 导入', skipTitle, 'telegram-demo-skip-bad.mp4')));
});
