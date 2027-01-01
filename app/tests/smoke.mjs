// 冒烟测试：先启动控制台服务（node server.mjs），再运行本脚本。
//   node app/tests/smoke.mjs          （默认 http://127.0.0.1:8787）
//   BASE=http://127.0.0.1:8790 node app/tests/smoke.mjs
// 注意：测试会临时把示例数据写入缓存，结束时会恢复测试前的缓存与运行日志（不会覆盖真实数据）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_FILE = path.resolve(__dirname, '..', 'sample_cache.json');

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

async function get(p) {
  const r = await fetch(BASE + p);
  let j = null;
  try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, json: j };
}
async function post(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  let j = null;
  try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, json: j };
}

console.log(`BASE = ${BASE}\n`);

// 备份当前用户缓存与运行日志：测试结束时会恢复，避免测试数据覆盖真实收益数据
const cfgRes = await get('/api/config');
const cacheFile = cfgRes.json && cfgRes.json.config && cfgRes.json.config.cacheFile;
const runsFile = cacheFile ? path.join(path.dirname(cacheFile), 'runs.jsonl') : null;
let originalCache = null;
let originalRuns = null;
try { originalCache = fs.readFileSync(cacheFile, 'utf8'); } catch { originalCache = null; }
try { originalRuns = fs.readFileSync(runsFile, 'utf8'); } catch { originalRuns = null; }
async function restoreUserData() {
  try {
    if (originalCache === null) fs.rmSync(cacheFile, { force: true });
    else fs.writeFileSync(cacheFile, originalCache, 'utf8');
    fs.rmSync(cacheFile + '.last_failure.json', { force: true });
  } catch (e) { console.log('  ! 恢复缓存失败：' + e.message); }
  try {
    if (runsFile) {
      if (originalRuns === null) fs.rmSync(runsFile, { force: true });
      else fs.writeFileSync(runsFile, originalRuns, 'utf8');
    }
  } catch (e) { console.log('  ! 恢复日志失败：' + e.message); }
}

// 1. 静态资源
{
  const r = await fetch(BASE + '/');
  const html = await r.text();
  check('GET / 返回页面', r.status === 200 && /<html/i.test(html), `status=${r.status}`);
  const js = await fetch(BASE + '/app.js');
  check('GET /app.js 可访问', js.status === 200, `status=${js.status}`);
  const css = await fetch(BASE + '/style.css');
  check('GET /style.css 可访问', css.status === 200, `status=${css.status}`);
}

// 2. 状态
{
  const { json } = await get('/api/status');
  check('GET /api/status ok', json && json.ok === true);
  check('status.sampleAvailable', json && json.sampleAvailable === true);
  check('status.dbDrivers.pg', json && json.dbDrivers && json.dbDrivers.pg === true);
  check('status.dbDrivers.mysql2', json && json.dbDrivers && json.dbDrivers.mysql2 === true);
  check('status.running 形状', json && json.running && json.running.collect === false && json.running.ingest === false);
}

// 3. 示例看板
{
  const { json } = await get('/api/dashboard?sample=1');
  check('示例看板 empty=false、sample=true', json && json.empty === false && json.sample === true);
  check('示例 6 个月', json && json.months && json.months.length === 6);
  check('示例月份升序', json && json.months[0].label === '2026-07' && json.months[5].label === '2026-12');
  check('示例 totals.royalty=67242.8', json && json.totals && json.totals.royalty === 67242.8, JSON.stringify(json && json.totals));
  check('示例 totals.signing=8000.6', json && json.totals && json.totals.signing === 8000.6);
  check('示例 totals.total=75243.4', json && json.totals && json.totals.total === 75243.4);
  check('示例 settlement.cumulativeIncome=128450.6', json && json.settlement && json.settlement.cumulativeIncome === 128450.6);
  check('示例 latestMonth=2026-12/15230.8', json && json.latestMonth && json.latestMonth.label === '2026-12' && json.latestMonth.total === 15230.8);
  check('示例 composition 百分比', json && json.composition && json.composition.coldStartPct === 62.6 && json.composition.promotePct === 37.4);
  check('示例 home.fullSongCount=12', json && json.home && json.home.fullSongCount === 12);
  check('示例 traffic.douyinVideoPlays=1842000', json && json.traffic && json.traffic.douyinVideoPlays === 1842000);
}

// 4. 配置
{
  const { json } = await get('/api/config');
  check('GET /api/config 形状', json && json.config && json.config.db && json.config.db.engine === 'postgresql');
  const saved = await post('/api/config', { accountId: 7 });
  check('POST /api/config 保存', saved.json && saved.json.ok === true && saved.json.config.accountId === 7);
  const back = await post('/api/config', { accountId: 1 });
  check('POST /api/config 复原', back.json && back.json.config.accountId === 1);
}

// 5. 入库预演（示例数据）
{
  const { json } = await post('/api/ingest', { dryRun: true, sample: true });
  check('预演 ok', json && json.ok === true && json.dryRun === true);
  check('预演 totalRows=212', json && json.totalRows === 212, `totalRows=${json && json.totalRows}`);
  check('预演 6 张表计数', json && json.counts
    && json.counts.fact_settlement_overview === 1
    && json.counts.fact_cash_income_monthly === 6
    && json.counts.fact_cash_income_daily === 202
    && json.counts.fact_traffic_snapshot === 1
    && json.counts.fact_traffic_composition_snapshot === 1
    && json.counts.fact_home_snapshot === 1, JSON.stringify(json && json.counts));
}

// 6. 导入缓存 JSON
{
  const raw = fs.readFileSync(SAMPLE_FILE, 'utf8');
  const { json } = await post('/api/cache', { raw });
  check('POST /api/cache 导入', json && json.ok === true && json.summary && json.summary.months.length === 6);
  const bad = await post('/api/cache', { raw: '{not json' });
  check('POST /api/cache 非法 JSON 返回 400', bad.status === 400 && bad.json && bad.json.ok === false);
  const bad2 = await post('/api/cache', { raw: '{"foo":1}' });
  check('POST /api/cache 缺字段返回 400', bad2.status === 400 && bad2.json && bad2.json.ok === false);
}

// 7. 真实看板（来自刚导入的缓存）
{
  const { json } = await get('/api/dashboard');
  check('真实看板 empty=false、sample=false', json && json.empty === false && json.sample === false);
  check('真实看板 6 个月合计', json && json.totals && json.totals.total === 75243.4);
  const dry = await post('/api/ingest', { dryRun: true });
  check('真实数据预演 totalRows=212', dry.json && dry.json.ok === true && dry.json.totalRows === 212);
}

// 8. 数据库连接测试：已配置→返回结构化结果（成功或明确失败）；未配置→应友好失败
{
  const st = (await get('/api/status')).json;
  const { json } = await post('/api/db/test', {});
  if (st && st.dbConfigured) {
    check('POST /api/db/test 返回结构化结果', json && (json.ok === true || (typeof json.error === 'string' && json.error.length > 0)), JSON.stringify(json));
    if (json && json.ok) console.log('    数据库连接成功：', json.version || json.message);
    else if (json && json.error) console.log('    连接失败信息：', json.error.slice(0, 110));
  } else {
    check('POST /api/db/test 友好失败', json && json.ok === false && typeof json.error === 'string' && json.error.length > 0, JSON.stringify(json));
    if (json && json.error) console.log('    错误信息示例：', json.error.slice(0, 110));
  }
}

// 9. 入库失败路径：仅在未配置数据库时验证；已配置时跳过（避免把示例数据写进真实库）
{
  const st = (await get('/api/status')).json;
  if (st && st.dbConfigured) {
    console.log('  - 数据库已配置：跳过「入库失败路径」测试（避免把示例数据写入真实库）');
  } else {
    const { status, json } = await post('/api/ingest', { dryRun: false });
    check('POST /api/ingest 失败路径', status === 200 && json && json.ok === false && typeof json.error === 'string', JSON.stringify(json));
  }
}

// 10. 采集：未配置工作台应友好失败；已配置时返回结构化结果（成功或明确失败原因均可）
{
  const st = (await get('/api/status')).json;
  const { json } = await post('/api/collect', {});
  if (st && st.workbenchConfigured) {
    check('POST /api/collect 已配置工作台 → 返回结构化结果', json && (json.ok === true || (typeof json.error === 'string' && json.error.length > 0)), JSON.stringify(json && json.error));
    if (json && json.ok) console.log('    真实采集成功：', JSON.stringify(json.summary && json.summary.totals));
  } else {
    check('POST /api/collect 未配置工作台', json && json.ok === false && /工作台/.test(json.error || ''), JSON.stringify(json));
  }
}

// 11. 运行日志
{
  const { json } = await get('/api/runs');
  check('GET /api/runs 有记录', json && Array.isArray(json.runs) && json.runs.length >= 3, `runs=${json && json.runs && json.runs.length}`);
  check('runs 新到旧且字段齐全', json && json.runs[0] && json.runs[0].type && json.runs[0].startedAt && typeof json.runs[0].ok === 'boolean');
}

// 12. 未知接口
{
  const { status, json } = await get('/api/nope');
  check('未知接口 404', status === 404 && json && json.ok === false);
}

await restoreUserData();
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
