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


def clear_cookie_cache():
    """清掉 API 层的 Cookie 缓存，强制下次从浏览器取最新登录态。

    场景：登录过期后重新扫码，浏览器里的 Cookie 已更新，但 qishui_core.api 的
    6 小时缓存文件还是旧的（会继续报 user but not login）。每次采集前清一次最稳妥。
    """
    try:
        import glob
        from qishui_core import paths as qpaths
        for fp in glob.glob(os.path.join(qpaths.DATA_ROOT, "_cookie_cache*.json")):
            try:
                os.remove(fp)
            except Exception:
                pass
    except Exception:
        pass


def _fill_uid(data):
    """插件上下文 uid 为空时，从浏览器实时 Cookie 里取 uid_tt 作为账号标识。"""
    try:
        if data.get("uid"):
            return data
        from qishui_core import auth as qauth
        p = qauth.find_port()
        if not p:
            return data
        ck = qauth.live_cookies(p)
        uid = qauth.uid_from(ck)
        if uid:
            data["uid"] = uid
            print("uid:", uid)
    except Exception:
        pass
    return data


def _login_failure_reason(data):
    """识别「登录失效但仍返回 ok=true」的情形（接口原始 errMsg: user but not login）。

    合法账号即使收益为 0，settlement 金额也是 0.0 而不是 None；若 settlement 全 null、
    月度全部 ok=False、home 也全空，且原始报错含 login / 登录 字样，则按失败处理。
    """
    if not isinstance(data, dict):
        return None
    s = data.get("settlement") or {}
    raw = s.get("raw") if isinstance(s, dict) else None
    msg = ""
    code = None
    if isinstance(raw, dict):
        msg = str(raw.get("errMsg") or raw.get("message") or "")
        code = raw.get("statusCode")
    months = ((data.get("cash_income") or {}).get("months") or [])
    has_month = any(isinstance(m, dict) and m.get("ok") for m in months)
    has_settle = isinstance(s, dict) and any(
        s.get(k) is not None for k in
        ("cumulative_income", "withdrawable", "withdrawn", "last_period_income"))
    home = data.get("home") or {}
    has_home = isinstance(home, dict) and any(
        home.get(k) not in (None, "") for k in ("cash_income", "full_song_count", "luna_popularity"))
    if has_settle or has_month or has_home:
        return None
    low = msg.lower()
    if "login" in low or "登录" in msg or code in (30000, 401, 40100):
        return msg or "user not login"
    if "login" in json.dumps(raw or {}, ensure_ascii=False).lower():
        return "user not login"
    return "接口未返回有效数据（可能是登录态失效）"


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

    clear_cookie_cache()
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

    # 插件在登录失效时可能仍返回 ok=true 且数值全 null —— 这里纠正为失败
    if data.get("ok"):
        reason = _login_failure_reason(data)
        if reason:
            data["ok"] = False
            data["errors"] = list(data.get("errors") or []) + ["login: " + reason]
            print("login-check: 登录态可能已失效（%s），已按失败处理" % reason)

    if data.get("ok"):
        data = _fill_uid(data)
        try:
            data = enrich_cash_income(data)
        except Exception as exc:  # noqa: BLE001
            print("enrich skipped: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)

    out = os.path.abspath(args.out)
    parent = os.path.dirname(out)
    if parent:
        os.makedirs(parent, exist_ok=True)

    ok = bool(data.get("ok"))
    errs = data.get("errors") or []
    fail_path = out + ".last_failure.json"
    if ok:
        with open(out, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        try:
            if os.path.exists(fail_path):
                os.remove(fail_path)
        except Exception:
            pass
        saved_to = out
    else:
        # 采集失败时不覆盖上一次成功的缓存；失败详情写到 *.last_failure.json 供控制台解析
        try:
            with open(fail_path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
        except Exception:
            pass
        saved_to = fail_path

    print("collected_at:", data.get("collected_at"))
    print("ok:", ok, "| errors:", ", ".join(map(str, errs)) if errs else "(none)")
    print("saved:", saved_to, "(采集成功)" if ok else "(采集失败，保留原缓存)")
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print("采集桥接失败: %s: %s" % (type(exc).__name__, exc), file=sys.stderr)
        sys.exit(2)
