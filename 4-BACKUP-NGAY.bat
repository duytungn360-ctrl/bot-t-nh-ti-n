@echo off
chcp 65001 >nul
title ZaloKC Bot - Backup Database Ngay
node "%~dp0deploy\backup-db.mjs"
echo.
pause
