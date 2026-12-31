// 应用内定时任务：到设定时间自动执行「采集 → 入库」（应用需保持运行）。
import fs from 'node:fs';
import { loadConfig, SCHEDULE_STATE_FILE, DATA_DIR } from './config.mjs';
import { collect, appendRun, readCacheFile, newRunId } from './runner.mjs';
import { ingest, friendlyError } from './db.mjs';

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(SCHEDULE_STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(s) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SCHEDULE_STATE_FILE, JSON.stringify(s), 'utf8');
  } catch {
    /* ignore */
  }
}

export function startScheduler(busy) {
  let timer = null;
  let autoRunning = false;

  async function tick() {
    if (autoRunning) return;
    const cfg = loadConfig();
    const sch = cfg.schedule || {};
    if (!sch.enabled) return;
    const now = new Date();
    const hhmm = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    if (hhmm !== sch.time) return;
    const today = localDate(now);
    const state = readState();
    if (state.lastAutoDate === today) return; // 今天已跑过
    if (busy.collect || busy.ingest) return; // 用户操作进行中，下个 tick 再试

    autoRunning = true;
    const startedAt = new Date();
    const runId = newRunId();
    const parts = [];
    let ok = true;
    writeState({ lastAutoDate: today, startedAt: startedAt.toISOString() });

    try {
      if (cfg.workbench && cfg.workbench.dir) {
        busy.collect = true;
        try {
          const r = await collect(cfg);
          ok = ok && r.ok;
          parts.push(r.ok ? '采集成功' : `采集失败：${r.error}`);
        } finally {
          busy.collect = false;
        }
      } else {
        parts.push('未配置工作台，跳过采集');
      }

      if (ok && cfg.db && cfg.db.host) {
        const data = readCacheFile(cfg.cacheFile);
        if (!data) {
          ok = false;
          parts.push('缓存文件不存在，跳过入库');
        } else {
          busy.ingest = true;
          try {
            const r = await ingest(cfg, data, {});
            ok = ok && r.ok;
            parts.push(`入库 ${r.totalRows} 行`);
          } finally {
            busy.ingest = false;
          }
        }
      } else if (!cfg.db || !cfg.db.host) {
        parts.push('未配置数据库，跳过入库');
      }
    } catch (e) {
      ok = false;
      parts.push('异常：' + friendlyError(e));
    }

    appendRun({
      id: runId,
      type: 'auto',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt.getTime(),
      ok,
      message: '定时任务：' + parts.join('；'),
    });
    autoRunning = false;
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => {
        tick().catch(() => {});
      }, 20000);
      tick().catch(() => {});
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
