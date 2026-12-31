// 进阶冒烟测试：采集失败路径 / mTLS 校验 / 定时任务触发。需要服务已启动。
// 会临时修改配置并在结束时恢复；会清理 scheduler-state.json。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_FILE = path.resolve(__dirname, '..', '..', 'data', 'scheduler-state.json');

let pass = 0;
let fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(p) { const r = await fetch(BASE + p); return { status: r.status, json: await r.json().catch(() => null) }; }
async function post(p, body) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
function pad2(n) { return String(n).padStart(2, '0'); }

const orig = (await get('/api/config')).json.config;

try {
  // 1) 采集：工作台目录不存在
  await post('/api/config', { workbench: { dir: 'D:\\definitely-not-exist-xyz', python: 'python' } });
  {
    const { json } = await post('/api/collect', {});
    check('采集：目录不存在 → 友好错误', json && json.ok === false && /工作台源码目录不存在/.test(json.error || ''), JSON.stringify(json && json.error));
  }

  // 2) 采集：Python 命令不存在
  await post('/api/config', { workbench: { dir: 'D:\\git', python: 'no-such-python-xyz' } });
  {
    const { json } = await post('/api/collect', {});
    check('采集：Python 不存在 → 友好错误', json && json.ok === false && /无法启动 Python/.test(json.error || ''), JSON.stringify(json && json.error));
  }

  // 3) mTLS：启用但证书缺失
  await post('/api/config', { db: { ssl: { enabled: true, ca: 'D:\\nope-ca.crt' } } });
  {
    const { json } = await post('/api/db/test', {});
    check('mTLS：证书缺失 → 提示证书文件不存在', json && json.ok === false && /证书文件不存在/.test(json.error || ''), JSON.stringify(json && json.error));
  }
  await post('/api/config', { db: { ssl: { enabled: false } } });

  // 4) 定时任务：设置到当前/下一分钟，等待自动触发一次
  const now = new Date();
  const target = new Date(now.getTime() + (now.getSeconds() > 35 ? 60000 : 0));
  const hhmm = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  try { fs.rmSync(STATE_FILE, { force: true }); } catch { /* ignore */ }
  await post('/api/config', {
    workbench: { dir: 'D:\\git', python: 'no-such-python-xyz' },
    schedule: { enabled: true, time: hhmm },
  });
  console.log(`    （定时任务目标时间 ${hhmm}，等待触发…）`);
  let auto = null;
  for (let i = 0; i < 50; i++) {
    await sleep(2000);
    const { json } = await get('/api/runs');
    auto = (json.runs || []).find((r) => r.type === 'auto' && /定时任务/.test(r.message || ''));
    if (auto) break;
  }
  check('定时任务到点触发并记录', !!auto, '未在 100s 内观察到 auto 运行记录');
  if (auto) {
    check('自动任务失败时 ok=false 且说明原因', auto.ok === false && /采集失败/.test(auto.message || ''), auto.message);
  }
} finally {
  // 恢复原始配置
  await post('/api/config', {
    workbench: orig.workbench,
    cacheFile: orig.cacheFile,
    accountId: orig.accountId,
    db: orig.db,
    schedule: orig.schedule,
  });
  try { fs.rmSync(STATE_FILE, { force: true }); } catch { /* ignore */ }
}

{
  const back = (await get('/api/config')).json.config;
  const same = back.workbench.dir === orig.workbench.dir
    && back.workbench.python === orig.workbench.python
    && back.schedule.enabled === orig.schedule.enabled
    && back.schedule.time === orig.schedule.time
    && back.db.ssl.enabled === orig.db.ssl.enabled
    && back.db.host === orig.db.host
    && back.db.engine === orig.db.engine;
  check('配置已恢复原样', same, JSON.stringify({ workbench: back.workbench, schedule: back.schedule }));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
