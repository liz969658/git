-- =====================================================================
-- 汽水音乐收益数据池 · ClickHouse 初始化脚本（分析层 + 向量）
-- 适用: ClickHouse 23+
-- 幂等: ReplacingMergeTree(版本列) 重采集自动收敛；查询可用 FINAL 或 argMax 聚合
-- 口径: 金额=元 Decimal(18,4)；业务日期=Asia/Shanghai 自然日(Date)；时间戳=UTC DateTime64(3)
-- 注意: 数据仅来自创作者后台的真实登录会话（工作台 ctx.api / 后台导出），本脚本不含采集逻辑
--
-- 使用: clickhouse-client --multiquery < db/clickhouse/001_init.sql
-- =====================================================================

CREATE DATABASE IF NOT EXISTS qishui_pool;
USE qishui_pool;

-- ============================ 维度层 ============================

CREATE TABLE IF NOT EXISTS dim_account (
  account_id          UInt64,
  platform            LowCardinality(String) DEFAULT 'qishui',
  platform_account_id String,
  nickname            String DEFAULT '',
  is_active           UInt8 DEFAULT 1,
  created_at          DateTime64(3) DEFAULT now64(3),
  updated_at          DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (platform, platform_account_id);

CREATE TABLE IF NOT EXISTS dim_song (
  song_id           UInt64,
  account_id        UInt64,
  platform_song_id  String,
  title             String,
  artist_name       String DEFAULT '',
  release_date      Nullable(Date),
  first_online_date Nullable(Date),
  status            LowCardinality(String) DEFAULT 'pending',
  is_ai_generated   Nullable(UInt8),
  genre             String DEFAULT '',
  lyrics_text       String DEFAULT '',
  lyrics_hash       String DEFAULT '',
  created_at        DateTime64(3) DEFAULT now64(3),
  updated_at        DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(updated_at)
ORDER BY (account_id, platform_song_id);

CREATE TABLE IF NOT EXISTS dim_income_type (
  income_type LowCardinality(String),
  label_cn    String,
  description String DEFAULT ''
) ENGINE = ReplacingMergeTree
ORDER BY income_type;

INSERT INTO dim_income_type (income_type, label_cn, description) VALUES
  ('royalty',       '版税/播放分成', '对应 royalty_income / royalty_trend'),
  ('signing_bonus', '签约激励',     '对应 signing_bonus_trend 按月汇总'),
  ('other',         '其它',         '预留：新增结算科目时追加枚举');

CREATE TABLE IF NOT EXISTS dim_traffic_source (
  traffic_source LowCardinality(String),
  label_cn       String,
  description    String DEFAULT ''
) ENGINE = ReplacingMergeTree
ORDER BY traffic_source;

INSERT INTO dim_traffic_source (traffic_source, label_cn, description) VALUES
  ('cold_start',    '冷启动',       '汽水自然推荐/冷启动流量'),
  ('promote_video', '打歌视频曝光', '抖音打歌视频带来的曝光');

-- ============================ 事实层 ============================

CREATE TABLE IF NOT EXISTS fact_settlement_overview (
  account_id         UInt64,
  snapshot_date      Date,
  total_income       Decimal(18,4) DEFAULT 0,
  withdrawable       Decimal(18,4) DEFAULT 0,
  withdrawn          Decimal(18,4) DEFAULT 0,
  last_period_income Decimal(18,4) DEFAULT 0,
  raw_json           String DEFAULT '',
  collected_at       DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(snapshot_date)
ORDER BY (account_id, snapshot_date);

CREATE TABLE IF NOT EXISTS fact_cash_income_monthly (
  account_id        UInt64,
  month             String,
  royalty_income    Decimal(18,4) DEFAULT 0,
  signing_bonus_sum Decimal(18,4) DEFAULT 0,
  earliest_date     Nullable(Date),
  latest_date       Nullable(Date),
  raw_json          String DEFAULT '',
  collected_at      DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
ORDER BY (account_id, month);

CREATE TABLE IF NOT EXISTS fact_cash_income_daily (
  account_id   UInt64,
  income_date  Date,
  income_type  LowCardinality(String),
  source_month String DEFAULT '',
  amount       Decimal(18,4) DEFAULT 0,
  collected_at DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(income_date)
ORDER BY (account_id, income_date, income_type);

CREATE TABLE IF NOT EXISTS fact_traffic_snapshot (
  account_id           UInt64,
  snapshot_date        Date,
  luna_collections     Nullable(UInt32),
  luna_comments        Nullable(UInt32),
  douyin_new_followers Nullable(UInt32),
  douyin_video_plays   Nullable(UInt64),
  douyin_video_uses    Nullable(UInt32),
  raw_json             String DEFAULT '',
  collected_at         DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(snapshot_date)
ORDER BY (account_id, snapshot_date);

CREATE TABLE IF NOT EXISTS fact_traffic_composition_snapshot (
  account_id     UInt64,
  snapshot_date  Date,
  cold_start     Nullable(UInt64),
  promote_video  Nullable(UInt64),
  total          Nullable(UInt64),
  cold_start_pct Nullable(Decimal(9,4)),
  promote_pct    Nullable(Decimal(9,4)),
  raw_json       String DEFAULT '',
  collected_at   DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(snapshot_date)
ORDER BY (account_id, snapshot_date);

CREATE TABLE IF NOT EXISTS fact_home_snapshot (
  account_id      UInt64,
  snapshot_date   Date,
  cash_income     Nullable(Decimal(18,4)),
  royalty_income  Nullable(Decimal(18,4)),
  luna_popularity Nullable(Decimal(18,4)),
  aweme_vv        Nullable(UInt64),
  full_song_count Nullable(UInt32),
  raw_json        String DEFAULT '',
  collected_at    DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(snapshot_date)
ORDER BY (account_id, snapshot_date);

CREATE TABLE IF NOT EXISTS fact_song_revenue_daily (
  account_id      UInt64,
  song_id         UInt64,
  stat_date       Date,
  plays           Nullable(UInt64),
  effective_plays Nullable(UInt64),
  royalty_income  Nullable(Decimal(18,4)),
  signing_bonus   Nullable(Decimal(18,4)),
  source          LowCardinality(String) DEFAULT 'export_csv',
  raw_json        String DEFAULT '',
  collected_at    DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(stat_date)
ORDER BY (account_id, song_id, stat_date);

CREATE TABLE IF NOT EXISTS fact_song_traffic_daily (
  account_id         UInt64,
  song_id            UInt64,
  stat_date          Date,
  luna_popularity    Nullable(Decimal(18,4)),
  aweme_vv           Nullable(UInt64),
  collections        Nullable(UInt32),
  comments           Nullable(UInt32),
  douyin_video_plays Nullable(UInt64),
  douyin_video_uses  Nullable(UInt32),
  source             LowCardinality(String) DEFAULT 'export_json',
  raw_json           String DEFAULT '',
  collected_at       DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(collected_at)
PARTITION BY toYYYYMM(stat_date)
ORDER BY (account_id, song_id, stat_date);

-- ============================ AI 层 ============================

CREATE TABLE IF NOT EXISTS ai_embedding (
  embedding_id UUID DEFAULT generateUUIDv4(),
  entity_type  LowCardinality(String),
  entity_id    String,
  model        LowCardinality(String),
  dim          UInt16,
  embedding    Array(Float32),
  text_hash    String DEFAULT '',
  created_at   DateTime64(3) DEFAULT now64(3)
) ENGINE = ReplacingMergeTree(created_at)
ORDER BY (entity_type, entity_id, model);

CREATE TABLE IF NOT EXISTS ai_revenue_insight (
  insight_id     UUID DEFAULT generateUUIDv4(),
  insight_date   Date,
  account_id     UInt64,
  scope          LowCardinality(String) DEFAULT 'account',
  song_id        Nullable(UInt64),
  insight_type   LowCardinality(String),
  title          String,
  summary        String DEFAULT '',
  recommendation String DEFAULT '',
  severity       LowCardinality(String) DEFAULT 'info',
  metrics_json   String DEFAULT '',
  model          LowCardinality(String) DEFAULT '',
  created_at     DateTime64(3) DEFAULT now64(3)
) ENGINE = MergeTree
ORDER BY (insight_date, insight_type, account_id);

-- ============================ 运维层 ============================

CREATE TABLE IF NOT EXISTS ops_ingest_run (
  run_id        UUID DEFAULT generateUUIDv4(),
  source_api    LowCardinality(String),
  account_id    UInt64 DEFAULT 0,
  biz_key       String DEFAULT '',
  status        LowCardinality(String) DEFAULT 'running',
  error_message String DEFAULT '',
  rows_written  UInt32 DEFAULT 0,
  started_at    DateTime64(3) DEFAULT now64(3),
  finished_at   Nullable(DateTime64(3)),
  duration_ms   Nullable(UInt32)
) ENGINE = MergeTree
PARTITION BY toYYYYMM(started_at)
ORDER BY (started_at, source_api);
