@echo off
chcp 65001 >nul
title ZaloKC Bot - Trang Thai He Thong
echo ======================================================
echo       ZaloKC Bot - KIEM TRA TRANG THAI 24/7
echo ======================================================
call pm2 status
echo.
echo --- Kiem tra API & Zalo ---
powershell -NoProfile -Command "try { $h = Invoke-RestMethod 'http://127.0.0.1:4000/api/health' -TimeoutSec 3; $z = Invoke-RestMethod 'http://127.0.0.1:4000/api/zalo/status' -TimeoutSec 3; Write-Host ('Server Health : OK (' + $h.time + ')') -ForegroundColor Green; Write-Host ('Zalo Bot      : ' + $z.state + ' (' + $z.ownName + ')') -ForegroundColor Cyan } catch { Write-Host 'Server chua phan hoi tren 127.0.0.1:4000!' -ForegroundColor Red }"
echo.
echo --- 15 dong log server gan nhat ---
powershell -NoProfile -Command "if (Test-Path '%~dp0logs\server-out.log') { Get-Content '%~dp0logs\server-out.log' -Tail 15 }"
echo.
pause
