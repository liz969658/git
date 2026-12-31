#!/usr/bin/env node
// 汽水音乐收益数据池 · 本地控制台 —— HTTP 服务（Node 20+，仅监听 127.0.0.1）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  APP_DIR, DATA_DIR, SAMPLE_FILE, loadConfig, saveConfig,
} from './lib/config.mjs';
import { buildSummary } from './lib/summary.mjs';
import { collect, readRuns, appendRun, readCacheFile } from './lib/runner.mjs';
import { ingest, testConnection, friendlyError } from './lib/db.mjs';
import { startScheduler } from './lib/scheduler.mjs';

const PUBLIC_DIR = path.join(APP_DIR, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

let runtimeConfig = loadConfig();
const busy = { collect: false, ingest: false };

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, '请求体过大（上限 30MB）'));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (e) => reject(e));
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    const v = JSON.parse(buf.toString('utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

// ------------------------------ API 处理 ------------------------------

async function apiStatus() {
  const cfg = runtimeConfig;
  let hasCache = false;
  let cacheUpdatedAt = null;
  try {
    const st = fs.statSync(cfg.cacheFile);
    hasCache = st.isFile() && st.size > 0;
    cacheUpdatedAt = st.mtime.toISOString();
  } catch { /* 无缓存 */ }

  const drivers = {
    pg: fs.existsSync(path.join(APP_DIR, 'node_modules', 'pg')),
    mysql2: fs.existsSync(path.join(APP_DIR, 'node_modules', 'mysql2')),
  };
  const certOk = (p) => {
    try { return !!p && fs.existsSync(p) && fs.statSync(p).size > 0; } catch { return false; }
  };
  const ssl = cfg.db.ssl || {};
  const runs = readRuns(1);
  return {
    ok: true,
    node: process.version,
    time: new Date().toISOString(),
    hasCache,
    cacheUpdatedAt,
    cachePath: cfg.cacheFile,
    sampleAvailable: fs.existsSync(SAMPLE_FILE),
    dbDrivers: drivers,
    workbenchConfigured: !!(cfg.workbench.dir && fs.existsSync(cfg.workbench.dir)),
    dbConfigured: !!(cfg.db.host && cfg.db.database && cfg.db.user),
    certs: { ca: certOk(ssl.ca), cert: certOk(ssl.cert), key: certOk(ssl.key) },
    schedule: cfg.schedule,
    lastRun: runs[0] || null,
    running: { collect: busy.collect, ingest: busy.ingest },
  };
}

function apiDashboard(url) {
  const sample = url.searchParams.get('sample') === '1';
  if (sample) {
    const data = readCacheFile(SAMPLE_FILE);
    if (!data) throw new HttpError(404, '示例数据文件不存在（app/sample_cache.json）');
    return buildSummary(data, { sample: true });
  }
  if (!fs.existsSync(runtimeConfig.cacheFile)) return buildSummary(null, { sample: false });
  let data = null;
  let parseError = null;
  try {
    data = JSON.parse(fs.readFileSync(runtimeConfig.cacheFile, 'utf8'));
  } catch (e) {
    parseError = e;
  }
  if (!data) {
    const s = buildSummary(null, { sample: false });
    s.errors = [`缓存文件解析失败：${parseError ? parseError.message : '未知错误'}`];
    return s;
  }
  return buildSummary(data, { sample: false });
}

async function apiCollect() {
  if (busy.collect) throw new HttpError(409, '采集正在进行中，请稍候');
  busy.collect = true;
  try {
    return await collect(runtimeConfig);
  } finally {
    busy.collect = false;
  }
}

async function apiIngest(body) {
  if (busy.ingest) throw new HttpError(409, '入库正在进行中，请稍候');
  const dryRun = !!body.dryRun;
  const sample = !!body.sample;
  const file = sample ? SAMPLE_FILE : runtimeConfig.cacheFile;

  let data;
  if (sample) {
    data = readCacheFile(file);
    if (!data) throw new HttpError(400, '示例数据文件不存在（app/sample_cache.json）');
  } else {
    if (!fs.existsSync(file)) throw new HttpError(400, '没有可入库的数据：请先在「数据采集」完成采集，或导入 JSON 文件');
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new HttpError(400, `缓存文件不是合法 JSON：${e.message}`);
    }
  }

  busy.ingest = true;
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  try {
    const result = await ingest(runtimeConfig, data, { dryRun });
    appendRun({
      type: 'ingest',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: result.durationMs,
      ok: true,
      message: result.message,
    });
    return result;
  } catch (e) {
    const msg = friendlyError(e);
    appendRun({
      type: 'ingest',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      ok: false,
      message: msg,
    });
    return { ok: false, error: msg, dryRun };
  } finally {
    busy.ingest = false;
  }
}

async function apiDbTest() {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  try {
    const r = await testConnection(runtimeConfig);
    appendRun({
      type: 'test',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      ok: true,
      message: `连接成功：${r.version || r.engine || ''}`.trim(),
    });
    return r;
  } catch (e) {
    const msg = friendlyError(e);
    appendRun({
      type: 'test',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      ok: false,
      message: msg,
    });
    return { ok: false, error: msg };
  }
}

async function apiCache(body) {
  let data;
  if (typeof body.raw === 'string') {
    try {
      data = JSON.parse(body.raw);
    } catch {
      throw new HttpError(400, 'JSON 解析失败：不是合法的 JSON 文本');
    }
  } else if (body.data && typeof body.data === 'object') {
    data = body.data;
  } else {
    throw new HttpError(400, '请求缺少 raw 或 data 字段');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, 'JSON 顶层必须是对象（revenue_cache.json 格式）');
  }
  const known = ['settlement', 'cash_income', 'traffic', 'composition', 'home', 'ok', 'errors', 'collected_at'];
  if (!known.some((k) => k in data)) {
    throw new HttpError(400, '不是有效的收益缓存 JSON（缺少 settlement / cash_income / traffic / composition / home 等字段）');
  }
  fs.mkdirSync(path.dirname(runtimeConfig.cacheFile), { recursive: true });
  fs.writeFileSync(runtimeConfig.cacheFile, JSON.stringify(data, null, 2), 'utf8');
  return { ok: true, summary: buildSummary(data, { sample: false }), message: '已导入缓存 JSON' };
}

// ------------------------------ 静态资源 ------------------------------

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    rel = pathname;
  }
  if (rel === '/') rel = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found: ' + rel);
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  });
}

// ------------------------------ 主流程 ------------------------------

const args = process.argv.slice(2);
function argVal(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}
const wantOpen = args.includes('--open');
const listenPort = Number(argVal('--port') || process.env.PORT || runtimeConfig.port || 8787) || 8787;

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '127.0.0.1';
    const url = new URL(req.url || '/', `http://${host}`);
    const p = url.pathname;

    if (p.startsWith('/api/')) {
      if (p === '/api/status' && req.method === 'GET') return json(res, 200, await apiStatus());
      if (p === '/api/dashboard' && req.method === 'GET') return json(res, 200, apiDashboard(url));
      if (p === '/api/config' && req.method === 'GET') return json(res, 200, { config: runtimeConfig });
      if (p === '/api/config' && req.method === 'POST') {
        const b = await readJson(req);
        runtimeConfig = saveConfig(b);
        return json(res, 200, { ok: true, config: runtimeConfig, restartRequired: Number(b.port) > 0 && Number(b.port) !== listenPort });
      }
      if (p === '/api/collect' && req.method === 'POST') {
        await readBody(req).catch(() => {});
        return json(res, 200, await apiCollect());
      }
      if (p === '/api/ingest' && req.method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, await apiIngest(b || {}));
      }
      if (p === '/api/db/test' && req.method === 'POST') {
        await readBody(req).catch(() => {});
        return json(res, 200, await apiDbTest());
      }
      if (p === '/api/cache' && req.method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, await apiCache(b || {}));
      }
      if (p === '/api/runs' && req.method === 'GET') return json(res, 200, { runs: readRuns(50) });
      return json(res, 404, { ok: false, error: `接口不存在：${p}` });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }
    serveStatic(req, res, p);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    const msg = e instanceof HttpError ? e.message : friendlyError(e);
    if (!res.headersSent) {
      json(res, status, { ok: false, error: msg });
    } else {
      try { res.end(); } catch { /* ignore */ }
    }
  }
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\n端口 ${listenPort} 已被占用。请先关闭占用该端口的程序，或用 --port 指定其他端口：node server.mjs --port 8790\n`);
    process.exit(1);
  }
  console.error('服务启动失败：', e);
  process.exit(1);
});

server.listen(listenPort, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${listenPort}/`;
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────────┐');
  console.log('  │   汽水音乐收益数据池 · 本地控制台                    │');
  console.log('  └──────────────────────────────────────────────────────┘');
  console.log(`  访问地址 : ${url}`);
  console.log(`  Node     : ${process.version}`);
  console.log(`  配置文件 : ${path.join(DATA_DIR, 'app-config.json')}`);
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
  if (wantOpen) openBrowser(url);
  scheduler.start();
});

function openBrowser(url) {
  try {
    const platform = process.platform;
    let child;
    if (platform === 'win32') child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
    else if (platform === 'darwin') child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    else child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* 打不开浏览器不影响服务 */
  }
}

const scheduler = startScheduler(busy);
