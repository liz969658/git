# 汽水收益控制台 · 一键登录（浏览器插件）

Edge / Chrome 扩展（Manifest V3）。点一下：

1. 自动打开汽水音乐创作者后台 `https://music.douyin.com/console`，你扫码登录；
2. 登录成功后插件自动读取 `douyin.com` 的 Cookie，发送给控制台 `POST /api/login/session` 同步登录态；
3. 自动触发一次采集 `POST /api/collect`；
4. 自动打开控制台看板显示数据。

> 这样做的好处：登录在**你平时用的浏览器**里完成也行，不再要求必须用 `open_login.ps1` 启动的专用 Edge 窗口（控制台优先用同步进来的 Cookie 采集；若专用 Edge 窗口同时开着且登录有效，也会自动用它）。登录态同步最长有效 6 小时（与 `qishui_core.api` 的 Cookie 缓存一致）。

## 安装（Edge / Chrome 手动加载解压扩展）

1. 打开 `edge://extensions`（Chrome 用 `chrome://extensions`）
2. 打开左下角/右上角的 **开发人员模式**
3. 点 **加载解压缩的扩展**，选择本目录 `D:\git\browser-extension`
4. 固定到工具栏（可选）：点工具栏拼图图标 → 把「汽水收益控制台 · 一键登录」钉住

## 使用

1. 确保**控制台在运行**且地址可从你的浏览器访问：
   - 本机：`http://127.0.0.1:8787/`（免令牌）
   - 局域网：`http://192.168.x.x:8787/?token=…`（需令牌）
   - 公网隧道：`https://xxx.lhr.life/?token=…`（需令牌，地址重启隧道后会变）
2. 点插件图标 → 弹窗里 **控制台地址** 默认已填好当前**局域网地址**（`http://192.168.x.x:8787/?token=…`，同 Wi-Fi 下最快最稳）。换 Wi-Fi/换 IP，或出门在外想用公网隧道时，把控制台给出的新「远程地址」粘贴到输入框点「保存地址」即可（公网隧道重启后地址会变）。
3. 点 **「一键登录并采集」**：
   - 新标签页打开汽水音乐创作者后台；
   - 用抖音 App 扫码登录；
   - 登录成功页面跳进创作者后台后（约 2–3 秒），插件自动同步登录态 → 采集 → 打开控制台看板（新标签页）；
   - 弹窗会显示「上次一键登录成功：… 已同步登录态并完成采集」。
4. 如果只是想在已登录状态下看数据，点 **「打开控制台」** 即可。

## 控制台接口（插件调用）

| 接口 | 用途 |
|---|---|
| `POST /api/login/session` `{cookie: "name=value; …"}` | 把浏览器 Cookie 同步到控制台（写入工作台 `_cookie_cache*.json`，最长 6 小时） |
| `POST /api/collect` | 触发采集（会用同步的 Cookie；若专用 CDP 浏览器登录也有效会择优使用） |
| `GET /api/status` | 弹窗显示控制台是否在线、是否有缓存 |
| `GET /api/login/status` | 查询 CDP 浏览器/同步缓存的登录状态（供调试） |
| `POST /api/login/launch` | 在控制台所在电脑上打开 `open_login.ps1` 登录窗口（供调试/本机使用） |

远程访问控制台时需要在请求头带 `X-Auth-Token: <令牌>`（或 URL 带 `?token=`）；本机 127.0.0.1 访问免令牌。

## 权限说明

- `tabs`：打开/监听汽水音乐登录页标签，登录成功后打开控制台看板
- `storage`：保存控制台地址、上次登录结果
- `cookies`：读取 `douyin.com` 的登录 Cookie（仅用于同步给你自己的控制台）
- `host_permissions`：`music.douyin.com` 及控制台地址（默认公网隧道/局域网；范围放宽是为了适配你填任意控制台地址）

## 说明与限制

- 插件**不采集密码**，登录完全在汽水音乐官方页面完成；Cookie 只发给你在弹窗里配置的控制台地址。
- 控制台地址含访问令牌 `?token=…`，请勿把插件配置/地址分享给别人。
- 登录态失效后重新点「一键登录并采集」扫码即可。
- 免费公网隧道各有局限：**Cloudflare 快速隧道**（cloudflared）地址较稳但可能遇到 429 限流；**localhost.run** 会轮换域名并限速；**Serveo** 匿名隧道仅 10 分钟有效。它们只适合临时共享；同一局域网请优先用局域网地址（本机已放行 node 入站，实测很快）。想长期稳定的公网地址需自备域名/服务器（cloudflared named tunnel、frp 等）。

## 开发自检

```powershell
node --check D:\git\browser-extension\background.js
node --check D:\git\browser-extension\popup.js
node D:\git\browser-extension\tests\url-logic.test.mjs
```

`tests/url-logic.test.mjs` 校验登录成功 URL 判断、地址解析等纯逻辑（不依赖浏览器）。
