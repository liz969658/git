-- =====================================================================
-- 汽水音乐收益数据池 · MySQL 初始化脚本（业务主库，兼容 TiDB）
-- 适用: MySQL 8.0+ / TiDB 7.x+（与 db/postgresql 同口径）
-- 口径: 金额=元 DECIMAL(18,4)；业务日期=Asia/Shanghai 自然日；时间戳=UTC DATETIME(3)
-- 幂等: 采集器使用 INSERT ... ON DUPLICATE KEY UPDATE 写入
-- 注意: 数据仅来自创作者后台的真实登录会话（工作台 ctx.api / 后台导出），本脚本不含采集逻辑
-- 说明: 未建外键（TiDB 不强制 FK 约束），完整性由采集器保证；如需 OceanBase VECTOR 列见 db/README.md §5
--
-- 使用: mysql -h <host> -P <port> -u <user> -p < db/mysql/001_init.sql
-- =====================================================================

CREATE DATABASE IF NOT EXISTS qishui_pool
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;
USE qishui_pool;

-- ============================ 维度层 ============================

CREATE TABLE IF NOT EXISTS dim_account (
  account_id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  platform            VARCHAR(16)  NOT NULL DEFAULT 'qishui',
  platform_account_id VARCHAR(64)  NOT NULL COMMENT '音乐人 uid / 后台账号 ID',
  nickname            VARCHAR(128) NULL,
  is_active           TINYINT(1)   NOT NULL DEFAULT 1,
  created_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id),
  UNIQUE KEY uk_account (platform, platform_account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='账号维度：真实创作者账号（团队/厂牌名下已签约音乐人账号按正常业务建模）';

CREATE TABLE IF NOT EXISTS dim_song (
  song_id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  account_id        BIGINT UNSIGNED NOT NULL,
  platform_song_id  VARCHAR(64)  NOT NULL COMMENT '汽水/抖音歌曲 ID',
  title             VARCHAR(255) NOT NULL,
  artist_name       VARCHAR(255) NULL,
  release_date      DATE         NULL,
  first_online_date DATE         NULL,
  status            VARCHAR(16)  NOT NULL DEFAULT 'pending' COMMENT 'pending/online/rejected/offline',
  is_ai_generated   TINYINT(1)   NULL,
  genre             VARCHAR(64)  NULL,
  lyrics_text       MEDIUMTEXT   NULL,
  lyrics_hash       CHAR(64)     NULL COMMENT '歌词文本 SHA-256',
  created_at        DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at        DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (song_id),
  UNIQUE KEY uk_song (account_id, platform_song_id),
  KEY ix_song_account (account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='歌曲维度：作品元数据、上架状态、AI 生成标记、歌词（供向量化）';

CREATE TABLE IF NOT EXISTS dim_income_type (
  income_type VARCHAR(32) NOT NULL,
  label_cn    VARCHAR(64) NOT NULL,
  description TEXT NULL,
  PRIMARY KEY (income_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='收益来源枚举（创作者侧结算科目）';

INSERT IGNORE INTO dim_income_type (income_type, label_cn, description) VALUES
  ('royalty',       '版税/播放分成', '对应 settlement 的 royalty_income 与 royalty_trend'),
  ('signing_bonus', '签约激励',     '对应 signing_bonus_trend 按月汇总'),
  ('other',         '其它',         '预留：新增结算科目时追加枚举');

CREATE TABLE IF NOT EXISTS dim_traffic_source (
  traffic_source VARCHAR(32) NOT NULL,
  label_cn       VARCHAR(64) NOT NULL,
  description    TEXT NULL,
  PRIMARY KEY (traffic_source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='流量来源枚举（对应 traffic_composition 构成项）';

INSERT IGNORE INTO dim_traffic_source (traffic_source, label_cn, description) VALUES
  ('cold_start',    '冷启动',       '汽水自然推荐/冷启动流量'),
  ('promote_video', '打歌视频曝光', '抖音打歌视频带来的曝光');

-- ============================ 事实层 ============================

CREATE TABLE IF NOT EXISTS fact_settlement_overview (
  account_id         BIGINT UNSIGNED NOT NULL,
  snapshot_date      DATE         NOT NULL COMMENT '采集日（Asia/Shanghai）',
  total_income       DECIMAL(18,4) NULL COMMENT '累计收益',
  withdrawable       DECIMAL(18,4) NULL COMMENT '可提现',
  withdrawn          DECIMAL(18,4) NULL COMMENT '已提现',
  last_period_income DECIMAL(18,4) NULL COMMENT '上期收益',
  raw_json           JSON         NOT NULL COMMENT '接口原始返回',
  collected_at       DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, snapshot_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='结算概览每日快照（来源: settlement_overview）';

CREATE TABLE IF NOT EXISTS fact_cash_income_monthly (
  account_id        BIGINT UNSIGNED NOT NULL,
  month             CHAR(6)        NOT NULL COMMENT 'YYYYMM',
  royalty_income    DECIMAL(18,4)  NULL COMMENT '当月版税收入',
  signing_bonus_sum DECIMAL(18,4)  NULL COMMENT '当月签约激励合计',
  earliest_date     DATE           NULL,
  latest_date       DATE           NULL,
  raw_json          JSON           NULL,
  collected_at      DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, month)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='月度现金收益（来源: cash_income_detail(YYYYMM)）';

CREATE TABLE IF NOT EXISTS fact_cash_income_daily (
  account_id   BIGINT UNSIGNED NOT NULL,
  income_date  DATE            NOT NULL COMMENT '趋势 XAxis 解析后的自然日',
  income_type  VARCHAR(32)     NOT NULL COMMENT '收益来源: royalty/signing_bonus/...',
  source_month CHAR(6)         NOT NULL COMMENT '所属结算月 YYYYMM',
  amount       DECIMAL(18,4)   NOT NULL DEFAULT 0 COMMENT '当日金额（YAxis）',
  collected_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, income_date, income_type),
  KEY ix_cash_daily_month (account_id, source_month)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='现金收益趋势日粒度展开：royalty_trend→royalty，signing_bonus_trend→signing_bonus';

CREATE TABLE IF NOT EXISTS fact_traffic_snapshot (
  account_id           BIGINT UNSIGNED NOT NULL,
  snapshot_date        DATE         NOT NULL,
  luna_collections     INT          NULL COMMENT '汽水收藏数',
  luna_comments        INT          NULL COMMENT '汽水评论数',
  douyin_new_followers INT          NULL COMMENT '抖音新增粉丝',
  douyin_video_plays   BIGINT       NULL COMMENT '抖音视频播放',
  douyin_video_uses    INT          NULL COMMENT '抖音视频使用（BGM 引用）',
  raw_json             JSON         NOT NULL,
  collected_at         DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, snapshot_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='流量与互动每日快照（来源: traffic_revenue）';

CREATE TABLE IF NOT EXISTS fact_traffic_composition_snapshot (
  account_id     BIGINT UNSIGNED NOT NULL,
  snapshot_date  DATE            NOT NULL,
  cold_start     BIGINT          NULL COMMENT '冷启动曝光',
  promote_video  BIGINT          NULL COMMENT '打歌视频曝光',
  total          BIGINT          NULL COMMENT '合计',
  cold_start_pct DECIMAL(9,4)    NULL COMMENT '冷启动占比（%）',
  promote_pct    DECIMAL(9,4)    NULL COMMENT '打歌视频占比（%）',
  raw_json       JSON            NOT NULL,
  collected_at   DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, snapshot_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='流量来源构成每日快照（来源: traffic_composition）';

CREATE TABLE IF NOT EXISTS fact_home_snapshot (
  account_id      BIGINT UNSIGNED NOT NULL,
  snapshot_date   DATE            NOT NULL,
  cash_income     DECIMAL(18,4)   NULL,
  royalty_income  DECIMAL(18,4)   NULL,
  luna_popularity DECIMAL(18,4)   NULL COMMENT '汽水热度（可能为小数）',
  aweme_vv        BIGINT          NULL COMMENT '抖音视频播放 VV',
  full_song_count INT             NULL COMMENT '已上架歌曲数',
  raw_json        JSON            NOT NULL,
  collected_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, snapshot_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='首页汇总每日快照（来源: home_page_info）';

CREATE TABLE IF NOT EXISTS fact_song_revenue_daily (
  account_id      BIGINT UNSIGNED NOT NULL,
  song_id         BIGINT UNSIGNED NOT NULL,
  stat_date       DATE            NOT NULL,
  plays           BIGINT          NULL,
  effective_plays BIGINT          NULL,
  royalty_income  DECIMAL(18,4)   NULL,
  signing_bonus   DECIMAL(18,4)   NULL,
  source          VARCHAR(32)     NOT NULL DEFAULT 'export_csv' COMMENT 'export_csv / api',
  raw_json        JSON            NULL,
  collected_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, song_id, stat_date),
  KEY ix_song_rev_date (stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='逐歌日粒度收益（来源: 收益逐歌明细导出 / 后续逐歌接口；采集器先 upsert dim_song）';

CREATE TABLE IF NOT EXISTS fact_song_traffic_daily (
  account_id         BIGINT UNSIGNED NOT NULL,
  song_id            BIGINT UNSIGNED NOT NULL,
  stat_date          DATE            NOT NULL,
  luna_popularity    DECIMAL(18,4)   NULL,
  aweme_vv           BIGINT          NULL,
  collections        INT             NULL,
  comments           INT             NULL,
  douyin_video_plays BIGINT          NULL,
  douyin_video_uses  INT             NULL,
  source             VARCHAR(32)     NOT NULL DEFAULT 'export_json',
  raw_json           JSON            NULL,
  collected_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (account_id, song_id, stat_date),
  KEY ix_song_traffic_date (stat_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='逐歌日粒度流量/热度（来源: 后台导出 stats_list.json / inventory_live.json 或后续接口）';

-- ============================ AI 层 ============================

CREATE TABLE IF NOT EXISTS ai_embedding (
  embedding_id CHAR(36)     NOT NULL,
  entity_type  VARCHAR(32)  NOT NULL COMMENT 'song_lyrics/song_meta/revenue_insight/song_audio_desc',
  entity_id    VARCHAR(128) NOT NULL,
  model        VARCHAR(64)  NOT NULL,
  dim          INT          NOT NULL,
  embedding    JSON         NOT NULL COMMENT 'JSON 数组；OceanBase 可改 VECTOR(1024)，见 db/README.md §5',
  text_hash    CHAR(64)     NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (embedding_id),
  UNIQUE KEY uk_embedding (entity_type, entity_id, model),
  KEY ix_embedding_entity (entity_type, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='向量表（MySQL/TiDB 用 JSON 兼容存储；向量检索建议 OceanBase AI / Cosmos DB / ClickHouse）';

CREATE TABLE IF NOT EXISTS ai_revenue_insight (
  insight_id     CHAR(36)     NOT NULL,
  insight_date   DATE         NOT NULL,
  account_id     BIGINT UNSIGNED NULL,
  scope          VARCHAR(16)  NOT NULL DEFAULT 'account' COMMENT 'account / song',
  song_id        BIGINT UNSIGNED NULL,
  insight_type   VARCHAR(32)  NOT NULL COMMENT 'revenue_trend/traffic_source_mix/content_optimization/anomaly',
  title          VARCHAR(255) NOT NULL,
  summary        TEXT         NULL,
  recommendation TEXT         NULL,
  severity       VARCHAR(16)  NOT NULL DEFAULT 'info' COMMENT 'info / warn / critical',
  metrics        JSON         NULL,
  model          VARCHAR(64)  NULL,
  created_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (insight_id),
  KEY ix_ai_insight_date (insight_date, insight_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='AI 收益洞察：按收益来源维度给出的结论与建议';

-- ============================ 运维层 ============================

CREATE TABLE IF NOT EXISTS ops_ingest_run (
  run_id        BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source_api    VARCHAR(64)     NOT NULL COMMENT 'settlement_overview/cash_income_detail/...',
  account_id    BIGINT UNSIGNED NULL,
  biz_key       VARCHAR(32)     NULL COMMENT '如 YYYYMM',
  status        VARCHAR(16)     NOT NULL DEFAULT 'running' COMMENT 'running/success/failed',
  error_message TEXT            NULL,
  rows_written  INT             NOT NULL DEFAULT 0,
  started_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at   DATETIME(3)     NULL,
  duration_ms   INT             NULL,
  PRIMARY KEY (run_id),
  KEY ix_ops_run_started (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='采集任务运行日志：每次接口拉取的成功/失败/行数/耗时，供看护与重试';
