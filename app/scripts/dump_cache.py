# -*- coding: utf-8 -*-
"""dump_cache.py — 采集桥接脚本：调用「汽水音乐发布工作台」的 revenue 插件 collect，
把结构化结果保存为 JSON 文件（供控制台入库 / 看板使用）。

额外补全（不改插件源码）：
  qishui_core.api.cash_income_detail 返回的 royalty_trend / signing_bonus_trend 是
  {Name, XAxis, YAxis, Points: [{XAxis, YAxis}]} 对象；revenue 插件把 signing_bonus_trend
  当数组遍历（合计恒为 0）且未把该趋势写进缓存。这里在本脚本里逐月重取一次明细，
  回填 signing_bonus_trend 并按其 Points 重算 signing_bonus_sum，保证入库/看板口径正确。

运行要求（与工作台自身的 `python -m revenue --task` 相同）：
  - 本机已安装「汽水音乐发布工作台」源码（core/ + plugins/revenue/）
  - 该工作台已登录你自己的真实音乐人账号，浏览器会话可用（带 CDP 调试端口，如 9222）
  - 工作目录 = 工作台源码根目录，PYTHONPATH 包含 core 与 plugins/revenue
    （控制台会自动设置 PYTHONPATH 并把 cwd 设为工作台目录）

用法:
    python dump_cache.py --out D:\\git\\data\\revenue_cache.json

退出码: 0 = 采集成功(ok=true)；1 = 接口失败或登录态失效；其它 = 运行异常
"""
import argparse
import json
import os
import sys


def _trend_points(trend):
    if isinstance(trend, dict):
        pts = trend.get("Points")
        if pts is None:
            pts = trend.get("points")
        return pts if isinstance(pts, list) else []
    if isinstance(trend, list):
        return trend
    return []


def _point_amount(pt):
    if not isinstance(pt, dict):
        return None
    for k in ("YAxis", "yAxis", "value", "amount"):
        if pt.get(k) is not None:
            try:
                return float(pt.get(k))
            except (TypeError, ValueError):
                return None
    return None


def enrich_cash_income(data):
    """回填 signing_bonus_trend 并重算 signing_bonus_sum（真实 API 下修复插件口径）。"""
    try:
        months = ((data or {}).get("cash_income") or {}).get("months") or []
    except Exception:
        months = []
    if not months:
        return data
    try:
        from qishui_core import api as qapi
        from qishui_core import store as qstore
    except Exception:
        return data
    try:
        _uid, _d, port = qstore.resolve()
    except Exception:
        port = 0
    port = int(port or 0) or None
    filled = 0
    for m in months:
        if not isinstance(m, dict) or not m.get("month"):
            continue
        # 已有 signing 趋势就不再重复请求
        if m.get("signing_bonus_trend") is not None:
            continue
        try:
            det = qapi.cash_income_detail(str(m["month"]), port=port)
        except Exception:
            continue
        if not isinstance(det, dict):
            continue
        rt = det.get("royalty_trend")
        st = det.get("signing_bonus_trend")
        if rt is not None:
            m["royalty_trend"] = rt
        if st is not None:
            m["signing_bonus_trend"] = st
        # 用 Points 重算签约激励合计（插件把对象当列表遍历，合计恒为 0）
        spts = _trend_points(st)
        if spts:
            total = 0.0
            seen = False
            for p in spts:
                v = _point_amount(p)
                if v is not None:
                    total += v
                    seen = True
            if seen:
                m["signing_bonus_sum"] = round(total, 2)
        elif st is not None:
            m.setdefault("signing_bonus_sum", 0)
        filled += 1
    if filled:
        print("enrich: refreshed %d month(s) signing_bonus_trend / sum" % filled)
    return data


def main(argv=None):
    parser = argparse.ArgumentParser(description="汽水音乐收益数据采集桥接脚本")
    parser.add_argument("--out", required=True, help="输出的 JSON 文件路径")
    args = parser.parse_args(argv)

    from qishui_core import standalone as SA
    from revenue.plugin import RevenuePlugin

    meta = SA.load_meta()
    ctx, host = SA.make_ctx("revenue", meta, with_scheduler=False)
    try:
        plugin = RevenuePlugin()
        plugin.setup(ctx)
        data = plugin.run_task()
    finally:
        try:
            host.stop()
        except Exception:
            pass

    if not isinstance(data, dict):
        data = {"ok": False, "errors": ["run_task() returned non-dict"]}

    if data.get("ok"):
        try:
            data = enrich_cash_income(data)
        except Exception as exc:  # noqa: BLE001
            print("enrich skipped: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)

    out = os.path.abspath(args.out)
    parent = os.path.dirname(out)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)

    ok = bool(data.get("ok"))
    errs = data.get("errors") or []
    print("collected_at:", data.get("collected_at"))
    print("ok:", ok, "| errors:", ", ".join(map(str, errs)) if errs else "(none)")
    print("saved:", out)
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print("采集桥接失败: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        sys.exit(2)
