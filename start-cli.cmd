@echo off
chcp 65001 >nul
setlocal
title MusicDL 命令行版
cd /d "%~dp0"
set "PYTHONUTF8=1"
"%~dp0.venv\Scripts\musicdl.exe" %*
if errorlevel 1 pause
