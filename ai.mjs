import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const DEFAULT_MODEL = 'siglip2-so400m-patch14-224';

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { return fallback; }
}

const MIN_MODEL_BYTES = 100 * 1024 * 1024;

function fileSize(file) {
  try { return fs.statSync(file).size; }
  catch (err) { return 0; }
}

function readIndexJob(file) {
  const data = readJson(file, null);
  if (!data || typeof data !== 'object') return null;
  if (data.status === 'running') {
    data.status = 'interrupted';
    data.phase = 'paused';
    data.interrupted = true;
    data.resumeAvailable = Number(data.done) > 0 && Number(data.done) < Number(data.total);
  }
  return data;
}

function dirHasModel(dir) {
  if (!dir || !fs.existsSync(dir)) return false;
  if (!fs.existsSync(path.join(dir, 'config.json'))) return false;
  if (fileSize(path.join(dir, 'model.safetensors')) >= MIN_MODEL_BYTES) return true;
  if (fileSize(path.join(dir, 'pytorch_model.bin')) >= MIN_MODEL_BYTES) return true;
  const indexFile = path.join(dir, 'model.safetensors.index.json');
  if (fs.existsSync(indexFile)) {
    const index = readJson(indexFile, null);
    if (index && index.weight_map && typeof index.weight_map === 'object') {
      const shards = [...new Set(Object.values(index.weight_map))];
      const total = shards.reduce((sum, shard) => sum + fileSize(path.join(dir, String(shard))), 0);
      return total >= MIN_MODEL_BYTES;
    }
  }
  return false;
}

export function createAIService(options = {}) {
  const appRoot = options.appRoot || process.cwd();
  const dataDir = options.dataDir || path.join(appRoot, 'data');
  const aiDir = path.join(appRoot, 'ai');
  const runtimeDir = path.join(aiDir, 'runtime', 'python');
  const pythonExe = path.join(runtimeDir, 'python.exe');
  const sidecarFile = path.join(aiDir, 'sidecar.py');
  const modelsDir = path.join(aiDir, 'models');
  const manifestFile = path.join(aiDir, 'pack.json');
  const setupFile = path.join(aiDir, 'setup.ps1');
  const aiDataDir = path.join(dataDir, 'ai');
  const logFile = path.join(dataDir, 'ai-sidecar.log');

  let child = null;
  let port = 0;
  let token = '';
  let starting = null;
  let lastError = '';
  let lastReady = null;
  let installChild = null;
  let installLog = '';
  let lastUseAt = Date.now();
  let activeRequests = 0;
  let idleTimer = null;

  function modelName() {
    const state = options.getState ? options.getState() : null;
    return (state && state.settings && state.settings.ai && state.settings.ai.model) || DEFAULT_MODEL;
  }

  function modelCandidates() {
    const configured = modelName();
    const list = [
      path.join(modelsDir, configured),
      path.join(modelsDir, DEFAULT_MODEL),
      path.join(aiDir, 'model'),
    ];
    if (process.env.HOLYPLAYER_AI_MODEL) list.unshift(process.env.HOLYPLAYER_AI_MODEL);
    return [...new Set(list)];
  }

  function findModel() {
    for (const dir of modelCandidates()) {
      if (dirHasModel(dir)) return dir;
    }
    return null;
  }

  function packInfo() {
    const manifest = readJson(manifestFile, {}) || {};
    const modelPath = findModel();
    const missing = [];
    if (!fs.existsSync(pythonExe)) missing.push('ai/runtime/python/python.exe');
    if (!fs.existsSync(sidecarFile)) missing.push('ai/sidecar.py');
    if (!modelPath) missing.push('ai/models/' + modelName());
    return {
      installed: missing.length === 0,
      ready: missing.length === 0,
      missing,
      modelPath,
      model: modelName(),
      runtime: pythonExe,
      sidecar: sidecarFile,
      manifest,
      manifestPath: manifestFile,
      setupPath: setupFile,
      dataDir: aiDataDir,
    };
  }

  function statusLocal() {
    const pack = packInfo();
    const lastJob = readIndexJob(path.join(aiDataDir, 'index-job.json'));
    return {
      enabled: !!(options.getState && options.getState() && options.getState().settings && options.getState().settings.ai && options.getState().settings.ai.enabled),
      installed: pack.installed,
      missing: pack.missing,
      model: pack.model,
      modelPath: pack.modelPath,
      runtime: pack.runtime,
      setupPath: pack.setupPath,
      manifest: pack.manifest,
      running: !!child && !!lastReady,
      port: port || 0,
      health: lastReady,
      lastJob,
      lastError,
      installRunning: !!installChild,
      installLog: installLog.slice(-4000)
    };
  }

  function touch() { lastUseAt = Date.now(); }

  function startIdleWatch() {
    if (idleTimer) return;
    idleTimer = setInterval(async () => {
      if (!child || activeRequests > 0) return;
      if (Date.now() - lastUseAt < 15 * 60 * 1000) return;
      try {
        const health = await request('/health', null, 4000);
        const job = health && health.job;
        if (job && (job.status === 'running' || job.phase === 'loading')) return;
      } catch (err) { /* process may already be gone */ }
      // A real request may have arrived while /health was in flight.
      if (activeRequests > 0) return;
      appendLog('[idle] stopping sidecar after 15 minutes\n');
      try { await stop(); } catch (err) { /* ignore */ }
    }, 30000);
    if (idleTimer.unref) idleTimer.unref();
  }

  function appendLog(text) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.appendFileSync(logFile, text);
    } catch (err) { /* ignore */ }
  }

  async function start() {
    if (child && lastReady) return lastReady;
    if (starting) return starting;
    const pack = packInfo();
    if (!pack.installed) {
      throw new Error('AI 模块尚未安装完整：缺少 ' + pack.missing.join('、'));
    }
    starting = new Promise((resolve, reject) => {
      token = crypto.randomBytes(24).toString('hex');
      const args = [
        pack.sidecar,
        '--host', '127.0.0.1',
        '--port', '0',
        '--token', token,
        '--data-dir', aiDataDir,
        '--model-path', pack.modelPath,
        '--model-name', pack.model,
        '--device', 'cuda',
        '--dtype', 'float16',
        '--batch-size', '8'
      ];
      const proc = spawn(pack.runtime, args, {
        cwd: aiDir,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' }
      });
      child = proc;
      lastReady = null;
      lastError = '';
      let settled = false;
      let buffer = '';
      let stderrBuffer = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        lastError = 'AI 模块启动超时（模型加载可能过慢）';
        try { proc.kill(); } catch (err) { /* ignore */ }
        reject(new Error(lastError));
      }, 180000);

      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          let event = null;
          try { event = JSON.parse(line); } catch (err) { appendLog('[stdout] ' + line + '\n'); continue; }
          if (event.event === 'ready') {
            port = Number(event.port) || 0;
            lastReady = event;
            lastError = '';
            touch();
            startIdleWatch();
            if (!settled) { settled = true; clearTimeout(timer); resolve(event); }
          } else if (event.event === 'error') {
            lastError = String(event.error || 'AI 模块启动失败');
            appendLog('[error] ' + lastError + '\n' + (event.trace || '') + '\n');
            if (!settled) { settled = true; clearTimeout(timer); reject(new Error(lastError)); }
          } else {
            appendLog('[event] ' + line + '\n');
          }
        }
      });
      proc.stderr.setEncoding('utf8');
      proc.stderr.on('data', (chunk) => {
        stderrBuffer += chunk;
        appendLog('[stderr] ' + chunk);
        if (stderrBuffer.length > 8000) stderrBuffer = stderrBuffer.slice(-8000);
        lastError = stderrBuffer.trim().split(/\r?\n/).slice(-1)[0] || lastError;
      });
      proc.on('exit', (code, signal) => {
        if (child === proc) { child = null; port = 0; lastReady = null; }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const tail = stderrBuffer.trim().split(/\r?\n/).slice(-6).join('\n');
          reject(new Error('AI 模块已退出（' + (signal || code) + '）' + (tail ? '：' + tail : '')));
        } else if (code !== 0 && code !== null) {
          lastError = 'AI 模块已退出（' + code + '）';
          appendLog('[exit] code=' + code + '\n');
        }
      });
      proc.on('error', (err) => {
        lastError = err.message;
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
    }).finally(() => { starting = null; });
    return starting;
  }

  async function request(pathname, body = null, timeoutMs = 120000) {
    await start();
    const quiet = pathname === '/health' || pathname === '/job';
    if (!quiet) touch();
    activeRequests += 1;
    if (!port) { activeRequests -= 1; throw new Error('AI 模块端口未就绪'); }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch('http://127.0.0.1:' + port + pathname, {
        method: body === null ? 'GET' : 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          ...(body === null ? {} : { 'Content-Type': 'application/json' })
        },
        body: body === null ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (err) { data = { raw: text }; }
      if (!response.ok) throw new Error((data && data.error) || ('AI 请求失败：HTTP ' + response.status));
      return data;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('AI 请求超时');
      throw err;
    } finally {
      clearTimeout(timer);
      activeRequests = Math.max(0, activeRequests - 1);
      // Health/status polling must not keep the model alive. Only real work
      // extends the idle deadline.
      if (!quiet) touch();
    }
  }

  async function stop() {
    if (!child) return { ok: true };
    try { await request('/shutdown', {}, 3000); } catch (err) { /* ignore */ }
    const proc = child;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      proc.once('exit', finish);
      setTimeout(() => { try { proc.kill(); } catch (err) { /* ignore */ } finish(); }, 2500);
    });
    if (child === proc) { child = null; port = 0; lastReady = null; }
    return { ok: true };
  }

  async function status() {
    const base = statusLocal();
    if (child && lastReady) {
      try { base.health = await request('/health', null, 8000); base.running = true; }
      catch (err) { base.running = false; base.lastError = err.message; }
    }
    return base;
  }

  async function job() {
    if (!child || !lastReady) {
      return { ok: true, job: readIndexJob(path.join(aiDataDir, 'index-job.json')), running: false };
    }
    return request('/job', null, 10000);
  }

  async function warm(mode = 'text') {
    await start();
    return request('/warm', { mode }, 120000);
  }

  async function release(mode = 'all') {
    if (!child || !lastReady) return { ok: true, released: [] };
    return request('/release', { mode }, 10000);
  }

  async function missing(items) {
    return request('/missing', { items }, 120000);
  }

  async function index(items, force = false) {
    await start();
    return request('/index', { items, force: !!force }, 30000);
  }

  async function cancel() {
    if (!child || !lastReady) return { ok: true };
    return request('/cancel', {}, 10000);
  }

  async function scoreTag(payload) {
    return request('/score', payload, 120000);
  }

  async function search(payload) {
    return request('/search', payload, 60000);
  }

  async function* searchStream(payload) {
    await start();
    if (!port) throw new Error('AI 模块端口未就绪');
    touch();
    activeRequests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180000);
    let reader = null;
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/search-stream', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {}),
        signal: controller.signal
      });
      if (!response.ok) {
        const text = await response.text();
        let message = '语义搜索失败：HTTP ' + response.status;
        try {
          const data = JSON.parse(text);
          if (data && data.error) message = data.error;
        } catch (err) { /* ignore */ }
        throw new Error(message);
      }
      if (!response.body) throw new Error('AI 模块没有返回流式结果');
      reader = response.body.getReader();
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
          if (line) yield JSON.parse(line);
          index = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) yield JSON.parse(buffer.trim());
    } catch (err) {
      if (err.name === 'AbortError') throw new Error('语义搜索超时');
      throw err;
    } finally {
      clearTimeout(timer);
      activeRequests = Math.max(0, activeRequests - 1);
      touch();
      if (reader) { try { await reader.cancel(); } catch (err) { /* ignore */ } }
    }
  }

  async function similar(payload) {
    return request('/similar', payload, 60000);
  }

  async function map(payload = {}) {
    return request('/map', payload, 180000);
  }

  async function duplicates(payload = {}) {
    return request('/duplicates', payload, 120000);
  }

  function installInfo() {
    return { ...packInfo(), installRunning: !!installChild, installLog: installLog.slice(-4000) };
  }

  async function install() {
    if (installChild) return { started: true, alreadyRunning: true };
    if (!fs.existsSync(setupFile)) throw new Error('找不到 ai/setup.ps1');
    installLog = '';
    const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupFile, '-Model', modelName()], {
      cwd: appRoot,
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: '1' }
    });
    installChild = proc;
    const collect = (chunk) => {
      installLog += String(chunk);
      if (installLog.length > 20000) installLog = installLog.slice(-20000);
      appendLog('[install] ' + String(chunk));
    };
    proc.stdout.on('data', collect);
    proc.stderr.on('data', collect);
    proc.on('exit', () => {
      installChild = null;
      appendLog('[install] exited\n');
    });
    return { started: true };
  }

  return {
    paths: { aiDir, runtimeDir, pythonExe, sidecarFile, modelsDir, aiDataDir, logFile },
    packInfo,
    start,
    stop,
    warm,
    release,
    status,
    job,
    missing,
    index,
    cancel,
    scoreTag,
    search,
    searchStream,
    similar,
    map,
    duplicates,
    installInfo,
    install
  };
}
