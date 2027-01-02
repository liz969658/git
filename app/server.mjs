#!/usr/bin/env node
// 汽水音乐收益数据池 · 控制台 —— HTTP 服务（Node 20+）
// 默认仅监听 127.0.0.1；加 --host 0.0.0.0 可开启局域网/远程访问（自动要求访问令牌 token）
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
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

// ------------------------------ 启动参数 / 远程访问 ------------------------------
const args = process.argv.slice(2);
function argVal(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}
const wantOpen = args.includes('--open');
const listenPort = Number(argVal('--port') || process.env.PORT || runtimeConfig.port || 8787) || 8787;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

let bindHost = String(
  argVal('--host') || process.env.QISHUI_CONSOLE_HOST || (runtimeConfig.remote && runtimeConfig.remote.host) || '127.0.0.1',
).trim() || '127.0.0.1';
let accessToken = String(
  argVal('--token') !== undefined ? argVal('--token')
    : (process.env.QISHUI_CONSOLE_TOKEN !== undefined ? process.env.QISHUI_CONSOLE_TOKEN
      : ((runtimeConfig.remote && runtimeConfig.remote.token) || '')),
).trim();

// 非回环监听且未指定 token → 自动生成一个并持久化
if (!LOOPBACK_HOSTS.has(bindHost) && !accessToken) {
  accessToken = crypto.randomBytes(12).toString('hex');
  console.log('');
  console.log('  [远程访问] 已自动生成访问令牌（远程访问必须携带）：');
  console.log('  token: ' + accessToken);
  console.log('');
}
// 持久化远程配置，方便下次直接启动
try {
  const curRemote = runtimeConfig.remote || {};
  if ((curRemote.host || '127.0.0.1') !== bindHost || (curRemote.token || '') !== accessToken) {
    runtimeConfig = saveConfig({ remote: { host: bindHost, token: accessToken } });
  }
} catch { /* 配置写入失败不阻塞启动 */ }

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      let v = part.slice(i + 1).trim();
      try { v = decodeURIComponent(v); } catch { /* keep raw */ }
      out[k] = v;
    }
  });
  return out;
}
function isLoopbackIp(addr) {
  const a = String(addr || '');
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function hostIsLocal(hostHeader) {
  let h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return true;
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    h = end > 0 ? h.slice(1, end) : h;
  } else if (h.split(':').length === 2) {
    h = h.split(':')[0];
  }
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}
/** 本机直连免令牌：回环地址 + 本机 Host + 无代理转发头（公网隧道/局域网访问会要求令牌） */
function authExempt(req) {
  const fwd = req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.headers['x-forwarded-host'];
  return isLoopbackIp(req.socket.remoteAddress) && !fwd && hostIsLocal(req.headers.host);
}
function hasValidToken(req) {
  if (req.headers['x-auth-token'] && String(req.headers['x-auth-token']) === accessToken) return true;
  if (parseCookies(req.headers.cookie).qs_token === accessToken) return true;
  return false;
}
function lanIps() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const a of ifs[name] || []) {
        if (a.family === 'IPv4' && !a.internal) out.push(a.address);
      }
    }
  } catch { /* ignore */ }
  return out;
}
function buildAccessUrls() {
  const urls = [];
  const add = (base) => {
    const u = accessToken ? `${base}?token=${encodeURIComponent(accessToken)}` : base;
    if (!urls.includes(u)) urls.push(u);
  };
  add(`http://127.0.0.1:${listenPort}/`);
  if (!LOOPBACK_HOSTS.has(bindHost)) {
    for (const ip of lanIps()) add(`http://${ip}:${listenPort}/`);
  }
  return urls;
}

// ------------------------------ 基础 HTTP 工具 ------------------------------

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

function sendTokenPage(res, invalid) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>汽水收益数据池 · 需要访问令牌</title>
<style>body{margin:0;font-family:"Segoe UI","Microsoft YaHei",sans-serif;background:#f2f5f6;color:#0f172a;display:flex;min-height:100vh;align-items:center;justify-content:center}
.b{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:34px 36px;max-width:420px;width:calc(100% - 40px);box-shadow:0 10px 30px -12px rgba(15,23,42,.18)}
h1{font-size:19px;margin:0 0 6px}p{font-size:13px;color:#64748b;line-height:1.7;margin:0 0 18px}
input{width:100%;box-sizing:border-box;font:inherit;font-size:15px;padding:11px 13px;border:1px solid #cbd5e1;border-radius:10px;letter-spacing:.5px}
button{margin-top:12px;width:100%;font:inherit;font-size:14px;font-weight:600;padding:11px;border:0;border-radius:10px;background:linear-gradient(135deg,#0d9488,#14b8a6);color:#fff;cursor:pointer}
.err{color:#dc2626;font-size:12.5px;margin-top:10px}.tip{margin-top:16px;font-size:12px;color:#94a3b8;line-height:1.6}</style></head>
<body><form class="b" method="GET" action="/"><h1>汽水收益数据池 · 控制台</h1>
<p>此控制台已开启远程访问保护。请输入管理员提供的<strong>访问令牌</strong>（在控制台所在电脑运行服务时控制台/配置文件中显示，形如 24 位十六进制字符串）。</p>
<input type="password" name="token" placeholder="粘贴访问令牌" autofocus autocomplete="off">
<button type="submit">进入控制台</button>
${invalid ? '<div class="err">令牌不正确，请检查后重试。</div>' : ''}
<div class="tip">令牌验证成功后会记住 30 天，无需重复输入。本机（127.0.0.1）访问无需令牌。</div></form></body></html>`;
  res.writeHead(invalid ? 401 : 200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(html),
  });
  res.end(html);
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
    remote: {
      host: bindHost,
      tokenRequired: !!accessToken,
      urls: buildAccessUrls(),
    },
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

// ------------------------------ 登录态（插件同步 / 状态 / 拉起登录窗口） ------------------------------

function wbRoot() {
  return String((runtimeConfig.workbench && runtimeConfig.workbench.dir) || '').trim();
}

/** 浏览器插件把登录 Cookie 同步到控制台：写入工作台的 Cookie 缓存，供采集桥接直接使用（无需 CDP 浏览器） */
function apiLoginSession(body) {
  let ck = typeof body.cookie === 'string' ? body.cookie.trim() : '';
  if (!ck && Array.isArray(body.cookies)) {
    ck = body.cookies
      .filter((c) => c && c.name && c.value !== undefined && c.value !== null)
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');
  }
  if (!ck) throw new HttpError(400, '缺少 cookie（需要字符串 cookie 或 cookies 数组）');
  if (ck.length > 200000) throw new HttpError(400, 'cookie 过大');
  if (!/(^|;\s*)(sessionid|sessionid_ss|sid_tt)=/.test(ck)) {
    throw new HttpError(400, 'Cookie 中未发现登录态字段（sessionid / sid_tt），可能尚未登录成功');
  }
  const wb = wbRoot();
  if (!wb || !fs.existsSync(wb)) throw new HttpError(400, '未配置工作台目录（或目录不存在），无法写入登录态缓存');
  let uid = '';
  const m = ck.match(/(?:^|;\s*)uid_tt=([^;]+)/);
  if (m) {
    try { uid = decodeURIComponent(m[1]); } catch { uid = m[1]; }
  }
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    ck,
    ts: now,
    port: 9222,
    at: new Date().toLocaleString('zh-CN', { hour12: false }),
    source: 'browser-extension',
  };
  const text = JSON.stringify(payload);
  fs.writeFileSync(path.join(wb, '_cookie_cache.json'), text, 'utf8');
  fs.writeFileSync(path.join(wb, '_cookie_cache_9222.json'), text, 'utf8');
  try { fs.rmSync(runtimeConfig.cacheFile + '.last_failure.json', { force: true }); } catch { /* ignore */ }
  appendRun({
    type: 'login',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 0,
    ok: true,
    message: '登录态已同步（浏览器插件）' + (uid ? '，uid ' + uid.slice(0, 8) + '…' : ''),
  });
  return {
    ok: true,
    uid,
    cookieLength: ck.length,
    message: '登录态已同步到控制台（有效期最长 6 小时；采集前请勿重启工作台缓存）',
  };
}

let lastProbe = { at: 0, value: null };

async function probeLoginViaPython() {
  const wb = wbRoot();
  if (!wb || !fs.existsSync(wb)) return { available: false, online: false, login: null, uid: '' };
  if (Date.now() - lastProbe.at < 8000 && lastProbe.value) return lastProbe.value;
  const py = (runtimeConfig.workbench && runtimeConfig.workbench.python) || 'python';
  const code = 'from qishui_core import auth; import json; print(json.dumps(auth.probe(9222), ensure_ascii=False))';
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
  const extra = String((runtimeConfig.workbench && runtimeConfig.workbench.pythonPath) || '').trim();
  if (extra) env.PYTHONPATH = extra + (env.PYTHONPATH ? ';' + env.PYTHONPATH : '');
  const out = await new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const child = spawn(py, ['-c', code], { cwd: wb, env, windowsHide: true });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(''); }, 6000);
      child.stdout.on('data', (d) => { buf += d.toString('utf8'); });
      child.stderr.on('data', () => {});
      child.on('error', () => { clearTimeout(timer); finish(''); });
      child.on('close', () => { clearTimeout(timer); finish(buf); });
    } catch { finish(''); }
  });
  let parsed = {};
  try {
    const lines = out.trim().split(/\r?\n/);
    parsed = JSON.parse(lines[lines.length - 1] || '{}');
  } catch { parsed = {}; }
  const value = {
    available: true,
    online: parsed.online === true,
    login: parsed.login === true,
    uid: parsed.uid || '',
    error: parsed.err || '',
  };
  lastProbe = { at: Date.now(), value };
  return value;
}

async function apiLoginStatus() {
  const wb = wbRoot();
  let cdpOnline = false;
  try {
    const r = await fetch('http://127.0.0.1:9222/json/version', { signal: AbortSignal.timeout(1500) });
    cdpOnline = r.ok;
  } catch { cdpOnline = false; }

  let cache = null;
  try {
    const f = path.join(wb, '_cookie_cache.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const ageSec = Math.max(0, Math.floor(Date.now() / 1000 - Number(j.ts || 0)));
    if (ageSec < 6 * 3600 && j.ck) {
      const m = String(j.ck).match(/(?:^|;\s*)uid_tt=([^;]+)/);
      let uid = m ? m[1] : '';
      try { uid = decodeURIComponent(uid); } catch { /* ignore */ }
      cache = { fresh: true, ageSec, uid, source: j.source || '' };
    }
  } catch { cache = null; }

  let probe = { available: false, online: cdpOnline, login: null, uid: '' };
  if (cdpOnline) {
    probe = await probeLoginViaPython();
  }
  let uid = '';
  if (probe.uid) uid = probe.uid;
  else if (cache && cache.uid) uid = cache.uid;
  return {
    ok: true,
    cdpOnline,
    login: probe.login,
    probeAvailable: probe.available !== false,
    uid,
    cache,
    workbenchConfigured: !!wb,
  };
}

function apiLoginLaunch() {
  const script = path.join(APP_DIR, 'scripts', 'open_login.ps1');
  if (!fs.existsSync(script)) throw new HttpError(500, '缺少登录窗口脚本 app/scripts/open_login.ps1');
  try {
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
    appendRun({
      type: 'login',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 0,
      ok: true,
      message: '已请求在控制台所在电脑打开 Edge 登录窗口（CDP 9222）',
    });
    return { ok: true, message: '已在控制台所在电脑打开登录窗口（请在该窗口扫码）' };
  } catch (e) {
    throw new HttpError(500, `无法启动登录窗口：${e.message}`);
  }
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

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '127.0.0.1';
    const url = new URL(req.url || '/', `http://${host}`);
    const p = url.pathname;
    const qToken = url.searchParams.get('token');

    // ---- 访问控制（仅当配置了访问令牌） ----
    if (accessToken) {
      // 带令牌的页面 GET：种 Cookie 后 302 到无令牌地址
      if (req.method === 'GET' && !p.startsWith('/api/') && qToken === accessToken) {
        const clean = new URL(url);
        clean.searchParams.delete('token');
        res.writeHead(302, {
          'Set-Cookie': `qs_token=${encodeURIComponent(accessToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
          Location: clean.pathname + (clean.search || ''),
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      const tokenOk = authExempt(req) || hasValidToken(req) || qToken === accessToken;
      if (!tokenOk) {
        if (p.startsWith('/api/')) {
          if (req.method === 'OPTIONS') {
            res.writeHead(204, {
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Allow-Headers': 'Content-Type, X-Auth-Token',
              'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            });
            res.end();
            return;
          }
          json(res, 401, { ok: false, error: '需要访问令牌：远程访问请在 URL 中带 ?token=…，或请求头带 X-Auth-Token' });
          return;
        }
        if (p === '/' || p === '/index.html') {
          sendTokenPage(res, qToken !== null);
          return;
        }
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('需要访问令牌');
        return;
      }
    }

    if (p.startsWith('/api/')) {
      // CORS（供浏览器插件等跨域调用）
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Auth-Token');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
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
      if (p === '/api/login/session' && req.method === 'POST') {
        const b = await readJson(req);
        return json(res, 200, apiLoginSession(b || {}));
      }
      if (p === '/api/login/status' && req.method === 'GET') return json(res, 200, await apiLoginStatus());
      if (p === '/api/login/launch' && req.method === 'POST') {
        await readBody(req).catch(() => {});
        return json(res, 200, apiLoginLaunch());
      }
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

server.listen(listenPort, bindHost, () => {
  const localUrl = `http://127.0.0.1:${listenPort}/`;
  const urls = buildAccessUrls();
  console.log('');
  console.log('  ┌──────────────────────────────────────────────────────┐');
  console.log('  │   汽水音乐收益数据池 · 控制台                        │');
  console.log('  └──────────────────────────────────────────────────────┘');
  console.log(`  本机地址 : ${localUrl}`);
  if (!LOOPBACK_HOSTS.has(bindHost)) {
    for (const u of urls) {
      if (u.startsWith('http://127.0.0.1')) continue;
      console.log(`  远程地址 : ${u}`);
    }
    console.log(`  监听地址 : ${bindHost}:${listenPort}（远程访问需要访问令牌）`);
    if (accessToken) console.log(`  访问令牌 : ${accessToken}`);
  } else {
    console.log(`  监听地址 : 127.0.0.1:${listenPort}（仅本机可访问；要开放局域网/远程请加 --host 0.0.0.0）`);
  }
  console.log(`  Node     : ${process.version}`);
  console.log(`  配置文件 : ${path.join(DATA_DIR, 'app-config.json')}`);
  console.log('  按 Ctrl+C 停止服务');
  console.log('');
  if (wantOpen) openBrowser(localUrl);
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
