// UI 端到端测试（可选）：用无头 Edge/Chrome（CDP）驱动真实浏览器，验证页面交互。
// 运行前先启动控制台服务：node server.mjs
//   node app/tests/ui-e2e.mjs
// 可通过环境变量 BASE / CDP_PORT / BROWSER_PATH 覆盖默认值。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_FILE = path.resolve(__dirname, '..', 'sample_cache.json');
const CDP_PORT = Number(process.env.CDP_PORT || 9333);
const candidates = [
  process.env.BROWSER_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const browserPath = candidates.find((p) => fs.existsSync(p));

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!browserPath) {
  console.error('未找到 Edge/Chrome，可设置环境变量 BROWSER_PATH 指向浏览器可执行文件');
  process.exit(2);
}

// 准备：备份用户真实缓存，并导入示例数据供看板/入库断言使用（结束时恢复）
let cachePath = null;
let originalCache = null;
try {
  const cfg = await (await fetch(BASE + '/api/config')).json();
  cachePath = cfg && cfg.config && cfg.config.cacheFile;
  if (cachePath) { try { originalCache = fs.readFileSync(cachePath, 'utf8'); } catch { originalCache = null; } }
  const sampleRawInit = fs.readFileSync(SAMPLE_FILE, 'utf8');
  const cr = await fetch(BASE + '/api/cache', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ raw: sampleRawInit }),
  });
  if (!cr.ok) throw new Error('导入示例缓存失败 HTTP ' + cr.status);
} catch (e) {
  console.error('准备示例数据失败：' + e.message + '（请确认控制台服务已启动）');
  process.exit(2);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-ui-'));
const child = spawn(browserPath, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`,
  '--window-size=1440,1000', '--remote-allow-origins=*', 'about:blank',
], { stdio: 'ignore', windowsHide: true });

let ws = null;
try {
  // 1) 等待浏览器 CDP 就绪
  let target = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 20000 && !target) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json`);
      const list = await res.json();
      target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    } catch { /* 还没起来 */ }
    if (!target) await sleep(250);
  }
  if (!target) throw new Error('浏览器远程调试端口未就绪');

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket 连接失败')), { once: true });
  });

  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message));
      else resolve(m.result);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params && m.params.exceptionDetails;
      pageErrors.push((d && (d.exception && d.exception.description || d.text)) || 'exception');
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evalJs(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r && r.exceptionDetails) {
      throw new Error('页面 JS 异常：' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    }
    return r && r.result ? r.result.value : undefined;
  }
  async function waitFor(desc, fn, timeout = 10000) {
    const start = Date.now();
    let last;
    while (Date.now() - start < timeout) {
      try { last = await fn(); if (last) return last; } catch { /* 继续等 */ }
      await sleep(150);
    }
    throw new Error(`等待超时：${desc}`);
  }

  await send('Runtime.enable');
  await send('Page.enable');

  // 2) 打开首页
  await send('Page.navigate', { url: `${BASE}/#/dashboard` });
  await waitFor('页面标题就绪', async () => (await evalJs('document.readyState')) === 'complete');
  await waitFor('看板加载完成', async () => await evalJs("!!document.querySelector('#dashBody') && !document.querySelector('#dashBody').classList.contains('hidden')"));
  check('仪表盘可见且渲染 KPI', (await evalJs("document.querySelector('#kpiGrid').innerText.includes('累计收益')")) === true);
  check('KPI 显示累计收益金额', (await evalJs("document.querySelector('#kpiGrid').innerText.includes('¥128,450.60')")) === true);
  check('柱状图 canvas 有尺寸', (await evalJs("(() => { const c = document.querySelector('#chartBars'); return c.width > 100 && c.height > 100; })()")) === true);
  check('环形图 canvas 有尺寸', (await evalJs("(() => { const c = document.querySelector('#chartRevenueDonut'); return c.width > 50 && c.height > 50; })()")) === true);
  check('图例包含 版税/签约激励', (await evalJs("document.querySelector('#revenueLegend').innerText.includes('版税') && document.querySelector('#revenueLegend').innerText.includes('签约激励')")) === true);

  // 3) 导航到「数据采集」并点击采集（未配置工作台→友好失败；已登录→成功，两种结果都接受）
  await evalJs("document.querySelector('.nav-item[data-route=\"collect\"]').click()");
  await waitFor('采集页显示', async () => await evalJs("!document.querySelector('#page-collect').classList.contains('hidden')"));
  await waitFor('采集配置渲染', async () => await evalJs("document.querySelector('#collectConfig').innerText.includes('Python')"));
  check('采集配置显示工作台信息', (await evalJs("document.querySelector('#collectConfig').innerText.includes('输出文件')")) === true);
  await evalJs("document.querySelector('#btnCollect').click()");
  await waitFor('采集结果出现', async () => await evalJs("!!document.querySelector('#collectResult .banner')"), 30000);
  check('采集操作给出明确结果', (await evalJs("!!document.querySelector('#collectResult .banner')")) === true);
  if (await evalJs("!!document.querySelector('#collectResult .banner-err')")) {
    check('采集失败时展示友好错误', (await evalJs("(document.querySelector('#collectResult').innerText.includes('工作台') || document.querySelector('#collectResult').innerText.includes('登录'))")) === true);
  }
  check('采集按钮恢复可用', (await evalJs("!document.querySelector('#btnCollect').disabled")) === true);
  // 采集若成功会用真实数据覆盖缓存；重新导入示例，保证后续预演断言与示例一致
  if (await evalJs("!!document.querySelector('#collectResult .banner-ok')")) {
    const sampleRawAgain = fs.readFileSync(SAMPLE_FILE, 'utf8');
    await fetch(BASE + '/api/cache', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ raw: sampleRawAgain }),
    });
  }

  // 4) 导航到「数据入库」并点「预演」
  await evalJs("document.querySelector('.nav-item[data-route=\"ingest\"]').click()");
  await waitFor('入库页显示', async () => await evalJs("!document.querySelector('#page-ingest').classList.contains('hidden')"));
  await waitFor('入库配置渲染', async () => await evalJs("document.querySelector('#ingestConfig').innerText.includes('PostgreSQL')"));
  await evalJs("document.querySelector('#btnDryRun').click()");
  await waitFor('预演结果出现', async () => await evalJs("!!document.querySelector('#ingestResult .banner-ok')"), 15000);
  const dryText = await evalJs("document.querySelector('#ingestResult').innerText");
  check('预演结果显示 212 行', dryText.includes('212'), dryText.slice(0, 80));
  check('预演结果包含 6 张表', dryText.includes('fact_settlement_overview') && dryText.includes('fact_cash_income_daily'));

  // 5) 测试连接（已配置可连通→成功；未配置/连不上→友好失败，两种都接受）
  await evalJs("document.querySelector('#btnDbTest').click()");
  await waitFor('连接测试结果出现', async () => await evalJs("!!document.querySelector('#ingestResult .banner')"), 20000);
  check('数据库连接测试给出明确结果', (await evalJs("!!document.querySelector('#ingestResult .banner')")) === true);

  // 6) 设置页：引擎切换自动改端口、mTLS 显隐、保存
  await evalJs("document.querySelector('.nav-item[data-route=\"settings\"]').click()");
  await waitFor('设置页显示', async () => await evalJs("!document.querySelector('#page-settings').classList.contains('hidden')"));
  await waitFor('设置表单已填充', async () => await evalJs("document.querySelector('#dbHost').value === '127.0.0.1'"));
  check('设置页端口默认 5432', (await evalJs("document.querySelector('#dbPort').value")) === '5432');
  const origSsl = await evalJs("document.querySelector('#dbSslEnabled').checked");
  await evalJs("(() => { const s = document.querySelector('#dbEngine'); s.value = 'clickhouse'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  check('切到 ClickHouse 端口自动变 8123', (await evalJs("document.querySelector('#dbPort').value")) === '8123');
  await evalJs("(() => { const s = document.querySelector('#dbEngine'); s.value = 'postgresql'; s.dispatchEvent(new Event('change', { bubbles: true })); })()");
  check('切回 PostgreSQL 端口恢复 5432', (await evalJs("document.querySelector('#dbPort').value")) === '5432');
  await evalJs("(() => { const c = document.querySelector('#dbSslEnabled'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()");
  check('勾选 mTLS 后显示证书路径字段', (await evalJs("!document.querySelector('#sslFields').classList.contains('hidden')")) === true);
  await evalJs("(() => { const c = document.querySelector('#dbSslEnabled'); c.checked = false; c.dispatchEvent(new Event('change', { bubbles: true })); })()");
  check('取消 mTLS 后隐藏证书字段', (await evalJs("document.querySelector('#sslFields').classList.contains('hidden')")) === true);
  // 恢复原 mTLS 开关状态再保存（避免把用户真实的 mTLS 配置改成关闭）
  if (origSsl) {
    await evalJs("(() => { const c = document.querySelector('#dbSslEnabled'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); })()");
  }
  await evalJs("document.querySelector('#btnSaveSettings').click()");
  await waitFor('保存成功 toast', async () => await evalJs("document.querySelector('#toasts').innerText.includes('设置已保存')"), 10000);
  check('保存设置成功提示', true);

  // 7) 日志页有记录
  await evalJs("document.querySelector('.nav-item[data-route=\"logs\"]').click()");
  await waitFor('日志表格渲染', async () => await evalJs("!!document.querySelector('.logs-table tbody tr')"));
  check('运行日志有记录且含采集/入库', (await evalJs("(() => { const t = document.querySelector('.logs-table').innerText; return t.includes('采集') && t.includes('入库'); })()")) === true);

  // 8) 示例数据模式与退出
  await evalJs("location.hash = '#/dashboard?sample=1'");
  await waitFor('示例横幅出现', async () => await evalJs("document.querySelector('#dashBanner').innerText.includes('示例数据')"), 10000);
  check('示例模式显示横幅与顶部徽标', (await evalJs("!document.querySelector('#topSampleBadge').classList.contains('hidden')")) === true);
  await evalJs("document.querySelector('#btnExitSample').click()");
  await waitFor('退出示例后横幅消失', async () => await evalJs("!document.querySelector('#dashBanner').innerText.includes('示例数据')"), 10000);
  check('退出示例后回到真实数据', (await evalJs("document.querySelector('#dashBanner').innerText.includes('示例数据')")) === false);

  // 9) 页面无未捕获异常
  check('无页面未捕获异常', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
} catch (e) {
  fail += 1;
  console.error('  ✗ 测试执行中断：', e.message);
} finally {
  try { if (ws) ws.close(); } catch { /* ignore */ }
  try { child.kill(); } catch { /* ignore */ }
  await sleep(300);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  // 恢复用户真实缓存
  try {
    if (cachePath) {
      if (originalCache === null) fs.rmSync(cachePath, { force: true });
      else fs.writeFileSync(cachePath, originalCache, 'utf8');
    }
  } catch { /* ignore */ }
}

console.log(`\nUI 结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
