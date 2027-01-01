# 使用手册 · 从零跑通收益数据池

> 数据入口 = 汽水音乐创作者后台的**真实登录会话**（「汽水音乐发布工作台」`ctx.api`）。全程不涉及免登录/绕过认证/批量账号。

## 0. 全景

```
[工作台(已登录)  python -m revenue --task]
        │  revenue_cache.json（结构化 dict）
        ▼
  归一化入库脚本（db/ingest_example.py）
        ├─→ PostgreSQL / MySQL·TiDB   业务明细（dim_* + fact_* + ai_* + ops_*）
        ├─→ ClickHouse / StarRocks    分析聚合 / 向量检索（二选一）
        └─→ Redis                     缓存、采集锁、队列、告警去重（可选）
        ▼
  查询分析 / AI 洞察（ai_revenue_insight） / 告警
```

**最小可用组合**：PostgreSQL（或 TiDB）+ 工作台 + 入库脚本；ClickHouse/StarRocks 与 Redis 都是可选增强。
本手册以 **PostgreSQL + ClickHouse** 为例，其它库同理。

---

## 1. 准备

| 项 | 说明 |
|---|---|
| 数据库 | 业务库：PostgreSQL 14+ 或 MySQL 8 / TiDB；分析库：ClickHouse 23+ 或 StarRocks 3.x；Redis 可选 |
| mTLS 证书 | `certs/` 已生成（`ca.crt`、`client.crt`、`client.key`）；用 `certs/mint.ps1` 给每个数据库服务端按真实域名签发证书（见 §5） |
| 工作台 | 本机已安装「汽水音乐发布工作台」并登录**你自己的真实音乐人账号** |
| 运行环境 | Python 3.9+（工作台源码环境，含 `core`、`plugins/revenue`）；入库脚本另需 `psycopg2-binary` |

数据私密：`data/` 已加入 `.gitignore`，采集 JSON 不进公开仓库。

---

## 2. 建表（选你用的库执行）

```bash
# PostgreSQL（业务主库）
createdb qishui_pool
psql -d qishui_pool -f db/postgresql/001_init.sql

# MySQL / TiDB（二选一替代 PG）
mysql -h <host> -P 3306 -u <user> -p < db/mysql/001_init.sql

# ClickHouse（分析层，可选）
clickhouse-client --multiquery < db/clickhouse/001_init.sql

# StarRocks（分析层，与 ClickHouse 二选一）
mysql -h <fe_host> -P 9030 -u root < db/starrocks/001_init.sql
```

建表后登记你的账号（业务库，PG 示例）：

```sql
INSERT INTO dim_account (platform_account_id, nickname)
VALUES ('<音乐人uid>', '<昵称>')
ON CONFLICT (platform, platform_account_id) DO NOTHING;
-- 记下返回的 account_id，后续入库脚本用它
```

> 各库表结构完全一致（15 张表）；MySQL/TiDB 的种子数据已含在 DDL 里，PG 的种子数据用 `ON CONFLICT DO NOTHING` 幂等。

---

## 3. 采集数据（在工作台源码环境执行）

工作台已登录、浏览器会话正常时：

```powershell
cd <工作台源码根>
$env:PYTHONPATH = "core;plugins\revenue"
python -m revenue --task
# 退出码 0 = 刷新成功；非 0 = 接口失败（没登录/没开浏览器/网络不通）
```

`--task` 会刷新并把聚合结果缓存到插件私有目录的 `revenue_cache.json`（`ctx.store`）。

**直接导出 JSON 到 `D:\git\data\revenue_cache.json`**（不想找缓存目录时用这段，逻辑与 `--task` 相同）：

```python
# dump_cache.py — 在工作台源码根目录运行（需已登录）
import json, os
from qishui_core import standalone as SA
from revenue.plugin import RevenuePlugin

meta = SA.load_meta()
ctx, host = SA.make_ctx("revenue", meta, with_scheduler=False)
try:
    p = RevenuePlugin(); p.setup(ctx)
    data = p.run_task()                     # 同一份 collect() 结果（dict）
    os.makedirs(r"D:\git\data", exist_ok=True)
    with open(r"D:\git\data\revenue_cache.json", "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
finally:
    host.stop()
```

**返回结构（与入库字段一一对应）**：

| 路径 | 字段 | 对应表 |
|---|---|---|
| `settlement` | `cumulative_income` / `withdrawable` / `withdrawn` / `last_period_income` / `last_period_time` | `fact_settlement_overview`（`total_income` 对应 `cumulative_income`；`last_period_time` 留 `raw_json`） |
| `cash_income.months[]` | `month`(`YYYYMM`)、`ok`、`royalty_income`、`signing_bonus_sum`、`earliest_date`、`latest_date` | `fact_cash_income_monthly` |
| `cash_income.months[].royalty_trend` | 真实形状 `{Name, XAxis, YAxis, Points: [{XAxis: 日期, YAxis: 金额}]}`（兼容旧数组 `[{XAxis,YAxis}]`）→ `income_type='royalty'` | `fact_cash_income_daily` |
| `cash_income.months[].signing_bonus_trend` | 同上对象形状 → `income_type='signing_bonus'`（控制台采集桥接会逐月回填此字段并按 Points 重算 `signing_bonus_sum`） | `fact_cash_income_daily` |
| `traffic` | `luna_collections`、`luna_comments`、`douyin_new_followers`、`douyin_video_plays`、`douyin_video_uses` | `fact_traffic_snapshot` |
| `composition` | `cold_start`、`promote_video`、`total`、`cold_start_pct`、`promote_pct` | `fact_traffic_composition_snapshot` |
| `home` | `cash_income`、`royalty_income`、`luna_popularity`、`aweme_vv`、`full_song_count` | `fact_home_snapshot` |

`ok=false` 或 `errors` 里的接口名 = 该接口本次失败，脚本会跳过对应表（不写脏数据）。

> 实测补充（2026-12 真实接口）：`royalty_trend` / `signing_bonus_trend` 是 `{Name, XAxis, YAxis, Points:[...]}` 对象而非数组；`earliest_date` / `latest_date` / `last_period_time` 可能是秒级时间戳字符串；控制台的采集桥接（`app/scripts/dump_cache.py`）与入库层已按真实形状处理，Python 示例脚本同样已兼容。新账号无收益时 `settlement` 金额全 0、`traffic` 字段可能为 `null`、`composition` 为 0 且百分比为 `null`，均属正常。

---

## 4. 入库（PostgreSQL 示例）

依赖：`pip install psycopg2-binary`。示例脚本在 `db/ingest_example.py`（已按上表映射写好 5 张快照/月度/趋势表，幂等 upsert）：

```powershell
$env:ACCOUNT_ID = "1"                                   # dim_account.account_id
$env:POOL_PG_DSN = "host=127.0.0.1 port=5432 dbname=qishui_pool user=pool password=*** sslmode=prefer"
python db\ingest_example.py D:\git\data\revenue_cache.json
```

- PostgreSQL：`ON CONFLICT (...) DO UPDATE`，同一天重复采集只覆盖不重复。
- ClickHouse：把 `INSERT` 语句换成 `INSERT INTO qishui_pool.fact_xxx ...`，**不需要 upsert**——`ReplacingMergeTree(collected_at)` 按主键自动收敛，重插即可。
- MySQL/TiDB：`ON DUPLICATE KEY UPDATE`。
- 逐歌表（`fact_song_revenue_daily` / `fact_song_traffic_daily`）暂由后台导出的逐歌 CSV/JSON 或后续逐歌接口导入；先 `upsert dim_song` 再写事实表。
- 采集日志写入 `ops_ingest_run`（source_api / status / rows_written / duration_ms），供失败重试与看护。
- **维度自动登记**：控制台入库时会自动向 `dim_account` 登记一条账号记录（`account_id` 取自设置，`platform_account_id` 取缓存中的 `uid`，无 uid 时用 `account-<id>`），不需要手动先插维度行；用 `db/ingest_example.py` 手工跑时请先自行 `INSERT INTO dim_account`（外键依赖）。

---

## 5. 连接示例（mTLS）

```powershell
# 环境变量注入证书路径（工作台/服务/脚本通用）
$env:POOL_TLS_CA   = "D:\git\certs\ca.crt"
$env:POOL_TLS_CERT = "D:\git\certs\client.crt"
$env:POOL_TLS_KEY  = "D:\git\certs\client.key"
```

```bash
# PostgreSQL
psql "host=db.example.com port=5432 dbname=qishui_pool user=pool \
  sslmode=verify-full sslcert=client.crt sslkey=client.key sslrootcert=ca.crt"

# MySQL / TiDB
mysql --ssl-mode=VERIFY_IDENTITY --ssl-ca=ca.crt --ssl-cert=client.crt --ssl-key=client.key \
  -h db.example.com -P 3306 -u pool -p qishui_pool

# ClickHouse
clickhouse-client --host db.example.com --port 9440 --secure \
  --certificateFile=client.crt --privateKeyFile=client.key --caConfigFile=ca.crt \
  --user pool --database qishui_pool

# StarRocks
mysql --ssl-mode=VERIFY_IDENTITY --ssl-ca=ca.crt --ssl-cert=client.crt --ssl-key=client.key \
  -h fe.example.com -P 9030 -u root qishui_pool
```

- 双向 mTLS 时，**数据库服务端**也要加载自己的证书 + `ca.crt`；服务端证书的 SAN 必须匹配实际域名/主机名，用 `certs/mint.ps1` 签发：`.\certs\mint.ps1 -Name pg-server -Dns "db.example.com" -Usage server`
- 服务端信任根 = `ca.crt`；客户端证书 = `client.crt` + `client.key`（也可给每个服务单独签一张，`mint.ps1 -Name <name> -Usage client`）
- 本地开发可先用 `sslmode=prefer` / 不启用 SSL 跑通逻辑，上生产再切 `verify-full`

---

## 6. 查询分析（建完表就能跑）

```sql
-- ① 近 6 个月现金收益（版税 + 签约激励 = 月总收入）
SELECT month, royalty_income, signing_bonus_sum,
       COALESCE(royalty_income, 0) + COALESCE(signing_bonus_sum, 0) AS total
FROM fact_cash_income_monthly
WHERE account_id = 1 ORDER BY month DESC LIMIT 6;

-- ② 收益来源占比（近 90 天，按 income_type = 版税 / 签约激励）
SELECT income_type,
       SUM(amount) AS amount,
       ROUND(100 * SUM(amount) / SUM(SUM(amount)) OVER (), 2) AS pct
FROM fact_cash_income_daily
WHERE account_id = 1 AND income_date >= CURRENT_DATE - INTERVAL '90 days'
GROUP BY income_type ORDER BY amount DESC;

-- ③ 版税月度环比（环比跌幅 > 30% 可触发告警）
SELECT month, royalty_income,
       LAG(royalty_income) OVER (ORDER BY month) AS prev,
       ROUND(100 * (royalty_income - LAG(royalty_income) OVER (ORDER BY month))
             / NULLIF(LAG(royalty_income) OVER (ORDER BY month), 0), 2) AS mom_pct
FROM fact_cash_income_monthly
WHERE account_id = 1 ORDER BY month;

-- ④ 流量来源构成趋势（冷启动 vs 打歌视频）
SELECT snapshot_date, cold_start, promote_video, total, cold_start_pct, promote_pct
FROM fact_traffic_composition_snapshot
WHERE account_id = 1 ORDER BY snapshot_date DESC LIMIT 14;

-- ⑤ 流量 / 互动趋势
SELECT snapshot_date, luna_collections, luna_comments, douyin_new_followers,
       douyin_video_plays, douyin_video_uses
FROM fact_traffic_snapshot
WHERE account_id = 1 ORDER BY snapshot_date DESC LIMIT 14;

-- ⑥ 日收益趋势（按来源拆分）
SELECT income_date, income_type, amount
FROM fact_cash_income_daily
WHERE account_id = 1
ORDER BY income_date DESC, income_type
LIMIT 30;
```

> ClickHouse：把 `CURRENT_DATE - INTERVAL '90 days'` 换成 `today() - 90`；`LIMIT`、窗口函数同理；查大表可加 `FINAL` 或 `argMax(...)` 去重（重采集未合并时）。

**AI 层写入示例（洞察）**：

```sql
INSERT INTO ai_revenue_insight
  (insight_date, account_id, scope, insight_type, title, summary, recommendation, severity, metrics)
VALUES (CURRENT_DATE, 1, 'account', 'traffic_source_mix',
        '打歌视频曝光占比 62%',
        '近 14 天打歌视频曝光占比高于冷启动，且该场景下版税环比 +18%。',
        '建议继续追加打歌视频投流，预算向曝光占比高的歌倾斜。',
        'info', '{"cold_start_pct": 38, "promote_pct": 62}');
```

向量化（`ai_embedding`）由你的 embedding 模型（OceanBase AI / Azure Cosmos DB / 其它）写入：`entity_type` + `entity_id` + `model` + `dim` + `embedding`，同一实体重复向量化用 `text_hash` 判断是否需要更新。详见 `db/README.md` §5。

---

## 7. 定时运行

**Windows 任务计划程序**（每天 09:00，示例）：

```powershell
# 1) 采集（工作台源码环境）
python -m revenue --task
# 2) 入库
$env:ACCOUNT_ID="1"; python D:\git\db\ingest_example.py D:\git\data\revenue_cache.json
```

- 失败排查顺序：登录态失效 → 工作台/浏览器是否可用 → `errors` 列表 → `ops_ingest_run` 记录。
- 也可让我在本会话登记一个每日/每周定时任务（到点触发流程并汇总结果）。
- 告警建议：① 某月版税环比跌幅 > 30%；② 流量来源构成里打歌视频占比连续 7 天上升；③ 采集连续失败 2 次。Redis `rev:alert:{rule}:{key}` TTL 86400 做去重。

---

## 8. 常见问题

| 问题 | 处理 |
|---|---|
| `--task` 退出码非 0 / `ok=false` | 检查工作台登录态、浏览器是否可用、网络；`errors` 会列出失败接口名，单接口失败不影响其它表 |
| 后台字段名变了 | 先看该表 `raw_json` 里的真实键名，再改入库脚本映射（表结构带 `raw_json` 就是为了回溯） |
| 新出现一种结算科目 | 向 `dim_income_type` 追加枚举值（如 `douyin_bgm`），写入 `fact_cash_income_daily` 即可，无需改表结构 |
| 重复采集会不会重复计钱？ | 不会。快照/月度按自然键 upsert；ClickHouse `ReplacingMergeTree(collected_at)` 取最新版本 |
| 只想先看数据、不建库？ | 直接看 `revenue_cache.json` 或用 README 里各表结构对照字段即可；或先只建 PostgreSQL 5 张表 |
| 密钥安全 | `certs/` 已被 gitignore；`data/` 也被 gitignore（收益数据不进公开仓库） |
