// 采集运行器 + 运行日志读写。采集通过桥接脚本 scripts/dump_cache.py 调用工作台插件（真实登录会话）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR, DATA_DIR, RUNS_FILE } from './config.mjs';
import { buildSummary } from './summary.mjs';

export function newRunId() {
  return 'r_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function appendRun(entry) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const line = JSON.stringify({ ...entry, id: entry.id || newRunId() }) + '\n';
    fs.appendFileSync(RUNS_FILE, line, 'utf8');
  } catch {
    /* 日志写入失败不影响主流程 */
  }
}

export function readRuns(limit = 50) {
  try {
    if (!fs.existsSync(RUNS_FILE)) return [];
    const lines = fs.readFileSync(RUNS_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      try {
        out.push(JSON.parse(lines[i]));
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readCacheFile(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data;
  } catch {
    return null;
  }
}

const COLLECT_TIMEOUT_MS = 180000;

/** 运行采集桥接脚本；成功返回 {ok:true, summary, output, durationMs}，失败返回 {ok:false, error, output}。 */
export function collect(config) {
  return new Promise((resolve) => {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const runId = newRunId();
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      const durationMs = Date.now() - startedMs;
      const summary = result.ok ? result.summary : undefined;
      appendRun({
        id: runId,
        type: 'collect',
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs,
        ok: !!result.ok,
        message: result.ok
          ? `采集成功：累计收益 ${summary && summary.settlement ? (summary.settlement.cumulativeIncome ?? '—') : '—'}，${summary ? summary.months.length : 0} 个月明细`
          : (result.error || '采集失败'),
      });
      resolve({ ...result, durationMs, runId });
    };

    const wb = String(config.workbench?.dir || '').trim();
    if (!wb) {
      return finish({ ok: false, exitCode: null, error: '未配置工作台源码目录，请到「设置」填写「汽水音乐发布工作台」源码目录', output: '' });
    }
    if (!fs.existsSync(wb)) {
      return finish({ ok: false, exitCode: null, error: `工作台源码目录不存在：${wb}（请到「设置」修改）`, output: '' });
    }
    const script = path.join(APP_DIR, 'scripts', 'dump_cache.py');
    if (!fs.existsSync(script)) {
      return finish({ ok: false, exitCode: null, error: `缺少采集桥接脚本：${script}`, output: '' });
    }

    const outFile = config.cacheFile;
    const py = config.workbench.python || 'python';
    const args = [script, '--out', outFile];
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    const extraPath = String(config.workbench.pythonPath || '').trim();
    if (extraPath) env.PYTHONPATH = extraPath + (env.PYTHONPATH ? ';' + env.PYTHONPATH : '');

    let child;
    try {
      child = spawn(py, args, { cwd: wb, env, windowsHide: true });
    } catch (e) {
      return finish({ ok: false, exitCode: null, error: `无法启动 Python：${e.message}`, output: '' });
    }

    let output = '';
    const push = (chunk) => {
      output += chunk.toString('utf8');
      if (output.length > 200000) output = output.slice(-200000);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);

    const timer = setTimeout(() => {
      push('\n[采集超时（180 秒），已终止]');
      try { child.kill(); } catch { /* ignore */ }
    }, COLLECT_TIMEOUT_MS);

    let spawnError = null;
    child.on('error', (err) => {
      spawnError = err;
      push(`\n[无法启动 Python 进程: ${err.message}]`);
      clearTimeout(timer);
      finish({
        ok: false,
        exitCode: null,
        error: `无法启动 Python 命令「${py}」：${err.message}。请在「设置」中填写正确的 Python 可执行文件路径（例如工作台自带的 python.exe）`,
        output,
      });
    });

    child.on('close', (code) => {
      if (spawnError) return;
      clearTimeout(timer);
      if (code === 0) {
        const data = readCacheFile(outFile);
        if (!data) {
          return finish({ ok: false, exitCode: code, error: `采集命令已成功，但读取缓存文件失败：${outFile}（请检查输出文件路径）`, output });
        }
        if (data.ok === false) {
          const errs = Array.isArray(data.errors) && data.errors.length ? `（失败接口：${data.errors.join(', ')}）` : '';
          return finish({ ok: false, exitCode: code, error: `工作台返回 ok=false${errs}：请检查登录态 / 浏览器会话`, output, summary: buildSummary(data) });
        }
        return finish({ ok: true, exitCode: code, output, summary: buildSummary(data) });
      }
      // 读取失败详情（dump_cache.py 失败时写入 <out>.last_failure.json）
      const failed = readCacheFile(outFile + '.last_failure.json');
      const errs = failed && Array.isArray(failed.errors) ? failed.errors : [];
      const loginErr = errs.find((e) => /login|登录/i.test(String(e)));
      let error;
      if (loginErr) {
        error = `采集失败：登录态已失效（${loginErr}）。请在 Edge 登录窗口重新扫码登录（运行 app\\scripts\\open_login.ps1），然后重试`;
      } else if (code === 1) {
        error = '采集失败：请确认工作台已登录你的音乐人账号、浏览器会话可用；或查看下方输出日志';
      } else {
        error = `采集失败：Python 退出码 ${code}`;
      }
      return finish({ ok: false, exitCode: code, error, output });
    });
  });
}
