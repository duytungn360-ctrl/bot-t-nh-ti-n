@echo off
chcp 65001 >nul
title ZaloKC Bot - Cai Dat Go-Live VPS
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\setup-vps.ps1"
echo.
pause
