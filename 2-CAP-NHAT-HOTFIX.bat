@echo off
chcp 65001 >nul
title ZaloKC Bot - Cap Nhat Hotfix
if "%~1"=="" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\apply-hotfix.ps1"
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\apply-hotfix.ps1" -HotfixZip "%~1"
)
echo.
pause
