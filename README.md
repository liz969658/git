# git

汽水音乐收益数据池项目（连接池 + 收益数据建模）。

- [db/README.md](db/README.md) — 收益数据池表结构设计：PostgreSQL / MySQL·TiDB / ClickHouse / StarRocks 四套 DDL，含 Redis 键设计与 AI 向量层说明
- [db/USAGE.md](db/USAGE.md) — 使用手册：建表 → 采集 → 入库 → 查询 → 定时运行
- `db/ingest_example.py` — 入库示例脚本（revenue_cache.json → PostgreSQL 幂等 upsert）
- [`app/`](app/README.md) — **本地控制台软件（Node.js）**：浏览器界面完成采集 / 入库 / 看板 / 定时任务，支持 PostgreSQL / MySQL / TiDB / StarRocks / ClickHouse + mTLS，支持 `--host 0.0.0.0` 远程访问（访问令牌保护）+ 公网 SSH 隧道。启动：双击 `app/start.cmd` 或 `cd app && npm install && node server.mjs --open`
- [`browser-extension/`](browser-extension/README.md) — **浏览器插件（Edge/Chrome，Manifest V3）**：一键跳转汽水音乐创作者后台扫码登录 → 自动同步登录态给控制台 → 触发采集 → 自动打开控制台看板
- `certs/` — 本地生成的 mTLS 证书包（已 gitignore，说明见 `certs/README.md`）
