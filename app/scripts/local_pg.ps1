# 本机便携版 PostgreSQL 管理脚本（start / stop / status）
# 用法：
#   powershell -ExecutionPolicy Bypass -File app\scripts\local_pg.ps1 -Action status
#   powershell -ExecutionPolicy Bypass -File app\scripts\local_pg.ps1 -Action start
#   powershell -ExecutionPolicy Bypass -File app\scripts\local_pg.ps1 -Action stop
param(
  [ValidateSet("start", "stop", "status")]
  [string]$Action = "status",
  [string]$PgRoot = "D:\qishui-pg"
)

$ErrorActionPreference = "Stop"
$bin = Join-Path $PgRoot "pgsql\bin"
$data = Join-Path $PgRoot "data"
$log = Join-Path $PgRoot "postgres.log"

if (-not (Test-Path (Join-Path $bin "pg_ctl.exe"))) {
  Write-Host "[错误] 未找到便携版 PostgreSQL：$PgRoot（缺少 pgsql\bin\pg_ctl.exe）"
  exit 1
}
if (-not (Test-Path $data)) {
  Write-Host "[错误] 未找到数据目录：$data（需先 initdb）"
  exit 1
}

switch ($Action) {
  "start" {
    & (Join-Path $bin "pg_ctl.exe") -D $data -l $log -o "-p 5432" -w start
    Write-Host "PostgreSQL 已启动（127.0.0.1:5432，日志：$log）"
  }
  "stop" {
    & (Join-Path $bin "pg_ctl.exe") -D $data -m fast stop
    Write-Host "PostgreSQL 已停止"
  }
  "status" {
    & (Join-Path $bin "pg_ctl.exe") -D $data status
  }
}
