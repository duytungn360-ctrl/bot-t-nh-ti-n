$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "   ZaloKC Bot - BAT CHE DO CHAY 24/7 TU PHUC HOI      " -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Disable Windows Sleep & Hibernate so VPS NEVER sleeps overnight
Write-Host "[1/4] Tat che do Ngu dong (Sleep / Hibernate) cua Windows..." -ForegroundColor Cyan
try {
    powercfg /change standby-timeout-ac 0 | Out-Null
    powercfg /change hibernate-timeout-ac 0 | Out-Null
    powercfg /change disk-timeout-ac 0 | Out-Null
    Write-Host "   OK: Windows se thuc 24/7 khong bao gio ngu dong." -ForegroundColor Green
} catch {
    Write-Host "   (Bo qua powercfg — VPS cloud thuong da tat Sleep san.)" -ForegroundColor Yellow
}

# 2. Save current PM2 process list
Write-Host "[2/4] Luu danh sach PM2 hien tai..." -ForegroundColor Cyan
$prevErr = $ErrorActionPreference
$ErrorActionPreference = "Continue"
pm2 save *> $null
$ErrorActionPreference = $prevErr
Write-Host "   OK: Da luu cau hinh PM2." -ForegroundColor Green

# 3. Register Auto-Start on Windows Logon/Reboot (pm2 resurrect)
Write-Host "[3/4] Dang ky tu khoi dong lai Bot khi VPS khoi dong lai..." -ForegroundColor Cyan
$pwsh = (Get-Command powershell.exe).Source
$resurrectCmd = "-NoProfile -WindowStyle Hidden -Command `"Set-Location '$ProjectRoot'; pm2 resurrect; if (`$LASTEXITCODE -ne 0) { pm2 start '$ProjectRoot\ecosystem.config.cjs' }`""
$bootAction = New-ScheduledTaskAction -Execute $pwsh -Argument $resurrectCmd -WorkingDirectory $ProjectRoot
$bootTrigger = New-ScheduledTaskTrigger -AtLogOn
$bootSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask `
    -TaskName "ZaloKC-AutoStart-OnBoot" `
    -Action $bootAction `
    -Trigger $bootTrigger `
    -Settings $bootSettings `
    -Force | Out-Null
Write-Host "   OK: Da bat task ZaloKC-AutoStart-OnBoot." -ForegroundColor Green

# 4. Register 5-Minute 24/7 Health Watchdog & Log Trimmer
Write-Host "[4/4] Dang ky Watchdog kiem tra suc khoe moi 5 phut..." -ForegroundColor Cyan
$watchdogScript = Join-Path $ProjectRoot "deploy\watchdog-247.ps1"
$wdAction = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$watchdogScript`"" -WorkingDirectory $ProjectRoot
$wdTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$wdSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew
Register-ScheduledTask `
    -TaskName "ZaloKC-Watchdog-5Min" `
    -Action $wdAction `
    -Trigger $wdTrigger `
    -Settings $wdSettings `
    -Force | Out-Null
Write-Host "   OK: Da bat task ZaloKC-Watchdog-5Min (kiem tra moi 5 phut + tu cat log > 20MB)." -ForegroundColor Green

Write-Host ""
Write-Host "======================================================" -ForegroundColor Green
Write-Host "   HOAN TAT! HE THONG DA SAN SANG CHAY 24/7 ON DINH!  " -ForegroundColor Green
Write-Host "======================================================" -ForegroundColor Green
Write-Host "Luu y nho cho anh khi dung VPS:" -ForegroundColor Yellow
Write-Host " 1. Khi dong Remote Desktop: CHI BAM DAU X (KHONG Sign Out)." -ForegroundColor White
Write-Host " 2. Trong Chrome: tat Memory Saver tai chrome://settings/performance." -ForegroundColor White
Write-Host " 3. KHONG mo Zalo Web bang nick Bot Ho Ly o may khac (tranh bi da code 3000)." -ForegroundColor White
