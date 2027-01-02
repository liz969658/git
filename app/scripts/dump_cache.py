# -*- coding: utf-8 -*-
"""dump_cache.py — 采集桥接脚本：调用「汽水音乐发布工作台」的 revenue 插件 collect，
把结构化结果保存为 JSON 文件（供控制台入库 / 看板使用）。

登录态来源（两种，自动二选一）：
  1. 本机有带 CDP 调试端口的浏览器（open_login.ps1 拉起）：每次采集前清掉旧 Cookie 缓存并
     强制从浏览器取最新登录态，避免重新扫码后仍用 6 小时旧缓存。
  2. 没有 CDP 浏览器：使用「浏览器插件 / 外部同步」写入的 Cookie 缓存
     （控制台 POST /api/login/session → 工作台目录的 _cookie_cache*.json）。

其他补全（不改插件源码）：
  - 从实时 Cookie 取 uid 回填到结果（插件 ctx.uid 为空时）。
  - qishui_core.api.cash_income_detail 的 royalty_trend / signing_bonus_trend 是
    {Name, XAxis, YAxis, Points: [{XAxis, YAxis}]} 对象；插件把 signing_bonus_trend 当数组
    遍历（合计恒为 0）且未写进缓存 —— 这里逐月重取一次明细，回填并按 Points 重算合计。
  - 识别「登录失效但插件仍返回 ok=true」的情况并按失败处理；失败不覆盖上次成功缓存。

运行要求：本机已安装工作台源码（core/ + plugins/revenue/）与可用 Python（requests、websocket-client）。
用法: python dump_cache.py --out D:\\git\\data\\revenue_cache.json
退出码: 0 = 采集成功(ok=true)；1 = 采集失败；2 = 运行异常
"""
import argparse
import glob
import json
import os
import sys
import time


# ------------------------------ 登录态缓存工具 ------------------------------

def _write_cookie_cache(ck, source="browser", ts=None):
    """把 Cookie 写入工作台数据根的缓存文件（port 0 与 9222 两份，供 qishui_core.api 读取）。"""
    try:
        from qishui_core import paths as qpaths
        now = int(ts if ts is not None else time.time())
        payload = {
            "ck": ck,
            "ts": now,
            "port": 9222,
            "at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now)),
            "source": source,
        }
        text = json.dumps(payload)
        for fn in ("_cookie_cache.json", "_cookie_cache_9222.json"):
            with open(os.path.join(qpaths.DATA_ROOT, fn), "w", encoding="utf-8") as f:
                f.write(text)
        return True
    except Exception:
        return False


def _read_synced_cookie(max_age=6 * 3600):
    """读取未过期的同步 Cookie 缓存，返回 (ck, ts)；没有则 ("", 0)。"""
    best_ck, best_ts = "", 0.0
    try:
        from qishui_core import paths as qpaths
        for fn in ("_cookie_cache_9222.json", "_cookie_cache.json"):
            fp = os.path.join(qpaths.DATA_ROOT, fn)
            try:
                with open(fp, encoding="utf-8") as f:
                    o = json.load(f)
                ts = float(o.get("ts") or 0)
                ck = o.get("ck") or ""
                if ck and time.time() - ts < max_age and ts >= best_ts:
                    best_ck, best_ts = ck, ts
            except Exception:
                continue
    except Exception:
        pass
    return best_ck, best_ts


def _probe_cookie_valid(ck):
    """把候选 Cookie 写入缓存并真实调用一次接口，判断登录态是否有效。"""
    try:
        _write_cookie_cache(ck, "probe")
        from qishui_core import api as qapi
        r = qapi.settlement_overview(port=0)
        raw = r.get("raw") or {}
        if raw.get("errMsg"):
            return False
        return r.get("cumulative_income") is not None
    except Exception:
        return False


def refresh_login_session():
    """决定本次采集的登录态来源并写好 Cookie 缓存：'browser' / 'cache' / 'none'。

    - 只有 CDP 浏览器：用浏览器最新 Cookie（清掉旧缓存，解决重新扫码后仍用旧缓存的问题）。
    - 只有外部同步缓存（浏览器插件）：保留同步缓存（无 CDP 浏览器也能采集）。
    - 两者都有且不一致：各自真实调一次接口探测，谁有效用谁（避免旧 CDP 会话覆盖掉新登录的同步缓存）。
    """
    browser_ck = ""
    try:
        from qishui_core import auth as qauth
        p = qauth.find_port()
        if p:
            try:
                browser_ck = qauth.cookies_from_browser(p) or ""
            except Exception:
                browser_ck = ""
    except Exception:
        browser_ck = ""
    synced_ck, synced_ts = _read_synced_cookie()

    if browser_ck and synced_ck:
        if browser_ck == synced_ck:
            _write_cookie_cache(browser_ck, "browser")
            return "browser"
        if _probe_cookie_valid(browser_ck):
            _write_cookie_cache(browser_ck, "browser")
            return "browser"
        if _probe_cookie_valid(synced_ck):
            _write_cookie_cache(synced_ck, "cache", ts=synced_ts)
            return "cache"
        _write_cookie_cache(browser_ck, "browser")
        return "browser"
    if browser_ck:
        _write_cookie_cache(browser_ck, "browser")
        return "browser"
    if synced_ck:
        # 保留原 ts（不无限延长有效期），仅确保两份缓存文件一致
        _write_cookie_cache(synced_ck, "cache", ts=synced_ts)
        return "cache"
    return "none"


# ------------------------------ 数据补全工具 ------------------------------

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


def _fill_uid(data):
    """插件上下文 uid 为空时，从浏览器实时 Cookie（或已同步的 Cookie 缓存）里取 uid_tt。"""
    try:
        if data.get("uid"):
            return data
        from qishui_core import auth as qauth
        uid = ""
        # 先读已选定的 Cookie 缓存（refresh_login_session 已确保它是当前有效来源）
        try:
            from qishui_core import api as qapi
            ck = qapi.cookies(port=0)
            uid = qauth.uid_from(qauth.cookie_dict(ck))
        except Exception:
            uid = ""
        if not uid:
            p = qauth.find_port()
            if p:
                try:
                    uid = qauth.uid_from(qauth.live_cookies(p))
                except Exception:
                    uid = ""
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


# ------------------------------ 主流程 ------------------------------

def main(argv=None):
    parser = argparse.ArgumentParser(description="汽水音乐收益数据采集桥接脚本")
    parser.add_argument("--out", required=True, help="输出的 JSON 文件路径")
    args = parser.parse_args(argv)

    from qishui_core import standalone as SA
    from revenue.plugin import RevenuePlugin

    source = refresh_login_session()
    data = None
    if source == "browser":
        print("login-source: 本机 CDP 浏览器（已强制刷新 Cookie）")
    elif source == "cache":
        print("login-source: 外部同步的 Cookie 缓存（无 CDP 浏览器）")
    else:
        data = {
            "ok": False,
            "collected_at": None,
            "errors": ["login: 未检测到登录态（没有 CDP 浏览器，也没有同步的 Cookie 缓存）。"
                       "请运行 open_login.ps1 扫码登录，或使用浏览器插件一键登录同步"],
        }
        print("login-source: none（未检测到登录态）")

    if data is None:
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
