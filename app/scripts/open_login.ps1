# 启动带 CDP 调试端口的浏览器并打开汽水音乐创作者后台（登录窗口）
# 控制台「开始采集」时会自动探测 9222 端口并复用这里的登录态。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File app\scripts\open_login.ps1
#   powershell -ExecutionPolicy Bypass -File app\scripts\open_login.ps1 -Workbench "D:\qishui-workbench" -Port 9222
param(
  [string]$Workbench = "D:\qishui-workbench",
  [int]$Port = 9222
)

$ErrorActionPreference = "Stop"

$candidates = @(
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Microsoft\Edge\Application\msedge.exe",
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $browser) {
  Write-Host "[错误] 未找到 Edge / Chrome 浏览器，请先安装 Microsoft Edge。"
  exit 1
}

$profile = Join-Path $Workbench "browser\acct$Port"
New-Item -ItemType Directory -Force $profile | Out-Null

Write-Host "浏览器  : $browser"
Write-Host "CDP 端口: $Port"
Write-Host "Profile : $profile"
Write-Host "请在打开的窗口中扫码登录汽水音乐创作者后台（music.douyin.com/console）"
Write-Host "登录完成后，回到控制台点击「开始采集」即可（会自动复用这个窗口的登录态）。"
Start-Process -FilePath $browser -ArgumentList @(
  "--remote-debugging-port=$Port",
  "--user-data-dir=$profile",
  "https://music.douyin.com/console"
)
