# -*- coding: utf-8 -*-
"""db/ingest_example.py — 把工作台 revenue_cache.json 幂等入库到 PostgreSQL（示例）。

输入: 工作台插件 collect() 产出的结构化 dict（见 qishui-plugin-revenue/revenue/engine.py）
输出: 写入 fact_settlement_overview / fact_cash_income_monthly / fact_cash_income_daily /
      fact_traffic_snapshot / fact_traffic_composition_snapshot / fact_home_snapshot

用法:
    pip install psycopg2-binary
    $env:ACCOUNT_ID = "1"
    $env:POOL_PG_DSN = "host=127.0.0.1 port=5432 dbname=qishui_pool user=pool password=*** sslmode=prefer"
    python db/ingest_example.py D:\\git\\data\\revenue_cache.json

说明:
- 同一天重复采集 = upsert 覆盖（ON CONFLICT），不会重复计钱。
- ClickHouse 直接把 INSERT 改成 `INSERT INTO qishui_pool.fact_xxx ...` 重插即可
  （ReplacingMergeTree(collected_at) 按主键自动收敛），无需 ON CONFLICT。
- MySQL / TiDB 把 ON CONFLICT 语法换成 ON DUPLICATE KEY UPDATE。
- 字段映射: settlement.cumulative_income -> total_income；趋势 XAxis/YAxis -> income_date/amount。
"""
from __future__ import annotations

import datetime as dt
import json
import os
import sys

import psycopg2
from psycopg2.extras import Json

ACCOUNT_ID = int(os.environ.get("ACCOUNT_ID", "1"))
DSN = os.environ.get("POOL_PG_DSN", "")


def _d(iso):
    """'2026-12-31' / '2026-12-31 00:00:00' -> 'YYYY-MM-DD'；空值返回 None。"""
    if not iso:
        return None
    s = str(iso).strip()
    return s[:10] if len(s) >= 10 else s


def ingest(data: dict) -> None:
    today = dt.date.today().isoformat()  # 本机时区（Asia/Shanghai）采集日
    conn = psycopg2.connect(DSN)
    try:
        with conn, conn.cursor() as cur:
            # 1) 结算概览快照
            s = data.get("settlement") or {}
            if s:
                cur.execute(
                    """
                    INSERT INTO fact_settlement_overview
                      (account_id, snapshot_date, total_income, withdrawable, withdrawn,
                       last_period_income, raw_json)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
                      total_income = EXCLUDED.total_income,
                      withdrawable = EXCLUDED.withdrawable,
                      withdrawn = EXCLUDED.withdrawn,
                      last_period_income = EXCLUDED.last_period_income,
                      raw_json = EXCLUDED.raw_json,
                      collected_at = now()
                    """,
                    (
                        ACCOUNT_ID, today,
                        s.get("cumulative_income"), s.get("withdrawable"),
                        s.get("withdrawn"), s.get("last_period_income"),
                        Json(s),
                    ),
                )

            # 2) 月度现金收益 + 趋势展开为日粒度
            for m in (data.get("cash_income") or {}).get("months", []):
                if not m.get("ok", True):
                    continue
                cur.execute(
                    """
                    INSERT INTO fact_cash_income_monthly
                      (account_id, month, royalty_income, signing_bonus_sum,
                       earliest_date, latest_date, raw_json)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (account_id, month) DO UPDATE SET
                      royalty_income = EXCLUDED.royalty_income,
                      signing_bonus_sum = EXCLUDED.signing_bonus_sum,
                      earliest_date = EXCLUDED.earliest_date,
                      latest_date = EXCLUDED.latest_date,
                      raw_json = EXCLUDED.raw_json,
                      collected_at = now()
                    """,
                    (
                        ACCOUNT_ID, m["month"],
                        m.get("royalty_income"), m.get("signing_bonus_sum"),
                        _d(m.get("earliest_date")), _d(m.get("latest_date")),
                        Json(m),
                    ),
                )
                for income_type, trend_key in (
                    ("royalty", "royalty_trend"),
                    ("signing_bonus", "signing_bonus_trend"),
                ):
                    for pt in (m.get(trend_key) or []):
                        if not isinstance(pt, dict) or not pt.get("XAxis"):
                            continue
                        cur.execute(
                            """
                            INSERT INTO fact_cash_income_daily
                              (account_id, income_date, income_type, source_month, amount)
                            VALUES (%s, %s, %s, %s, %s)
                            ON CONFLICT (account_id, income_date, income_type) DO UPDATE SET
                              source_month = EXCLUDED.source_month,
                              amount = EXCLUDED.amount,
                              collected_at = now()
                            """,
                            (ACCOUNT_ID, _d(pt["XAxis"]), income_type,
                             m["month"], pt.get("YAxis") or 0),
                        )

            # 3) 流量与互动快照
            tr = data.get("traffic") or {}
            if tr:
                cur.execute(
                    """
                    INSERT INTO fact_traffic_snapshot
                      (account_id, snapshot_date, luna_collections, luna_comments,
                       douyin_new_followers, douyin_video_plays, douyin_video_uses, raw_json)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
                      luna_collections = EXCLUDED.luna_collections,
                      luna_comments = EXCLUDED.luna_comments,
                      douyin_new_followers = EXCLUDED.douyin_new_followers,
                      douyin_video_plays = EXCLUDED.douyin_video_plays,
                      douyin_video_uses = EXCLUDED.douyin_video_uses,
                      raw_json = EXCLUDED.raw_json,
                      collected_at = now()
                    """,
                    (
                        ACCOUNT_ID, today,
                        tr.get("luna_collections"), tr.get("luna_comments"),
                        tr.get("douyin_new_followers"), tr.get("douyin_video_plays"),
                        tr.get("douyin_video_uses"), Json(tr),
                    ),
                )

            # 4) 流量来源构成快照
            comp = data.get("composition") or {}
            if comp:
                cur.execute(
                    """
                    INSERT INTO fact_traffic_composition_snapshot
                      (account_id, snapshot_date, cold_start, promote_video, total,
                       cold_start_pct, promote_pct, raw_json)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
                      cold_start = EXCLUDED.cold_start,
                      promote_video = EXCLUDED.promote_video,
                      total = EXCLUDED.total,
                      cold_start_pct = EXCLUDED.cold_start_pct,
                      promote_pct = EXCLUDED.promote_pct,
                      raw_json = EXCLUDED.raw_json,
                      collected_at = now()
                    """,
                    (
                        ACCOUNT_ID, today,
                        comp.get("cold_start"), comp.get("promote_video"),
                        comp.get("total"), comp.get("cold_start_pct"),
                        comp.get("promote_pct"), Json(comp),
                    ),
                )

            # 5) 首页汇总快照
            home = data.get("home") or {}
            if home:
                cur.execute(
                    """
                    INSERT INTO fact_home_snapshot
                      (account_id, snapshot_date, cash_income, royalty_income,
                       luna_popularity, aweme_vv, full_song_count, raw_json)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (account_id, snapshot_date) DO UPDATE SET
                      cash_income = EXCLUDED.cash_income,
                      royalty_income = EXCLUDED.royalty_income,
                      luna_popularity = EXCLUDED.luna_popularity,
                      aweme_vv = EXCLUDED.aweme_vv,
                      full_song_count = EXCLUDED.full_song_count,
                      raw_json = EXCLUDED.raw_json,
                      collected_at = now()
                    """,
                    (
                        ACCOUNT_ID, today,
                        home.get("cash_income"), home.get("royalty_income"),
                        home.get("luna_popularity"), home.get("aweme_vv"),
                        home.get("full_song_count"), Json(home),
                    ),
                )
    finally:
        conn.close()


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else r"D:\git\data\revenue_cache.json"
    with open(path, encoding="utf-8") as f:
        ingest(json.load(f))
    print("ingest ok:", path)
