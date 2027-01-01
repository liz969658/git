# 汽水音乐收益数据池 · 表结构设计

> 数据入口仅限汽水音乐创作者后台的**真实登录会话**（工作台 `ctx.api` / 后台导出）。本设计不包含免登录、绕过认证或批量注册账号的采集方式。

## 0. 文件清单

| 文件 | 用途 | 适用版本 |
|---|---|---|
| `db/postgresql/001_init.sql` | 业务主库（明细 + 维度 + AI + 运维） | PostgreSQL 14+ |
| `db/mysql/001_init.sql` | 业务主库（与 PG 同口径） | MySQL 8.0+ / TiDB 7.x+ |
| `db/clickhouse/001_init.sql` | 分析层（聚合 + 向量 + 采集日志） | ClickHouse 23+ |
| `db/starrocks/001_init.sql` | 分析层（与 ClickHouse 二选一） | StarRocks 3.x |
| OceanBase AI / Azure Cosmos DB | 向量层示例见 §5 | — |

分层建议：**PostgreSQL（或 TiDB）存业务明细，ClickHouse（或 StarRocks）做分析与向量，Redis 只做缓存/锁/队列**（不做事实存储）。

## 1. 建模口径

- 金额单位：元（接口返回已是元），统一 `NUMERIC(18,4)` / `Decimal(18,4)`，保留 4 位小数。
- 业务日期：`DATE`，按 Asia/Shanghai 自然日；时间戳：UTC 存储（PG `timestamptz` / CH `DateTime64(3)`）。
- 幂等：快照/月度表以 `(account_id, snapshot_date | month)` 为自然键；PG 用 `ON CONFLICT DO UPDATE`，CH 用 `ReplacingMergeTree` 重采集去重。
- 原始报文：每张事实表带 `raw_json`，保留接口原始返回，字段口径变化时可回溯。
- `account_id` 只是真实创作者账号的主键（艺人本人或团队/厂牌名下已签约的音乐人账号均按正常业务维度建模）。

## 2. 后台接口 → 落库表映射

| 后台接口（`ctx.api`） | 关键字段 | 落库表 | 粒度 |
|---|---|---|---|
| `settlement_overview` | 累计收益 / 可提现 / 已提现 / 上期收益 | `fact_settlement_overview` | 每日快照 |
| `cash_income_detail(YYYYMM)` | `royalty_income`、`royalty_trend`（对象 `{Name,XAxis,YAxis,Points:[{XAxis,YAxis}]}`） | `fact_cash_income_monthly` + `fact_cash_income_daily(income_type='royalty')` | 月度 + 日 |
| `cash_income_detail(YYYYMM)` | `signing_bonus_trend`（同对象形状；采集桥接会回填并按 Points 重算合计） | `fact_cash_income_daily(income_type='signing_bonus')` + monthly.`signing_bonus_sum` | 日 + 月度汇总 |
| `traffic_revenue` | 汽水收藏/评论、抖音涨粉、视频播放、视频使用 | `fact_traffic_snapshot` | 每日快照 |
| `traffic_composition` | 冷启动 / 打歌视频曝光 / 总数 / 占比 | `fact_traffic_composition_snapshot` | 每日快照 |
| `home_page_info` | 现金收入 / 汽水热度 / 抖音 VV / 版税 / 已上架数 | `fact_home_snapshot` | 每日快照 |
| 后台导出 `收益逐歌明细_全量.csv` / 后续逐歌接口 | 逐歌日粒度收益 | `fact_song_revenue_daily` | 日 × 歌 |
| 后台/接口逐歌流量 | 逐歌热度、收藏、VV | `fact_song_traffic_daily` | 日 × 歌 |

> 说明：`traffic_revenue` / `traffic_composition` / `home_page_info` 三个接口没有月份参数，是**采集时刻**账号级展示值，因此按 `snapshot_date = 采集日` 存快照。结算概览同理。
> `royalty_trend` / `signing_bonus_trend` 实际是对象 `{Name, XAxis, YAxis, Points: [{XAxis, YAxis}, ...]}`（Points 内 `XAxis` 为日期、`YAxis` 为金额；兼容旧数组形状）；逐月采集时按月展开落 `fact_cash_income_daily`，重采集幂等。

## 3. 分层与表清单

| 层 | 表 | 粒度 / 主键 | 说明 |
|---|---|---|---|
| 维 | `dim_account` | 账号（platform, platform_account_id 唯一） | 真实创作者账号 |
| 维 | `dim_song` | 歌曲（account_id, platform_song_id 唯一） | 作品元数据、上架状态、AI 生成标记、歌词 |
| 维 | `dim_income_type` | 收益来源枚举 | 版税/签约激励/其它 |
| 维 | `dim_traffic_source` | 流量来源枚举 | 冷启动/打歌视频曝光 |
| 事实 | `fact_settlement_overview` | (account_id, snapshot_date) | 结算概览快照 |
| 事实 | `fact_cash_income_monthly` | (account_id, month) | 月度现金收益（版税 + 签约激励合计） |
| 事实 | `fact_cash_income_daily` | (account_id, income_date, income_type) | 趋势展开到日，按收益来源区分 |
| 事实 | `fact_traffic_snapshot` | (account_id, snapshot_date) | 流量与互动快照 |
| 事实 | `fact_traffic_composition_snapshot` | (account_id, snapshot_date) | 流量来源构成快照 |
| 事实 | `fact_home_snapshot` | (account_id, snapshot_date) | 首页汇总快照 |
| 事实 | `fact_song_revenue_daily` | (account_id, song_id, stat_date) | 逐歌收益（导出/后续接口） |
| 事实 | `fact_song_traffic_daily` | (account_id, song_id, stat_date) | 逐歌流量（导出/后续接口） |
| AI | `ai_embedding` | (entity_type, entity_id, model) | 向量：歌曲歌词/元数据、收益洞察文本 |
| AI | `ai_revenue_insight` | insight_id | AI 结论：趋势/流量结构/内容优化/异常 |
| 运维 | `ops_ingest_run` | run_id | 每次采集运行日志（成功/失败/行数/耗时） |

### 关系图

```mermaid
erDiagram
    dim_account ||--o{ dim_song : "1..n"
    dim_account ||--o{ fact_settlement_overview : "每日快照"
    dim_account ||--o{ fact_cash_income_monthly : "月度"
    dim_account ||--o{ fact_cash_income_daily : "日度趋势"
    dim_account ||--o{ fact_traffic_snapshot : "每日快照"
    dim_account ||--o{ fact_traffic_composition_snapshot : "每日快照"
    dim_account ||--o{ fact_home_snapshot : "每日快照"
    dim_song ||--o{ fact_song_revenue_daily : "逐歌日收益"
    dim_song ||--o{ fact_song_traffic_daily : "逐歌日流量"
    dim_income_type ||--o{ fact_cash_income_daily : "收益来源"
    dim_account ||--o{ ai_revenue_insight : "分析"
    dim_song ||--o{ ai_revenue_insight : "逐歌分析"
    ai_embedding }o--|| dim_song : "entity_type=song_*"
```

## 4. 收益来源建模说明

- `dim_income_type` 预置：
  - `royalty`：版税 / 播放分成（对应 `royalty_income`、`royalty_trend`）
  - `signing_bonus`：签约激励（对应 `signing_bonus_trend`）
  - `other`：其它（预留）
- 平台侧的广告/会员收入**不属于**创作者结算科目，不入池。
- 抖音 BGM 引用等激励：接口侧可观测指标是 `douyin_video_uses` / `douyin_video_plays`（落入 `fact_traffic_snapshot`）。若某月结算明细单列「抖音 BGM 激励」，直接新增 `income_type='douyin_bgm'` 写入 `fact_cash_income_daily`（枚举表可扩展，无需改结构）。
- `dim_traffic_source` 预置 `cold_start`（冷启动）、`promote_video`（打歌视频曝光），对应 `traffic_composition` 的构成项。

## 5. 向量 / AI 层

- 向量实体：`song_lyrics`（歌词）、`song_meta`（标题/曲风/上架信息）、`revenue_insight`（洞察文本），预留 `song_audio_desc`。
- 统一模型：`ai_embedding(entity_type, entity_id, model, dim, embedding, text_hash)`；`dim` 按所用模型输出维度调整（示例 1024，不绑定模型）。
- 各后端存储方式：
  - **PostgreSQL**：默认 `DOUBLE PRECISION[]`；启用 `pgvector` 后可改为 `vector(1024)` 并建 HNSW 索引。
  - **ClickHouse**：`Array(Float32)`。
  - **OceanBase AI（4.3+）**：`VECTOR(1024)` + `VECTOR INDEX`：

```sql
CREATE TABLE ai_embedding (
  embedding_id VARCHAR(36) PRIMARY KEY,
  entity_type  VARCHAR(32) NOT NULL,
  entity_id    VARCHAR(128) NOT NULL,
  model        VARCHAR(64) NOT NULL,
  dim          INT NOT NULL,
  embedding    VECTOR(1024) NOT NULL,
  text_hash    CHAR(64),
  created_at   DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
  VECTOR INDEX idx_emb (embedding) WITH (distance=l2, type=hnsw, lib=vsag)
);
```

  - **Azure Cosmos DB（NoSQL API）**：容器 items 示例（分区键 `/entityType`，向量策略配置 `vectorEmbeddingPolicy` + `vectorIndexes`）：

```json
{
  "id": "song_lyrics:12345",
  "entityType": "song_lyrics",
  "entityId": "12345",
  "model": "text-embedding-3-large",
  "dim": 1024,
  "embedding": [0.012, -0.034, 0.087],
  "textHash": "9f2c...",
  "createdAt": "2026-12-31T15:00:00Z"
}
```

- `ai_revenue_insight` 的 `insight_type` 与来源维度对应：`revenue_trend`（版税/激励趋势）、`traffic_source_mix`（冷启动 vs 打歌视频）、`content_optimization`（内容/发布优化）、`anomaly`（异常告警）。

## 6. Redis 键设计（缓存 / 锁 / 队列，不做事实存储）

| Key | 类型 | TTL | 用途 |
|---|---|---|---|
| `rev:lock:collect:{account_id}` | string | 600s | 采集互斥锁（SET NX EX） |
| `rev:queue:collect` | list | — | 待采集任务队列（LPUSH / BRPOP） |
| `rev:snapshot:{account_id}:latest` | string(JSON) | 86400s | 最近一次全量聚合（与工作台 `revenue_cache.json` 同构） |
| `rev:cache:settlement:{account_id}` | string(JSON) | 21600s | 结算概览缓存 |
| `rev:cache:cash:{account_id}:{YYYYMM}` | string(JSON) | 86400s | 月度现金收益缓存 |
| `rev:cache:traffic:{account_id}` | string(JSON) | 21600s | 流量与互动缓存 |
| `rev:alert:{rule}:{key}` | string | 86400s | 告警去重 |
| `rev:last_run:{account_id}` | hash | 7d | 最近一次采集状态（status / finished_at / errors） |

命名约定 `rev:` 前缀 + `{account_id}` 隔离；`account_id` 为平台账号 ID 的稳定摘要（与业务库 `dim_account.account_id` 对应即可）。

## 7. 连接方式（mTLS）

连接池统一走 `certs/` 里的证书（`ca.crt` 校验、`client.crt` + `client.key` 作为客户端证书），通过环境变量 / Docker secret 注入（见 `certs/README.md`）：

| 库 | SSL 参数（示例） |
|---|---|
| PostgreSQL | `sslmode=verify-full&sslcert=client.crt&sslkey=client.key&sslrootcert=ca.crt` |
| MySQL / TiDB | `--ssl-mode=VERIFY_IDENTITY --ssl-ca=ca.crt --ssl-cert=client.crt --ssl-key=client.key` |
| ClickHouse | `--secure --certificateFile=client.crt --privateKeyFile=client.key --caConfigFile=ca.crt` |
| StarRocks | `--ssl-mode=VERIFY_IDENTITY` 对应 `ssl_ca / ssl_cert / ssl_key` 三参数 |

## 8. 应用顺序

1. **建库建表**：
   ```bash
   # PostgreSQL
   createdb qishui_pool && psql -d qishui_pool -f db/postgresql/001_init.sql
   # MySQL / TiDB
   mysql -h <host> -P <port> -u <user> -p < db/mysql/001_init.sql
   # ClickHouse
   clickhouse-client --multiquery < db/clickhouse/001_init.sql
   # StarRocks（三选一，与 ClickHouse 二选一）
   mysql -h <fe_host> -P 9030 -u root < db/starrocks/001_init.sql
   ```
2. **采集**：`python -m revenue --task`（工作台已登录会话）→ 取回聚合 dict → 归一化 → upsert 到事实表（PG `ON CONFLICT`，CH 直接重插由 `ReplacingMergeTree` 收敛）→ 写 `ops_ingest_run`。
3. **分析**：ClickHouse/StarRocks 跑聚合（月度版税、来源占比、环比）；AI 写入 `ai_embedding` 与 `ai_revenue_insight`。
4. **看护**：`ops_ingest_run` 记录每次采集成功/失败，失败重试 + 告警（Redis 去重）。
