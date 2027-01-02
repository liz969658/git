// 配置管理：默认值、读写、类型清洗。配置文件位于 data/app-config.json（data/ 已 gitignore，含密码不入库）
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const APP_DIR = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(APP_DIR, '..');
export const DATA_DIR = path.join(REPO_ROOT, 'data');
export const CONFIG_FILE = path.join(DATA_DIR, 'app-config.json');
export const RUNS_FILE = path.join(DATA_DIR, 'runs.jsonl');
export const SCHEDULE_STATE_FILE = path.join(DATA_DIR, 'scheduler-state.json');
export const SAMPLE_FILE = path.join(APP_DIR, 'sample_cache.json');
export const CERTS_DIR = path.join(REPO_ROOT, 'certs');

export const ENGINES = {
  postgresql: { label: 'PostgreSQL', driver: 'pg', defaultPort: 5432 },
  mysql: { label: 'MySQL', driver: 'mysql2', defaultPort: 3306 },
  tidb: { label: 'TiDB', driver: 'mysql2', defaultPort: 4000 },
  starrocks: { label: 'StarRocks', driver: 'mysql2', defaultPort: 9030 },
  clickhouse: { label: 'ClickHouse', driver: 'http', defaultPort: 8123 },
};

export function defaultConfig() {
  return {
    port: 8787,
    workbench: { dir: '', python: 'python', pythonPath: 'core;plugins/revenue' },
    cacheFile: path.join(DATA_DIR, 'revenue_cache.json'),
    accountId: 1,
    db: {
      engine: 'postgresql',
      host: '127.0.0.1',
      port: 5432,
      user: '',
      password: '',
      database: 'qishui_pool',
      ssl: {
        enabled: false,
        ca: path.join(CERTS_DIR, 'ca.crt'),
        cert: path.join(CERTS_DIR, 'client.crt'),
        key: path.join(CERTS_DIR, 'client.key'),
        rejectUnauthorized: true,
      },
    },
    schedule: { enabled: false, time: '09:00' },
    // 远程访问：host 非 127.0.0.1 时需配置 token（服务启动时若未设置会自动生成并写回）
    remote: { host: '127.0.0.1', token: '' },
  };
}

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toInt(v, d) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
}

function mergeDeep(base, patch) {
  const out = Array.isArray(base) ? [...base] : isObj(base) ? { ...base } : base;
  if (!isObj(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isObj(v) && isObj(out[k])) out[k] = mergeDeep(out[k], v);
    else if (Array.isArray(v)) out[k] = [...v];
    else out[k] = v;
  }
  return out;
}

function sanitize(cfg) {
  const c = mergeDeep(defaultConfig(), cfg);
  c.port = toInt(c.port, 8787);
  c.accountId = toInt(c.accountId, 1);
  c.db.engine = ENGINES[c.db.engine] ? c.db.engine : 'postgresql';
  c.db.port = toInt(c.db.port, ENGINES[c.db.engine].defaultPort);
  c.db.ssl.enabled = !!c.db.ssl.enabled;
  c.db.ssl.rejectUnauthorized = c.db.ssl.rejectUnauthorized !== false;
  c.schedule.enabled = !!c.schedule.enabled;
  if (!/^\d{2}:\d{2}$/.test(String(c.schedule.time || ''))) c.schedule.time = '09:00';
  for (const k of ['host', 'user', 'password', 'database']) {
    c.db[k] = c.db[k] === undefined || c.db[k] === null ? '' : String(c.db[k]);
  }
  c.db.port = toInt(c.db.port, ENGINES[c.db.engine].defaultPort);
  c.workbench.dir = String(c.workbench.dir || '').trim();
  c.workbench.python = String(c.workbench.python || 'python').trim() || 'python';
  c.workbench.pythonPath = String(c.workbench.pythonPath ?? 'core;plugins/revenue');
  c.cacheFile = String(c.cacheFile || '').trim() || path.join(DATA_DIR, 'revenue_cache.json');
  c.remote = c.remote && typeof c.remote === 'object' ? c.remote : {};
  c.remote.host = String(c.remote.host || '127.0.0.1').trim() || '127.0.0.1';
  c.remote.token = String(c.remote.token || '').trim();
  return c;
}

export function loadConfig() {
  ensureDataDir();
  let raw = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    raw = {};
  }
  return sanitize(raw);
}

export function saveConfig(patch) {
  const cfg = sanitize(mergeDeep(loadConfig(), patch || {}));
  ensureDataDir();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}
