-- =====================================================================
-- 汽水音乐收益数据池 · StarRocks 初始化脚本（分析层，与 ClickHouse 二选一）
-- 适用: StarRocks 3.x（Primary Key 模型，重采集按主键自动 upsert）
-- 口径: 金额=元 DECIMAL(18,4)；业务日期=Asia/Shanghai 自然日；时间戳=UTC DATETIME(3)
-- 注意: 数据仅来自创作者后台的真实登录会话（工作台 ctx.api / 后台导出），本脚本不含采集逻辑
-- 说明: 单机测试 replication_num=1；生产集群请按 FE 配置改为 3（或删除该 PROPERTIES 项）
--
-- 使用: mysql -h <fe_host> -P 9030 -u root < db/starrocks/001_init.sql
-- =====================================================================

CREATE DATABASE IF NOT EXISTS qishui_pool;
USE qishui_pool;

-- ============================ 维度层 ============================

CREATE TABLE IF NOT EXISTS dim_account (
  account_id          BIGINT       NOT NULL,
  platform            VARCHAR(16)  NOT NULL DEFAULT 'qishui',
  platform_account_id VARCHAR(64)  NOT NULL,
  nickname            VARCHAR(128) NULL,
  is_active           BOOLEAN      NULL,
  created_at          DATETIME(3)  NULL,
  updated_at          DATETIME(3)  NULL
) PRIMARY KEY (account_id)
DISTRIBUTED BY HASH(account_id) BUCKETS 1
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS dim_song (
  song_id           BIGINT       NOT NULL,
  account_id        BIGINT       NOT NULL,
  platform_song_id  VARCHAR(64)  NOT NULL,
  title             VARCHAR(255) NOT NULL,
  artist_name       VARCHAR(255) NULL,
  release_date      DATE         NULL,
  first_online_date DATE         NULL,
  status            VARCHAR(16)  NOT NULL DEFAULT 'pending',
  is_ai_generated   BOOLEAN      NULL,
  genre             VARCHAR(64)  NULL,
  lyrics_text       STRING       NULL,
  lyrics_hash       CHAR(64)     NULL,
  created_at        DATETIME(3)  NULL,
  updated_at        DATETIME(3)  NULL
) PRIMARY KEY (song_id)
DISTRIBUTED BY HASH(song_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS dim_income_type (
  income_type VARCHAR(32) NOT NULL,
  label_cn    VARCHAR(64) NOT NULL,
  description STRING      NULL
) PRIMARY KEY (income_type)
DISTRIBUTED BY HASH(income_type) BUCKETS 1
PROPERTIES ("replication_num" = "1");

INSERT INTO dim_income_type (income_type, label_cn, description) VALUES
  ('royalty',       '版税/播放分成', '对应 royalty_income / royalty_trend'),
  ('signing_bonus', '签约激励',     '对应 signing_bonus_trend 按月汇总'),
  ('other',         '其它',         '预留：新增结算科目时追加枚举');

CREATE TABLE IF NOT EXISTS dim_traffic_source (
  traffic_source VARCHAR(32) NOT NULL,
  label_cn       VARCHAR(64) NOT NULL,
  description    STRING      NULL
) PRIMARY KEY (traffic_source)
DISTRIBUTED BY HASH(traffic_source) BUCKETS 1
PROPERTIES ("replication_num" = "1");

INSERT INTO dim_traffic_source (traffic_source, label_cn, description) VALUES
  ('cold_start',    '冷启动',       '汽水自然推荐/冷启动流量'),
  ('promote_video', '打歌视频曝光', '抖音打歌视频带来的曝光');

-- ============================ 事实层 ============================

CREATE TABLE IF NOT EXISTS fact_settlement_overview (
  account_id         BIGINT       NOT NULL,
  snapshot_date      DATE         NOT NULL,
  total_income       DECIMAL(18,4) NULL,
  withdrawable       DECIMAL(18,4) NULL,
  withdrawn          DECIMAL(18,4) NULL,
  last_period_income DECIMAL(18,4) NULL,
  raw_json           JSON         NULL,
  collected_at       DATETIME(3)  NULL
) PRIMARY KEY (account_id, snapshot_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_cash_income_monthly (
  account_id        BIGINT       NOT NULL,
  month             CHAR(6)      NOT NULL,
  royalty_income    DECIMAL(18,4) NULL,
  signing_bonus_sum DECIMAL(18,4) NULL,
  earliest_date     DATE         NULL,
  latest_date       DATE         NULL,
  raw_json          JSON         NULL,
  collected_at      DATETIME(3)  NULL
) PRIMARY KEY (account_id, month)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_cash_income_daily (
  account_id   BIGINT       NOT NULL,
  income_date  DATE         NOT NULL,
  income_type  VARCHAR(32)  NOT NULL,
  source_month CHAR(6)      NOT NULL,
  amount       DECIMAL(18,4) NOT NULL,
  collected_at DATETIME(3)  NULL
) PRIMARY KEY (account_id, income_date, income_type)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_traffic_snapshot (
  account_id           BIGINT      NOT NULL,
  snapshot_date        DATE        NOT NULL,
  luna_collections     INT         NULL,
  luna_comments        INT         NULL,
  douyin_new_followers INT         NULL,
  douyin_video_plays   BIGINT      NULL,
  douyin_video_uses    INT         NULL,
  raw_json             JSON        NULL,
  collected_at         DATETIME(3) NULL
) PRIMARY KEY (account_id, snapshot_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_traffic_composition_snapshot (
  account_id     BIGINT       NOT NULL,
  snapshot_date  DATE         NOT NULL,
  cold_start     BIGINT       NULL,
  promote_video  BIGINT       NULL,
  total          BIGINT       NULL,
  cold_start_pct DECIMAL(9,4) NULL,
  promote_pct    DECIMAL(9,4) NULL,
  raw_json       JSON         NULL,
  collected_at   DATETIME(3)  NULL
) PRIMARY KEY (account_id, snapshot_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_home_snapshot (
  account_id      BIGINT       NOT NULL,
  snapshot_date   DATE         NOT NULL,
  cash_income     DECIMAL(18,4) NULL,
  royalty_income  DECIMAL(18,4) NULL,
  luna_popularity DECIMAL(18,4) NULL,
  aweme_vv        BIGINT       NULL,
  full_song_count INT          NULL,
  raw_json        JSON         NULL,
  collected_at    DATETIME(3)  NULL
) PRIMARY KEY (account_id, snapshot_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_song_revenue_daily (
  account_id      BIGINT       NOT NULL,
  song_id         BIGINT       NOT NULL,
  stat_date       DATE         NOT NULL,
  plays           BIGINT       NULL,
  effective_plays BIGINT       NULL,
  royalty_income  DECIMAL(18,4) NULL,
  signing_bonus   DECIMAL(18,4) NULL,
  source          VARCHAR(32)  NOT NULL DEFAULT 'export_csv',
  raw_json        JSON         NULL,
  collected_at    DATETIME(3)  NULL
) PRIMARY KEY (account_id, song_id, stat_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS fact_song_traffic_daily (
  account_id         BIGINT       NOT NULL,
  song_id            BIGINT       NOT NULL,
  stat_date          DATE         NOT NULL,
  luna_popularity    DECIMAL(18,4) NULL,
  aweme_vv           BIGINT       NULL,
  collections        INT          NULL,
  comments           INT          NULL,
  douyin_video_plays BIGINT       NULL,
  douyin_video_uses  INT          NULL,
  source             VARCHAR(32)  NOT NULL DEFAULT 'export_json',
  raw_json           JSON         NULL,
  collected_at       DATETIME(3)  NULL
) PRIMARY KEY (account_id, song_id, stat_date)
DISTRIBUTED BY HASH(account_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

-- ============================ AI 层 ============================

CREATE TABLE IF NOT EXISTS ai_embedding (
  embedding_id CHAR(36)    NOT NULL,
  entity_type  VARCHAR(32) NOT NULL,
  entity_id    VARCHAR(128) NOT NULL,
  model        VARCHAR(64) NOT NULL,
  dim          INT         NOT NULL,
  embedding    ARRAY<FLOAT> NULL,
  text_hash    CHAR(64)    NULL,
  created_at   DATETIME(3) NULL
) PRIMARY KEY (embedding_id)
DISTRIBUTED BY HASH(embedding_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

CREATE TABLE IF NOT EXISTS ai_revenue_insight (
  insight_id     CHAR(36)     NOT NULL,
  insight_date   DATE         NOT NULL,
  account_id     BIGINT       NULL,
  scope          VARCHAR(16)  NOT NULL,
  song_id        BIGINT       NULL,
  insight_type   VARCHAR(32)  NOT NULL,
  title          VARCHAR(255) NOT NULL,
  summary        STRING       NULL,
  recommendation STRING       NULL,
  severity       VARCHAR(16)  NOT NULL,
  metrics        JSON         NULL,
  model          VARCHAR(64)  NULL,
  created_at     DATETIME(3)  NULL
) PRIMARY KEY (insight_id)
DISTRIBUTED BY HASH(insight_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");

-- ============================ 运维层 ============================

CREATE TABLE IF NOT EXISTS ops_ingest_run (
  run_id        BIGINT       NOT NULL,
  source_api    VARCHAR(64)  NOT NULL,
  account_id    BIGINT       NULL,
  biz_key       VARCHAR(32)  NULL,
  status        VARCHAR(16)  NOT NULL,
  error_message STRING       NULL,
  rows_written  INT          NULL,
  started_at    DATETIME(3)  NULL,
  finished_at   DATETIME(3)  NULL,
  duration_ms   INT          NULL
) PRIMARY KEY (run_id)
DISTRIBUTED BY HASH(run_id) BUCKETS 4
PROPERTIES ("replication_num" = "1");
