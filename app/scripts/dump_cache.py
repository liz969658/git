# -*- coding: utf-8 -*-
"""dump_cache.py — 采集桥接脚本：调用「汽水音乐发布工作台」的 revenue 插件 collect，
把结构化结果保存为 JSON 文件（供控制台入库 / 看板使用）。

运行要求（与工作台自身的 `python -m revenue --task` 完全相同）：
  - 本机已安装「汽水音乐发布工作台」源码（core/ + plugins/revenue/）
  - 该工作台已登录你自己的真实音乐人账号，浏览器会话可用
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
