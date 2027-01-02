// 入库层：把 revenue_cache.json 归一化后写入 5 种支持的数据库（PostgreSQL / MySQL / TiDB / StarRocks / ClickHouse）。
// 全部按业务主键幂等 upsert；支持 mTLS 证书（db.ssl.enabled → ca / cert / key）。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { ENGINES } from './config.mjs';

// ------------------------------ 表规格 ------------------------------
const TABLE_SPECS = [
  {
    name: 'fact_settlement_overview',
    cols: ['account_id', 'snapshot_date', 'total_income', 'withdrawable', 'withdrawn', 'last_period_income', 'raw_json'],
    keys: ['account_id', 'snapshot_date'],
    jsonCols: ['raw_json'],
  },
  {
    name: 'fact_cash_income_monthly',
    cols: ['account_id', 'month', 'royalty_income', 'signing_bonus_sum', 'earliest_date', 'latest_date', 'raw_json'],
    keys: ['account_id', 'month'],
    jsonCols: ['raw_json'],
  },
  {
    name: 'fact_cash_income_daily',
    cols: ['account_id', 'income_date', 'income_type', 'source_month', 'amount'],
    keys: ['account_id', 'income_date', 'income_type'],
    jsonCols: [],
  },
  {
    name: 'fact_traffic_snapshot',
    cols: ['account_id', 'snapshot_date', 'luna_collections', 'luna_comments', 'douyin_new_followers', 'douyin_video_plays', 'douyin_video_uses', 'raw_json'],
    keys: ['account_id', 'snapshot_date'],
    jsonCols: ['raw_json'],
  },
  {
    name: 'fact_traffic_composition_snapshot',
    cols: ['account_id', 'snapshot_date', 'cold_start', 'promote_video', 'total', 'cold_start_pct', 'promote_pct', 'raw_json'],
    keys: ['account_id', 'snapshot_date'],
    jsonCols: ['raw_json'],
  },
  {
    name: 'fact_home_snapshot',
    cols: ['account_id', 'snapshot_date', 'cash_income', 'royalty_income', 'luna_popularity', 'aweme_vv', 'full_song_count', 'raw_json'],
    keys: ['account_id', 'snapshot_date'],
    jsonCols: ['raw_json'],
  },
];

export const TABLE_ORDER = TABLE_SPECS.map((s) => s.name);

// ------------------------------ 小工具 ------------------------------
function nb(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function localDate(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function localDateTime(d = new Date()) {
  return `${localDate(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** 把各种日期表示（YYYY-MM-DD / YYYY/M/D / YYYY-MM / YYYYMM(DD) / 秒或毫秒时间戳 / 带时间）统一成 YYYY-MM-DD；无法识别返回 null。 */
function normDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).trim();
  if (/^\d{10}$/.test(s)) {
    const d = new Date(Number(s) * 1000);
    return isNaN(d.getTime()) ? null : localDate(d);
  }
  if (/^\d{13}$/.test(s)) {
    const d = new Date(Number(s));
    return isNaN(d.getTime()) ? null : localDate(d);
  }
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;
  m = s.match(/^(\d{4})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(Number(m[2]))}-01`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{4})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-01`;
  return null;
}

// 趋势字段真实形状来自 qishui_core.api.cash_income_detail：
//   royalty_trend / signing_bonus_trend = { Name, XAxis, YAxis, Points: [{XAxis, YAxis}, ...] }
// 同时兼容旧/示例数据里的数组 [{XAxis, YAxis}]。
function trendPoints(trend) {
  if (!trend) return [];
  if (Array.isArray(trend)) return trend;
  if (typeof trend === 'object') {
    if (Array.isArray(trend.Points)) return trend.Points;
    if (Array.isArray(trend.points)) return trend.points;
  }
  return [];
}
function pointDate(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const v = pt.XAxis !== undefined ? pt.XAxis : (pt.xAxis !== undefined ? pt.xAxis : (pt.date !== undefined ? pt.date : null));
  return normDate(v);
}
function pointAmount(pt) {
  if (!pt || typeof pt !== 'object') return null;
  const v = pt.YAxis !== undefined ? pt.YAxis
    : (pt.yAxis !== undefined ? pt.yAxis
      : (pt.value !== undefined ? pt.value
        : (pt.amount !== undefined ? pt.amount : null)));
  return nb(v);
}
function trendTotal(trend) {
  const pts = trendPoints(trend);
  if (!pts.length) return null;
  let sum = 0;
  let seen = false;
  for (const p of pts) {
    const v = pointAmount(p);
    if (v !== null) { sum += v; seen = true; }
  }
  return seen ? Math.round(sum * 100) / 100 : null;
}

// ------------------------------ 数据归一化 ------------------------------
export function buildDataset(data, accountId, today) {
  const t = {};
  const s = data.settlement && typeof data.settlement === 'object' ? data.settlement : {};
  t.fact_settlement_overview = Object.keys(s).length
    ? [{
        account_id: accountId,
        snapshot_date: today,
        total_income: nb(s.cumulative_income),
        withdrawable: nb(s.withdrawable),
        withdrawn: nb(s.withdrawn),
        last_period_income: nb(s.last_period_income),
        raw_json: s,
      }]
    : [];

  const months = data.cash_income && Array.isArray(data.cash_income.months) ? data.cash_income.months : [];
  const monthRows = [];
  const dayRows = [];
  for (const m of months) {
    if (!m || typeof m !== 'object' || !m.month || m.ok === false) continue;
    const month = String(m.month);
    let royalty = nb(m.royalty_income);
    if (royalty === null) {
      const rt = trendTotal(m.royalty_trend);
      if (rt !== null) royalty = rt;
    }
    // 签约激励合计：插件对对象型 signing_bonus_trend 汇总会得 0，可用 Points 重算时以 Points 为准
    let signing = nb(m.signing_bonus_sum);
    const st = trendTotal(m.signing_bonus_trend);
    if (st !== null) signing = st;
    monthRows.push({
      account_id: accountId,
      month,
      royalty_income: royalty,
      signing_bonus_sum: signing,
      earliest_date: normDate(m.earliest_date),
      latest_date: normDate(m.latest_date),
      raw_json: m,
    });
    for (const [incomeType, key] of [['royalty', 'royalty_trend'], ['signing_bonus', 'signing_bonus_trend']]) {
      for (const pt of trendPoints(m[key])) {
        const date = pointDate(pt);
        if (!date) continue;
        dayRows.push({
          account_id: accountId,
          income_date: date,
          income_type: incomeType,
          source_month: month,
          amount: pointAmount(pt) ?? 0,
        });
      }
    }
  }
  t.fact_cash_income_monthly = monthRows;
  t.fact_cash_income_daily = dayRows;

  const tr = data.traffic && typeof data.traffic === 'object' ? data.traffic : {};
  t.fact_traffic_snapshot = Object.keys(tr).length
    ? [{
        account_id: accountId,
        snapshot_date: today,
        luna_collections: nb(tr.luna_collections),
        luna_comments: nb(tr.luna_comments),
        douyin_new_followers: nb(tr.douyin_new_followers),
        douyin_video_plays: nb(tr.douyin_video_plays),
        douyin_video_uses: nb(tr.douyin_video_uses),
        raw_json: tr,
      }]
    : [];

  const comp = data.composition && typeof data.composition === 'object' ? data.composition : {};
  t.fact_traffic_composition_snapshot = Object.keys(comp).length
    ? [{
        account_id: accountId,
        snapshot_date: today,
        cold_start: nb(comp.cold_start),
        promote_video: nb(comp.promote_video),
        total: nb(comp.total),
        cold_start_pct: nb(comp.cold_start_pct),
        promote_pct: nb(comp.promote_pct),
        raw_json: comp,
      }]
    : [];

  const hm = data.home && typeof data.home === 'object' ? data.home : {};
  t.fact_home_snapshot = Object.keys(hm).length
    ? [{
        account_id: accountId,
        snapshot_date: today,
        cash_income: nb(hm.cash_income),
        royalty_income: nb(hm.royalty_income),
        luna_popularity: nb(hm.luna_popularity),
        aweme_vv: nb(hm.aweme_vv),
        full_song_count: nb(hm.full_song_count),
        raw_json: hm,
      }]
    : [];

  return t;
}

// ------------------------------ 错误信息友好化 ------------------------------
export function friendlyError(err) {
  const msg = String((err && err.message) || err || '未知错误');
  const code = (err && err.code) || '';
  if (code === 'ECONNREFUSED') return `连接被拒绝（ECONNREFUSED）：请确认数据库已启动，地址和端口正确。原始信息：${msg}`;
  if (code === 'ETIMEDOUT' || /timeout|超时/i.test(msg)) return `连接超时：请检查主机地址、端口、防火墙/安全组。原始信息：${msg}`;
  if (code === 'ENOTFOUND') return `找不到主机（ENOTFOUND）：请检查主机名。原始信息：${msg}`;
  if (code === '28P01' || code === '28000' || /password authentication failed|Access denied|authentication failed/i.test(msg)) {
    return `身份认证失败：请检查用户名/密码，以及数据库是否允许该用户从本机登录。原始信息：${msg}`;
  }
  if (code === '3D000' || /Unknown database|database .*(does not|doesn't) exist/i.test(msg)) {
    return `数据库不存在：请先创建数据库并执行建表脚本（db/<引擎>/001_init.sql）。原始信息：${msg}`;
  }
  if (code === '42P01' || /relation .* does not exist|Table .*(doesn't|does not) exist|UNKNOWN_TABLE/i.test(msg)) {
    return `数据表不存在：请先执行对应的建表脚本 db/<引擎>/001_init.sql。原始信息：${msg}`;
  }
  if (code === '23503' || /violates foreign key constraint|foreign key constraint fails/i.test(msg)) {
    return `外键约束失败：相关维度记录不存在（正常会自动登记 dim_account；若仍失败，可能是 account_id 与已有账号记录冲突，请换一个 account_id 或检查 dim_account 表）。原始信息：${msg}`;
  }
  if (/self[- ]signed certificate|unable to verify|certificate|SSL|TLS/i.test(msg)) {
    return `证书/SSL 校验失败（mTLS）：请确认 ca.crt 正确、服务端证书域名与主机匹配，或暂时取消「校验证书」。原始信息：${msg}`;
  }
  if (code === 'MODULE_NOT_FOUND' || /Cannot find (package|module)/i.test(msg)) {
    return `缺少数据库驱动依赖：请在 app 目录执行 npm install。原始信息：${msg}`;
  }
  return msg;
}

// ------------------------------ 连接/SSL 公共能力 ------------------------------
function readSslMaterial(config) {
  const s = (config.db && config.db.ssl) || {};
  if (!s.enabled) return null;
  const read = (p, name) => {
    if (!p) throw new Error(`已启用 mTLS，但未填写 ${name} 证书路径`);
    if (!fs.existsSync(p)) throw new Error(`${name} 证书文件不存在：${p}`);
    return fs.readFileSync(p);
  };
  return {
    ca: read(s.ca, 'CA'),
    cert: read(s.cert, '客户端证书'),
    key: read(s.key, '客户端私钥'),
    rejectUnauthorized: s.rejectUnauthorized !== false,
  };
}

// ------------------------------ PostgreSQL ------------------------------
function pgInsertSql(spec) {
  const params = spec.cols.map((_, i) => `$${i + 1}`).join(', ');
  const updates = spec.cols.filter((c) => !spec.keys.includes(c)).map((c) => `${c} = EXCLUDED.${c}`);
  updates.push('collected_at = now()');
  return `INSERT INTO ${spec.name} (${spec.cols.join(', ')}) VALUES (${params}) ON CONFLICT (${spec.keys.join(', ')}) DO UPDATE SET ${updates.join(', ')}`;
}

function pgParams(spec, row) {
  return spec.cols.map((c) => {
    if (spec.jsonCols.includes(c)) return JSON.stringify(row[c] ?? {});
    const v = row[c];
    return v === undefined ? null : v;
  });
}

async function withPg(config, fn) {
  const mod = await import('pg');
  const pg = mod.default || mod;
  const ssl = readSslMaterial(config);
  const client = new pg.Client({
    host: config.db.host,
    port: Number(config.db.port),
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    ssl: ssl ? { ...ssl } : false,
    connectionTimeoutMillis: 10000,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

function accountMeta(accountInfo) {
  const uid = String((accountInfo && accountInfo.uid) || '').trim();
  const accountId = Number(accountInfo && accountInfo.accountId) || 1;
  return {
    accountId,
    uid,
    platformAccountId: uid || `account-${accountId}`,
    nickname: uid ? `账号 ${uid.slice(0, 8)}` : `账号 ${accountId}`,
  };
}

async function ingestPg(config, dataset, opsRow, accountInfo) {
  const meta = accountMeta(accountInfo);
  await withPg(config, async (client) => {
    await client.query('BEGIN');
    try {
      // 自动登记 dim_account（外键需要）；已存在则跳过并校准序列
      await client.query(
        `INSERT INTO dim_account (account_id, platform, platform_account_id, nickname)
         VALUES ($1, 'qishui', $2, $3) ON CONFLICT DO NOTHING`,
        [meta.accountId, meta.platformAccountId, meta.nickname],
      );
      if (meta.uid) {
        // 首次登记时 uid 可能为空（占位 account-<id>）；拿到真实 uid 后回填
        await client.query(
          `UPDATE dim_account SET platform_account_id = $2, nickname = $3, updated_at = now()
           WHERE account_id = $1 AND platform_account_id LIKE 'account-%'`,
          [meta.accountId, meta.uid, meta.nickname],
        ).catch(() => {});
      }
      await client.query(
        `SELECT setval(pg_get_serial_sequence('dim_account', 'account_id'),
                       GREATEST(COALESCE((SELECT MAX(account_id) FROM dim_account), 1), $1))`,
        [meta.accountId],
      );
      for (const spec of TABLE_SPECS) {
        const rows = dataset[spec.name] || [];
        if (!rows.length) continue;
        const sql = pgInsertSql(spec);
        for (const row of rows) await client.query(sql, pgParams(spec, row));
      }
      await client.query(
        `INSERT INTO ops_ingest_run
           (source_api, account_id, biz_key, status, error_message, rows_written, started_at, finished_at, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, now(), now(), $7)`,
        [opsRow.source_api, opsRow.account_id, opsRow.biz_key, 'success', '', opsRow.rows_written, opsRow.duration_ms],
      );
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
  });
}

// ------------------------------ MySQL / TiDB / StarRocks（mysql2 协议） ------------------------------
async function withMysql(config, fn) {
  const mod = await import('mysql2/promise');
  const mysql = mod.default || mod;
  const ssl = readSslMaterial(config);
  const conn = await mysql.createConnection({
    host: config.db.host,
    port: Number(config.db.port),
    user: config.db.user,
    password: config.db.password,
    database: config.db.database,
    connectTimeout: 10000,
    ssl: ssl || undefined,
  });
  try {
    return await fn(conn);
  } finally {
    await conn.end().catch(() => {});
  }
}

function mysqlParams(spec, row) {
  return spec.cols.map((c) => {
    if (spec.jsonCols.includes(c)) return JSON.stringify(row[c] ?? {});
    const v = row[c];
    return v === undefined ? null : v;
  });
}

function mysqlInsertSql(spec, starrocks) {
  const qs = spec.cols.map(() => '?').join(', ');
  if (starrocks) {
    return `INSERT INTO ${spec.name} (${spec.cols.join(', ')}) VALUES (${qs})`;
  }
  const updates = spec.cols.filter((c) => !spec.keys.includes(c)).map((c) => `${c} = VALUES(${c})`);
  updates.push('collected_at = CURRENT_TIMESTAMP(3)');
  return `INSERT INTO ${spec.name} (${spec.cols.join(', ')}) VALUES (${qs}) ON DUPLICATE KEY UPDATE ${updates.join(', ')}`;
}

async function ingestMysqlFamily(config, dataset, opsRow, accountInfo) {
  const starrocks = config.db.engine === 'starrocks';
  const meta = accountMeta(accountInfo);
  await withMysql(config, async (conn) => {
    if (!starrocks) await conn.beginTransaction();
    try {
      // 自动登记 dim_account
      if (starrocks) {
        const nowStr = localDateTime();
        await conn.query(
          `INSERT INTO dim_account (account_id, platform, platform_account_id, nickname, is_active, created_at, updated_at)
           VALUES (?, 'qishui', ?, ?, 1, ?, ?)`,
          [meta.accountId, meta.platformAccountId, meta.nickname, nowStr, nowStr],
        );
      } else {
        await conn.query(
          `INSERT IGNORE INTO dim_account (account_id, platform, platform_account_id, nickname) VALUES (?, 'qishui', ?, ?)`,
          [meta.accountId, meta.platformAccountId, meta.nickname],
        );
        if (meta.uid) {
          await conn.query(
            `UPDATE dim_account SET platform_account_id = ?, nickname = ? WHERE account_id = ? AND platform_account_id LIKE 'account-%'`,
            [meta.uid, meta.nickname, meta.accountId],
          ).catch(() => {});
        }
      }
      for (const spec of TABLE_SPECS) {
        const rows = dataset[spec.name] || [];
        if (!rows.length) continue;
        const sql = mysqlInsertSql(spec, starrocks);
        for (const row of rows) {
          const params = mysqlParams(spec, row);
          if (starrocks) {
            // StarRocks Primary Key 表：指定 collected_at 以保留刷新时间
            const rsSql = `INSERT INTO ${spec.name} (${spec.cols.concat('collected_at').join(', ')}) VALUES (${spec.cols.concat('collected_at').map(() => '?').join(', ')})`;
            await conn.query(rsSql, params.concat(localDateTime()));
          } else {
            await conn.query(sql, params);
          }
        }
      }
      if (starrocks) {
        await conn.query(
          `INSERT INTO ops_ingest_run
             (run_id, source_api, account_id, biz_key, status, error_message, rows_written, started_at, finished_at, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [Date.now(), opsRow.source_api, opsRow.account_id, opsRow.biz_key, 'success', '', opsRow.rows_written,
            localDateTime(new Date(Date.now() - opsRow.duration_ms)), localDateTime(), opsRow.duration_ms],
        );
      } else {
        await conn.query(
          `INSERT INTO ops_ingest_run
             (source_api, account_id, biz_key, status, error_message, rows_written, started_at, finished_at, duration_ms)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3), ?)`,
          [opsRow.source_api, opsRow.account_id, opsRow.biz_key, 'success', '', opsRow.rows_written, opsRow.duration_ms],
        );
        await conn.commit();
      }
    } catch (e) {
      if (!starrocks) { try { await conn.rollback(); } catch { /* ignore */ } }
      throw e;
    }
  });
}

// ------------------------------ ClickHouse（HTTP 接口） ------------------------------
function chRequest(config, query, body = '') {
  return new Promise((resolve, reject) => {
    const useTls = !!(config.db.ssl && config.db.ssl.enabled);
    const mod = useTls ? https : http;
    const host = config.db.host;
    const port = Number(config.db.port) || (useTls ? 8443 : 8123);
    const database = config.db.database || 'qishui_pool';
    const url = new URL(`${useTls ? 'https' : 'http'}://${host}:${port}/`);
    url.searchParams.set('database', database);
    url.searchParams.set('query', query);
    const opts = {
      method: 'POST',
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
      },
      timeout: 20000,
      ...(config.db.user ? { auth: `${config.db.user}:${config.db.password || ''}` } : {}),
    };
    if (useTls) {
      const s = config.db.ssl;
      opts.rejectUnauthorized = s.rejectUnauthorized !== false;
      const rd = (p, name) => {
        if (!p) throw new Error(`已启用 mTLS，但未填写 ${name} 路径`);
        if (!fs.existsSync(p)) throw new Error(`${name} 证书文件不存在：${p}`);
        return fs.readFileSync(p);
      };
      try {
        opts.ca = rd(s.ca, 'CA');
        opts.cert = rd(s.cert, '客户端证书');
        opts.key = rd(s.key, '客户端私钥');
      } catch (e) {
        reject(e);
        return;
      }
    }
    const req = mod.request(opts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function chRow(spec, row) {
  const out = {};
  for (const c of spec.cols) {
    if (spec.jsonCols.includes(c)) {
      out[c] = JSON.stringify(row[c] ?? {});
      continue;
    }
    const v = row[c];
    if (v === null || v === undefined) continue; // 省略 → 用列默认值 / NULL
    out[c] = v;
  }
  return out;
}

async function ingestClickhouse(config, dataset, opsRow, accountInfo) {
  const meta = accountMeta(accountInfo);
  // 维度表也登记一份（无外键约束，便于关联查询）
  const accountRow = {
    account_id: meta.accountId,
    platform: 'qishui',
    platform_account_id: meta.platformAccountId,
    nickname: meta.nickname,
    is_active: 1,
  };
  const accRes = await chRequest(config, 'INSERT INTO dim_account FORMAT JSONEachRow', JSON.stringify(accountRow) + '\n');
  if (accRes.status < 200 || accRes.status >= 300) {
    throw new Error(`ClickHouse 写入 dim_account 失败（HTTP ${accRes.status}）：${String(accRes.body).slice(0, 300)}`);
  }
  for (const spec of TABLE_SPECS) {
    const rows = dataset[spec.name] || [];
    if (!rows.length) continue;
    const body = rows.map((r) => JSON.stringify(chRow(spec, r))).join('\n') + '\n';
    const res = await chRequest(config, `INSERT INTO ${spec.name} FORMAT JSONEachRow`, body);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`ClickHouse 写入 ${spec.name} 失败（HTTP ${res.status}）：${String(res.body).slice(0, 300)}`);
    }
  }
  const now = Date.now();
  const ops = {
    source_api: opsRow.source_api,
    account_id: opsRow.account_id,
    biz_key: opsRow.biz_key,
    status: 'success',
    error_message: '',
    rows_written: opsRow.rows_written,
    started_at: now - opsRow.duration_ms,
    finished_at: now,
    duration_ms: opsRow.duration_ms,
  };
  const res = await chRequest(config, 'INSERT INTO ops_ingest_run FORMAT JSONEachRow', JSON.stringify(ops) + '\n');
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`ClickHouse 写入 ops_ingest_run 失败（HTTP ${res.status}）：${String(res.body).slice(0, 300)}`);
  }
}

// ------------------------------ 对外接口 ------------------------------
export async function testConnection(config) {
  const engine = config.db.engine;
  if (!ENGINES[engine]) throw new Error('不支持的数据库引擎: ' + engine);
  if (!config.db.host) throw new Error('未填写数据库主机地址，请先到「设置」填写');
  if (engine === 'postgresql') {
    return withPg(config, async (client) => {
      const r = await client.query('SELECT version() AS v');
      return { ok: true, engine, message: '连接成功', version: String(r.rows[0]?.v || '').slice(0, 140) };
    });
  }
  if (engine === 'mysql' || engine === 'tidb' || engine === 'starrocks') {
    return withMysql(config, async (conn) => {
      const [rows] = await conn.query('SELECT VERSION() AS v');
      return { ok: true, engine, message: '连接成功', version: String(rows?.[0]?.v || '').slice(0, 140) };
    });
  }
  if (engine === 'clickhouse') {
    const res = await chRequest(config, 'SELECT version() AS v FORMAT JSONEachRow');
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`ClickHouse 返回 HTTP ${res.status}：${String(res.body).slice(0, 300)}`);
    }
    let v = '';
    try { v = JSON.parse(res.body.trim().split('\n')[0] || '{}').v || ''; } catch { /* ignore */ }
    return { ok: true, engine, message: '连接成功', version: String(v).slice(0, 140) };
  }
  throw new Error('不支持的数据库引擎: ' + engine);
}

export async function ingest(config, data, opts = {}) {
  const startedMs = Date.now();
  const engine = config.db.engine || 'postgresql';
  if (!ENGINES[engine]) throw new Error('不支持的数据库引擎: ' + engine);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('缓存数据为空或格式不正确');
  if (data.ok === false) {
    const errs = Array.isArray(data.errors) ? data.errors.join('、') : '';
    throw new Error(`缓存数据来自失败的采集（ok=false${errs ? '：' + errs : ''}），已拒绝入库；请先重新采集成功`);
  }
  if (!config.db.host && !opts.dryRun) throw new Error('未配置数据库地址，请先到「设置」填写数据库连接信息');

  const accountId = Number(config.accountId) || 1;
  const today = localDate();
  const dataset = buildDataset(data, accountId, today);

  const counts = {};
  let totalRows = 0;
  for (const spec of TABLE_SPECS) {
    const n = (dataset[spec.name] || []).length;
    counts[spec.name] = n;
    totalRows += n;
  }
  if (totalRows === 0) throw new Error('缓存里没有可入库的数据（settlement / cash_income / traffic / composition / home 均为空）');

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      engine,
      counts,
      totalRows,
      durationMs: Date.now() - startedMs,
      message: `预演：将写入 ${totalRows} 行（未连接数据库）`,
    };
  }

  const opsRow = {
    source_api: 'console_ingest',
    account_id: accountId,
    biz_key: today,
    rows_written: totalRows,
    duration_ms: Math.max(1, Date.now() - startedMs),
  };

  const accountInfo = { accountId, uid: String(data.uid || '').trim() };
  if (engine === 'postgresql') await ingestPg(config, dataset, opsRow, accountInfo);
  else if (engine === 'clickhouse') await ingestClickhouse(config, dataset, opsRow, accountInfo);
  else await ingestMysqlFamily(config, dataset, opsRow, accountInfo);

  const durationMs = Date.now() - startedMs;
  return {
    ok: true,
    dryRun: false,
    engine,
    counts,
    totalRows,
    durationMs,
    message: `已写入 ${totalRows} 行`,
  };
}
