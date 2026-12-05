@echo off
chcp 65001 >nul
setlocal
title MusicDL 网页版
cd /d "%~dp0examples\claudeai-modern-web-music-player"
set "PYTHONUTF8=1"
set "PORT=5000"
echo 请在浏览器打开 http://127.0.0.1:%PORT%
echo 关闭此窗口即可停止服务，也可按 Ctrl+C。
"%~dp0.venv\Scripts\python.exe" app.py
if errorlevel 1 pause
