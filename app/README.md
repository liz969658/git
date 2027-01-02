# 汽水音乐收益数据池 · 本地控制台

用浏览器操作的本地软件：**采集 → 入库 → 看板 → 定时任务**，把 `db/` 里的表结构和 `db/USAGE.md` 的流程变成点点鼠标就能跑的界面。

![总览看板（示例数据）](docs/screenshot-dashboard.png)

> 数据入口 = 汽水音乐创作者后台的**真实登录会话**（「汽水音乐发布工作台」`ctx.api`），不提供免登录/批量账号采集。

## 快速开始

```powershell
cd D:\git\app
npm install          # 仅首次（安装 pg / mysql2 两个驱动）
node server.mjs --open
```

或 Windows 下直接**双击 `app\start.cmd`**（自动装依赖、启动服务并打开浏览器）。

- 访问地址：http://127.0.0.1:8787/ （只监听回环地址，仅本机可访问）
- 配置文件：`data/app-config.json`（首次保存设置时生成，`data/` 已 gitignore）
- 数据缓存：`data/revenue_cache.json`（采集输出）
- 运行日志：`data/runs.jsonl`

要求：Node.js 20+（当前机器 v24）。**不需要安装 Python**（除非要跑采集，采集依赖工作台自带的 Python 环境）。

## 工作台源码目录怎么填（首次必看）

控制台设置里的「**工作台源码目录**」要填的是「汽水音乐创作者工作台」的开源源码工作区根目录（不是汽水音乐客户端 `Soda Music` 的安装目录，也不是控制台自己的 `app` 目录）。目录里至少要有：

```
<工作台目录>\
├─ core\qishui_core\__init__.py            ← 内核仓库 qishui-core
├─ plugins\revenue\plugin.json             ← 收益插件 qishui-plugin-revenue
├─ plugins\revenue\revenue\plugin.py
├─ host\qishui_host\main.py                ←（可选）宿主 qishui-host，开 GUI 才需要
└─ plugins\account\...                     ←（可选）账号与登录插件 qishui-plugin-account
```

对应填写：

| 设置项 | 填什么 |
|---|---|
| 工作台源码目录 | 上面这个根目录，例如 `D:\qishui-workbench` |
| Python 命令 | 装好 `requests` 与 `websocket-client` 的 `python.exe` 完整路径，例如 `D:\qishui-workbench\python\python.exe` |
| PYTHONPATH | 保持默认 `core;plugins/revenue`（相对工作台目录） |

源码来源（MIT 开源，逐个下载后用目录名放好即可）：

- https://github.com/604665656/qishui-core → `core\`
- https://github.com/604665656/qishui-plugin-revenue → `plugins\revenue\`
- https://github.com/604665656/qishui-host → `host\`（可选）
- https://github.com/604665656/qishui-plugin-account → `plugins\account\`（可选）

**本机已装配好**：工作台在 `D:\qishui-workbench`，Python 3.12.10 在 `D:\qishui-workbench\python\python.exe`（已装 `requests`、`websocket-client`），控制台设置已填好。

### 登录（采集的前提）

采集走的是**你的真实音乐人账号登录态**：插件从本机带调试端口的浏览器里取 Cookie，不碰密码、不存密码。首次使用或登录过期时：

```powershell
powershell -ExecutionPolicy Bypass -File D:\git\app\scripts\open_login.ps1
```

它会用独立 profile 启动 Edge（CDP 端口 9222）并打开 `https://music.douyin.com/console` —— 在弹出的窗口里**扫码登录**，之后回到控制台点「开始采集」即可（会自动探测 9222 端口复用登录态；浏览器窗口保持打开即可）。

手动等价命令：`msedge.exe --remote-debugging-port=9222 --user-data-dir="D:\qishui-workbench\browser\acct9222" https://music.douyin.com/console`

## 功能页面

| 页面 | 做什么 |
|---|---|
| **总览** | 收益看板：累计收益/可提现/已提现/上期收益 KPI、近 6 个月「版税 + 签约激励」堆叠柱状图、收益来源占比环形图、流量来源构成（冷启动 vs 打歌视频）环形图、流量与互动数据。可切换「示例数据」预览。 |
| **数据采集** | 一键调用工作台插件采集（`scripts/dump_cache.py`），实时显示输出日志；也支持直接导入已有的 `revenue_cache.json` 文件。 |
| **数据入库** | 把采集结果按第 3 节映射写入数据库。支持「测试连接」「预演（不写库）」「入库到数据库」；结果按表显示行数。重复入库幂等（同一天快照覆盖、趋势按主键 upsert）。 |
| **设置** | 工作台目录 / Python 命令、account_id、数据库连接（PostgreSQL / MySQL / TiDB / StarRocks / ClickHouse）、mTLS 证书路径、定时任务开关与时间。 |
| **运行日志** | 最近 50 次采集/入库/连接测试/定时任务的记录。 |

## 支持的数据库与 mTLS

- 引擎：`postgresql`、`mysql`、`tidb`、`starrocks`（mysql2 协议）、`clickhouse`（HTTP 接口 8123，TLS 时 8443）
- 端口默认：5432 / 3306 / 4000 / 9030 / 8123
- **首次使用务必先建表**：在目标库执行 `db/<引擎>/001_init.sql`（PostgreSQL、MySQL·TiDB、StarRocks、ClickHouse 四套，表结构一致）
- 入库写入 6 张事实表 + `ops_ingest_run`（每次入库自动记一条）
- mTLS：在「设置 → 数据库」勾选启用后，证书默认取 `certs/ca.crt`、`certs/client.crt`、`certs/client.key`（就是前面签好的那套）；可改路径、可关闭「校验证书」做本地调试

> 逐歌明细表（`fact_song_revenue_daily` / `fact_song_traffic_daily`）仍需按 `db/USAGE.md` 由导出的逐歌文件导入，控制台目前覆盖 5 个后台接口的聚合数据。
>
> 入库时会自动登记 `dim_account`（`account_id` 取自设置，`platform_account_id` 取缓存中的 `uid`），无需手动插入维度行。

### 本机已装配的本地 PostgreSQL（v1.0 现状）

本机已装好便携版 PostgreSQL 17.6（`D:\qishui-pg`），并按 `db/postgresql/001_init.sql` 建好 15 张表；已启用 **mTLS**（服务端证书 `certs/service.crt`，要求客户端证书 `certs/client.crt` + 密码登录），控制台数据库设置已自动填好：

| 项 | 值 |
|---|---|
| 引擎 / 地址 | PostgreSQL · `127.0.0.1:5432` |
| 数据库 / 用户 | `qishui_pool` / `pool` |
| mTLS | 开启（`certs/ca.crt`、`certs/client.crt`、`certs/client.key`，校验证书） |

- **启动 / 停止 / 状态**：`powershell -ExecutionPolicy Bypass -File app\scripts\local_pg.ps1 -Action start|stop|status`（也可双击 `D:\qishui-pg\start-db.cmd` / `stop-db.cmd`）
- **连接信息（含密码）**：本机 `D:\qishui-pg\pg-credentials.txt`，勿外传
- **重启电脑后 PostgreSQL 不会自动启动**，需要先执行 start 命令；控制台若提示连接被拒，多半就是数据库没启动
- 想换 MySQL / TiDB / StarRocks / ClickHouse：在「设置 → 数据库」改引擎、地址和账号即可（记得先执行对应 DDL）

## 远程访问（局域网 / 公网）

默认仅监听 `127.0.0.1`（本机免令牌）。要跨设备访问：

```powershell
# 开启远程访问（自动生成访问令牌并写入 data/app-config.json 的 remote.token）
node D:\git\app\server.mjs --host 0.0.0.0
# 也可自定义令牌：--host 0.0.0.0 --token 你的令牌
```

- 启动输出会打印**局域网地址**（形如 `http://192.168.x.x:8787/?token=…`）。远程访问必须在 URL 带 `?token=…`（首次访问会种 30 天 Cookie 并跳转到不含 token 的地址），或在请求头带 `X-Auth-Token`；无令牌的 API 请求返回 401，浏览器打开会显示令牌输入页。
- 本机 `http://127.0.0.1:8787/` 仍免令牌（回环直连、无代理转发头时豁免）；公网隧道/局域网访问一律要求令牌。
- **局域网访问（同 Wi-Fi 首选，最稳最快）**：其他电脑/手机打开 `http://<本机局域网IP>:8787/?token=令牌`。本机 Windows 防火墙已放行 `node.exe` 入站（规则 `Node.js JavaScript Runtime`，Public 配置，实测局域网请求 ~85ms）。换 Wi-Fi 或换 IP 后地址跟着变（看服务启动输出里的「远程地址」）。若换机器后打不开，需要管理员放行一次入站 8787：`New-NetFirewallRule -DisplayName "qishui-console-8787" -Direction Inbound -LocalPort 8787 -Protocol TCP -Action Allow`。
- **公网访问（临时，出门在外用）**：免费隧道都有时效/限流，适合临时共享，按推荐顺序：
  1. **Cloudflare 快速隧道（cloudflared，地址较稳不限时）**：`D:\qishui-tunnel\cloudflared.exe tunnel --url http://127.0.0.1:8787 --no-autoupdate --protocol http2`（本机已内置 exe，也可双击 `D:\qishui-tunnel\start-tunnel-cloudflared.cmd`）；输出 `https://xxx.trycloudflare.com` 即公网地址，访问时加 `?token=令牌`。Cloudflare 可能对免费快速隧道限流（状态 429），稍后重试即可。
  2. localhost.run：`ssh -T -o StrictHostKeyChecking=no -o UserKnownHostsFile=D:\qishui-tunnel\known_hosts -R 80:127.0.0.1:8787 nokey@localhost.run`（`start-tunnel-lhr.cmd`）—— 免费线路会限速、域名会轮换，实测被限到 60 秒/请求后不可用，仅作备用。
  3. Serveo：`ssh -T -R 80:127.0.0.1:8787 serveo.net`（`start-tunnel-serveo.cmd`）—— 匿名隧道仅 10 分钟有效、浏览器首次打开还有提示页，仅应急。
  - 想要长期稳定的公网地址：建议自备域名/VPS 用 cloudflared named tunnel 或 frp。
  - 隧道换了地址后：把新地址（含 token）更新到浏览器插件弹窗「控制台地址」即可。
- 安全：访问令牌等同控制台密码（可触发采集、入库、改配置），**不要把带 token 的链接发到公开场合**；泄露后修改 `data/app-config.json` 的 `remote.token` 并重启服务即可。

## 浏览器插件（一键登录 · 自动采集 · 打开看板）

`browser-extension/` 是 Edge/Chrome 扩展（Manifest V3），详见 [browser-extension/README.md](../browser-extension/README.md)：

1. 打开 `edge://extensions` → 打开「开发人员模式」→「加载解压缩的扩展」→ 选择 `D:\git\browser-extension`
2. 点插件图标 → 弹窗已预填当前公网控制台地址（含 token；隧道换地址后把新地址粘贴保存即可；也可填局域网地址）
3. 点 **「一键登录并采集」** → 自动打开汽水音乐创作者后台 → 你扫码登录 → 插件自动读取 Cookie 同步到控制台（`POST /api/login/session`）→ 触发采集（`POST /api/collect`）→ 自动打开控制台看板显示数据

登录可在你日常浏览器完成；采集时控制台会在「CDP 浏览器登录态」与「插件同步的 Cookie」之间择优使用（会真实调一次接口验证谁有效），两者都没有则提示重新登录。

## 收藏 / 后台常驻运行

- 登录态会过期（平台会话失效后接口返回 `user but not login`，浏览器页面也会跳回登录页）：此时控制台会明确提示「登录态已失效」，**不会覆盖上一次成功的缓存**；重新运行 `app\scripts\open_login.ps1` 扫码登录即可。
- 采集需要本机「汽水音乐发布工作台」已安装、已登录你的音乐人账号、浏览器会话可用：
  设置里填写「工作台源码目录」与 Python 命令（可用工作台自带 python），工具会以该目录为 cwd、`PYTHONPATH=core;plugins/revenue` 运行桥接脚本（等价于 `python -m revenue --task`，只是额外把结果导出成 JSON）。
- 应用内**定时任务**：设置里启用并选时间，到点自动「采集 → 入库」（应用需保持运行；状态存 `data/scheduler-state.json`，同一天只跑一次）。
- 也可以让 Windows 任务计划程序定时执行 `node D:\git\app\server.mjs --port 8787`? 不需要——更简单的做法：
  ```powershell
  # 每天 09:00 以无窗口方式拉起控制台一次（会顺带触发到点自动任务）
  schtasks /Create /SC DAILY /ST 09:00 /TN "QishuiRevenueConsole" /TR "cmd /c cd /d D:\git\app && node server.mjs"
  ```
  若只想无界面自动跑，也可以直接用 `db/USAGE.md` 第 7 节的命令行方式。

## 与仓库其它文件的关系

- `app/scripts/dump_cache.py`：采集桥接脚本（与 `db/USAGE.md` 第 3 节同逻辑，参数化输出路径）
- `db/ingest_example.py`：Python 版 PostgreSQL 入库参考；控制台内置的 Node 入库层支持 5 种引擎，语义与它一致
- `db/README.md` / `db/USAGE.md`：表结构设计 + 命令行使用手册 + 查询示例
- `certs/`：mTLS 证书（已 gitignore）

## 安全说明

- 默认只监听 `127.0.0.1`（仅本机可访问）；使用 `--host 0.0.0.0` 开启远程时会强制要求访问令牌（自动生成并保存在 `data/app-config.json` 的 `remote.token`），本机回环直连免令牌
- 访问令牌等同控制台密码：可触发采集/入库/改数据库配置/读收益数据。**不要公开分享带 `?token=` 的链接**；泄露后修改 `remote.token` 并重启服务
- 公网隧道（localhost.run / serveo）是临时转发：关掉隧道进程或重启电脑后地址失效；对安全性要求更高时请用自建域名 + cloudflared named tunnel 等方案
- 数据库密码保存在 `data/app-config.json` 明文（本地文件），`data/`、`certs/` 均已 `.gitignore`，不会进仓库
- 收益数据缓存 `data/revenue_cache.json` 同样在 gitignore 内

## 自检测试

服务启动后（另开一个终端）：

```powershell
cd D:\git\app
npm run test:unit        # 单元测试：趋势形状解析（对象 Points / 数组）/ 摘要汇总 / 入库数据集（无需服务）
npm test                 # 接口冒烟测试（静态页面 / 看板 / 配置 / 预演 / 导入 / 错误路径 / 日志）
npm run test:advanced    # 采集容错 / mTLS 证书校验 / 定时任务触发（会临时改配置并自动恢复）
npm run test:ui          # 真实浏览器交互测试（无头 Edge/Chrome + CDP，页面点击与状态校验）
```

> 测试会通过接口写入 `data/revenue_cache.json`（合成示例数据，位于 gitignore 的 data/ 内）。
> `test:ui` 需要本机有 Edge/Chrome，可用 `BROWSER_PATH` 指定浏览器路径。

## 常见问题

| 现象 | 处理 |
|---|---|
| `采集失败：无法启动 Python 命令` | 设置里把 Python 换成可用的解释器路径（例如工作台自带的 python.exe） |
| `采集失败：请确认工作台已登录…` | 先手动打开工作台登录音乐人账号、确保浏览器会话正常，再点采集；看输出日志里的具体报错 |
| `采集失败：登录态已失效（user but not login）` | 平台会话过期。运行 `powershell -ExecutionPolicy Bypass -File app\scripts\open_login.ps1` 在弹出的 Edge 窗口重新扫码登录，然后重试采集（采集脚本每次会自动清掉旧 Cookie 缓存；若仍提示，可手动删除 `D:\qishui-workbench\_cookie_cache*.json` 后重试） |
| 控制台提示「数据库连接失败（ECONNREFUSED）」 | 本地 PostgreSQL 没启动：运行 `powershell -ExecutionPolicy Bypass -File app\scripts\local_pg.ps1 -Action start` |
| 入库提示「外键约束失败」 | 正常会自动登记 `dim_account`；若仍失败，多半是 `account_id` 与已有账号记录冲突，可换一个 `account_id` 或检查 `dim_account` 表 |
| `数据表不存在` | 先执行对应 `db/<引擎>/001_init.sql` 建表 |
| `缺少数据库驱动依赖` | 在 `app` 目录执行 `npm install` |
| 端口被占用 | `node server.mjs --port 8790 --open` |
| 页面显示「示例数据」 | 点击横幅上的「退出示例」回到真实数据；示例数据是合成演示数字，不写入数据库（入库前请切回真实数据） |
| 远程设备打不开控制台 | 确认用 `--host 0.0.0.0` 启动、URL 带 `?token=…`；局域网不通多半是 Windows 防火墙拦了入站 8787（需管理员放行或改用公网隧道）；公网隧道地址重启后会变 |
| 公网地址变了 / 打不开 | 免费隧道会轮换/限流：优先用局域网地址；需要公网时用 `D:\qishui-tunnel\start-tunnel-cloudflared.cmd`（或 start-tunnel-lhr.cmd）重新建立，把新地址粘贴到浏览器插件弹窗「控制台地址」保存；最新地址可看控制台启动输出或 `D:\qishui-tunnel\说明.txt` |
| 浏览器插件显示"不可达" | 检查控制台是否在运行；确认弹窗里的控制台地址是最新的（含 token）；隧道进程是否还开着 |
