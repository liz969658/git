@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 汽水音乐收益数据池 - 控制台

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 20 或更高版本：https://nodejs.org/
  pause
  exit /b 1
)

if not exist "node_modules\pg" (
  echo 首次运行：正在安装依赖（pg / mysql2）...
  call npm install --omit=dev --no-audit --no-fund
  if errorlevel 1 (
    echo [错误] 依赖安装失败，请检查网络后重试（也可在 app 目录手动执行 npm install）
    pause
    exit /b 1
  )
)

node server.mjs --open
if errorlevel 1 pause
