-- =====================================================================
-- 汽水音乐收益数据池 · PostgreSQL 初始化脚本（业务主库）
-- 适用: PostgreSQL 14+
-- 口径: 金额=元 NUMERIC(18,4)；业务日期=Asia/Shanghai 自然日(DATE)；时间戳=UTC(timestamptz)
-- 幂等: 采集器使用 INSERT ... ON CONFLICT (...) DO UPDATE 写入
-- 注意: 数据仅来自创作者后台的真实登录会话（工作台 ctx.api / 后台导出），本脚本不含采集逻辑
--
-- 使用: createdb qishui_pool && psql -d qishui_pool -f db/postgresql/001_init.sql
-- =====================================================================

BEGIN;

-- ============================ 维度层 ============================

CREATE TABLE IF NOT EXISTS dim_account (
  account_id          BIGSERIAL PRIMARY KEY,
  platform            VARCHAR(16)  NOT NULL DEFAULT 'qishui',  -- 平台标识
  platform_account_id VARCHAR(64)  NOT NULL,                   -- 音乐人 uid / 后台账号 ID
  nickname            VARCHAR(128),                            -- 账号昵称
  is_active           BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (platform, platform_account_id)
);
COMMENT ON TABLE  dim_account IS '账号维度：真实创作者账号（团队/厂牌名下已签约音乐人账号按正常业务建模）';

CREATE TABLE IF NOT EXISTS dim_song (
  song_id           BIGSERIAL PRIMARY KEY,
  account_id        BIGINT       NOT NULL REFERENCES dim_account (account_id),
  platform_song_id  VARCHAR(64)  NOT NULL,                     -- 汽水/抖音歌曲 ID
  title             VARCHAR(255) NOT NULL,
  artist_name       VARCHAR(255),
  release_date      DATE,                                      -- 发行日期
  first_online_date DATE,                                      -- 首次上架日期
  status            VARCHAR(16)  NOT NULL DEFAULT 'pending',   -- pending/online/rejected/offline
  is_ai_generated   BOOLEAN,
  genre             VARCHAR(64),
  lyrics_text       TEXT,
  lyrics_hash       CHAR(64),                                  -- 歌词文本 SHA-256（内容变化检测）
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (account_id, platform_song_id)
);
CREATE INDEX IF NOT EXISTS ix_dim_song_account ON dim_song (account_id);
COMMENT ON TABLE  dim_song IS '歌曲维度：作品元数据、上架状态、AI 生成标记、歌词（供向量化）';

CREATE TABLE IF NOT EXISTS dim_income_type (
  income_type VARCHAR(32) PRIMARY KEY,
  label_cn    VARCHAR(64) NOT NULL,
  description TEXT
);
INSERT INTO dim_income_type (income_type, label_cn, description) VALUES
  ('royalty',       '版税/播放分成', '对应 settlement 的 royalty_income 与 royalty_trend'),
  ('signing_bonus', '签约激励',     '对应 signing_bonus_trend 按月汇总'),
  ('other',         '其它',         '预留：新增结算科目时追加枚举')
ON CONFLICT (income_type) DO NOTHING;
COMMENT ON TABLE  dim_income_type IS '收益来源枚举（创作者侧结算科目；平台广告/会员收入不属于创作者收益）';

CREATE TABLE IF NOT EXISTS dim_traffic_source (
  traffic_source VARCHAR(32) PRIMARY KEY,
  label_cn       VARCHAR(64) NOT NULL,
  description    TEXT
);
INSERT INTO dim_traffic_source (traffic_source, label_cn, description) VALUES
  ('cold_start',    '冷启动',       '汽水自然推荐/冷启动流量'),
  ('promote_video', '打歌视频曝光', '抖音打歌视频带来的曝光')
ON CONFLICT (traffic_source) DO NOTHING;
COMMENT ON TABLE  dim_traffic_source IS '流量来源枚举（对应 traffic_composition 构成项）';

-- ============================ 事实层 ============================

CREATE TABLE IF NOT EXISTS fact_settlement_overview (
  account_id         BIGINT      NOT NULL REFERENCES dim_account (account_id),
  snapshot_date      DATE        NOT NULL,                     -- 采集日（Asia/Shanghai）
  total_income       NUMERIC(18,4),                            -- 累计收益
  withdrawable       NUMERIC(18,4),                            -- 可提现
  withdrawn          NUMERIC(18,4),                            -- 已提现
  last_period_income NUMERIC(18,4),                            -- 上期收益
  raw_json           JSONB       NOT NULL,                     -- 接口原始返回
  collected_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, snapshot_date)
);
COMMENT ON TABLE  fact_settlement_overview IS '结算概览每日快照（来源: settlement_overview）';

CREATE TABLE IF NOT EXISTS fact_cash_income_monthly (
  account_id        BIGINT      NOT NULL REFERENCES dim_account (account_id),
  month             CHAR(6)     NOT NULL CHECK (month ~ '^[0-9]{6}$'),  -- YYYYMM
  royalty_income    NUMERIC(18,4),                             -- 当月版税收入
  signing_bonus_sum NUMERIC(18,4),                             -- 当月签约激励合计
  earliest_date     DATE,                                      -- 明细最早日期
  latest_date       DATE,                                      -- 明细最晚日期
  raw_json          JSONB,
  collected_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, month)
);
COMMENT ON TABLE  fact_cash_income_monthly IS '月度现金收益（来源: cash_income_detail(YYYYMM)）';

CREATE TABLE IF NOT EXISTS fact_cash_income_daily (
  account_id  BIGINT      NOT NULL REFERENCES dim_account (account_id),
  income_date DATE        NOT NULL,                            -- 趋势 XAxis 解析后的自然日
  income_type VARCHAR(32) NOT NULL REFERENCES dim_income_type (income_type),
  source_month CHAR(6)    NOT NULL,                            -- 所属结算月 YYYYMM
  amount      NUMERIC(18,4) NOT NULL DEFAULT 0,                -- 当日金额（royalty_trend / signing_bonus_trend 的 YAxis）
  collected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, income_date, income_type)
);
CREATE INDEX IF NOT EXISTS ix_cash_daily_month ON fact_cash_income_daily (account_id, source_month);
COMMENT ON TABLE  fact_cash_income_daily IS '现金收益趋势日粒度展开：royalty_trend→royalty，signing_bonus_trend→signing_bonus';

CREATE TABLE IF NOT EXISTS fact_traffic_snapshot (
  account_id           BIGINT      NOT NULL REFERENCES dim_account (account_id),
  snapshot_date        DATE        NOT NULL,
  luna_collections     INTEGER,                                -- 汽水收藏数
  luna_comments        INTEGER,                                -- 汽水评论数
  douyin_new_followers INTEGER,                                -- 抖音新增粉丝
  douyin_video_plays   BIGINT,                                 -- 抖音视频播放
  douyin_video_uses    INTEGER,                                -- 抖音视频使用（BGM 引用）
  raw_json             JSONB       NOT NULL,
  collected_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, snapshot_date)
);
COMMENT ON TABLE  fact_traffic_snapshot IS '流量与互动每日快照（来源: traffic_revenue）';

CREATE TABLE IF NOT EXISTS fact_traffic_composition_snapshot (
  account_id    BIGINT      NOT NULL REFERENCES dim_account (account_id),
  snapshot_date DATE        NOT NULL,
  cold_start    BIGINT,                                        -- 冷启动曝光
  promote_video BIGINT,                                        -- 打歌视频曝光
  total         BIGINT,                                        -- 合计
  cold_start_pct NUMERIC(9,4),                                 -- 冷启动占比（%）
  promote_pct    NUMERIC(9,4),                                 -- 打歌视频占比（%）
  raw_json      JSONB       NOT NULL,
  collected_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, snapshot_date)
);
COMMENT ON TABLE  fact_traffic_composition_snapshot IS '流量来源构成每日快照（来源: traffic_composition）';

CREATE TABLE IF NOT EXISTS fact_home_snapshot (
  account_id     BIGINT      NOT NULL REFERENCES dim_account (account_id),
  snapshot_date  DATE        NOT NULL,
  cash_income    NUMERIC(18,4),                                -- 现金收入（首页展示口径）
  royalty_income NUMERIC(18,4),                                -- 版税收入（首页展示口径）
  luna_popularity NUMERIC(18,4),                               -- 汽水热度（可能为小数）
  aweme_vv       BIGINT,                                       -- 抖音视频播放（VV）
  full_song_count INTEGER,                                     -- 已上架歌曲数
  raw_json       JSONB       NOT NULL,
  collected_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, snapshot_date)
);
COMMENT ON TABLE  fact_home_snapshot IS '首页汇总每日快照（来源: home_page_info）';

CREATE TABLE IF NOT EXISTS fact_song_revenue_daily (
  account_id      BIGINT      NOT NULL REFERENCES dim_account (account_id),
  song_id         BIGINT      NOT NULL REFERENCES dim_song (song_id),
  stat_date       DATE        NOT NULL,
  plays           BIGINT,                                      -- 播放量
  effective_plays BIGINT,                                      -- 有效播放量
  royalty_income  NUMERIC(18,4),                               -- 版税收益
  signing_bonus   NUMERIC(18,4),                               -- 签约激励（如有）
  source          VARCHAR(32) NOT NULL DEFAULT 'export_csv',   -- export_csv / api
  raw_json        JSONB,
  collected_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, song_id, stat_date)
);
CREATE INDEX IF NOT EXISTS ix_song_rev_date ON fact_song_revenue_daily (stat_date);
COMMENT ON TABLE  fact_song_revenue_daily IS '逐歌日粒度收益（来源: 收益逐歌明细导出 / 后续逐歌接口；采集器先 upsert dim_song）';

CREATE TABLE IF NOT EXISTS fact_song_traffic_daily (
  account_id       BIGINT      NOT NULL REFERENCES dim_account (account_id),
  song_id          BIGINT      NOT NULL REFERENCES dim_song (song_id),
  stat_date        DATE        NOT NULL,
  luna_popularity  NUMERIC(18,4),                              -- 汽水热度
  aweme_vv         BIGINT,                                     -- 抖音 VV
  collections      INTEGER,                                    -- 收藏
  comments         INTEGER,                                    -- 评论
  douyin_video_plays BIGINT,
  douyin_video_uses  INTEGER,
  source           VARCHAR(32) NOT NULL DEFAULT 'export_json',
  raw_json         JSONB,
  collected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, song_id, stat_date)
);
CREATE INDEX IF NOT EXISTS ix_song_traffic_date ON fact_song_traffic_daily (stat_date);
COMMENT ON TABLE  fact_song_traffic_daily IS '逐歌日粒度流量/热度（来源: 后台导出 stats_list.json / inventory_live.json 或后续接口）';

-- ============================ AI 层 ============================

CREATE TABLE IF NOT EXISTS ai_embedding (
  embedding_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type  VARCHAR(32)  NOT NULL,                          -- song_lyrics / song_meta / revenue_insight / song_audio_desc
  entity_id    VARCHAR(128) NOT NULL,                          -- 如 song_id 或 insight_id
  model        VARCHAR(64)  NOT NULL,                          -- embedding 模型名
  dim          INTEGER      NOT NULL,                          -- 向量维度
  embedding    DOUBLE PRECISION[] NOT NULL,                    -- 无 pgvector 时的通用表示；启用 pgvector 后改为 vector(1024)
  text_hash    CHAR(64),                                       -- 原文 SHA-256，避免重复向量化
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, model)
);
CREATE INDEX IF NOT EXISTS ix_ai_embedding_entity ON ai_embedding (entity_type, entity_id);
COMMENT ON TABLE  ai_embedding IS '向量表：可按后端改为 pgvector vector(dim) / OceanBase VECTOR(dim) / Cosmos DB 向量策略 / ClickHouse Array(Float32)';

CREATE TABLE IF NOT EXISTS ai_revenue_insight (
  insight_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  insight_date   DATE        NOT NULL,
  account_id     BIGINT      REFERENCES dim_account (account_id),
  scope          VARCHAR(16) NOT NULL DEFAULT 'account',       -- account / song
  song_id        BIGINT      REFERENCES dim_song (song_id),
  insight_type   VARCHAR(32) NOT NULL,                         -- revenue_trend / traffic_source_mix / content_optimization / anomaly
  title          VARCHAR(255) NOT NULL,
  summary        TEXT,
  recommendation TEXT,
  severity       VARCHAR(16) NOT NULL DEFAULT 'info',          -- info / warn / critical
  metrics        JSONB,
  model          VARCHAR(64),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_ai_insight_date ON ai_revenue_insight (insight_date, insight_type);
COMMENT ON TABLE  ai_revenue_insight IS 'AI 收益洞察：按收益来源维度（趋势/流量结构/内容优化/异常）给出的结论与建议';

-- ============================ 运维层 ============================

CREATE TABLE IF NOT EXISTS ops_ingest_run (
  run_id        BIGSERIAL PRIMARY KEY,
  source_api    VARCHAR(64) NOT NULL,                          -- settlement_overview / cash_income_detail / traffic_revenue / ...
  account_id    BIGINT,
  biz_key       VARCHAR(32),                                   -- 如 YYYYMM（月度接口）
  status        VARCHAR(16) NOT NULL DEFAULT 'running',        -- running / success / failed
  error_message TEXT,
  rows_written  INTEGER     NOT NULL DEFAULT 0,
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  duration_ms   INTEGER
);
CREATE INDEX IF NOT EXISTS ix_ops_run_started ON ops_ingest_run (started_at DESC);
COMMENT ON TABLE  ops_ingest_run IS '采集任务运行日志：每次接口拉取的成功/失败/行数/耗时，供看护与重试';

COMMIT;
