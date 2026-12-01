@echo off
chcp 65001 >nul
title ZaloKC Bot - Cap Nhat Online Tu GitHub
if /I "%~1"=="--setup" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\update-from-github.ps1" -Reconfigure
) else if /I "%~1"=="--force" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\update-from-github.ps1" -Force
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy\update-from-github.ps1"
)
echo.
pause
