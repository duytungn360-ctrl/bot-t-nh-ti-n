$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "   ZaloKC Bot - CAI DAT GO-LIVE TREN WINDOWS VPS      " -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Cyan
Write-Host ""

# 1. Check Node.js >= 22.15 (required for built-in node:sqlite)
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    Write-Host "[LOI] May VPS chua cai Node.js!" -ForegroundColor Red
    Write-Host "Hay tai va cai Node.js 24 LTS tai: https://nodejs.org/" -ForegroundColor Yellow
    Write-Host "Sau khi cai xong, mo lai 1-CAI-DAT-VPS.bat." -ForegroundColor Yellow
    exit 1
}

$nodeVerRaw = (node -v).Trim()
$nodeMajor = [int]($nodeVerRaw.TrimStart("v").Split(".")[0])
Write-Host "[1/7] Kiem tra Node.js: $nodeVerRaw" -ForegroundColor Green
if ($nodeMajor -lt 22) {
    Write-Host "[LOI] Can Node.js 22.15+ hoac 24 LTS (hien tai: $nodeVerRaw)." -ForegroundColor Red
    Write-Host "Tai ban moi nhat tai: https://nodejs.org/" -ForegroundColor Yellow
    exit 1
}

# 2. Ensure PM2 is installed globally
Write-Host "[2/7] Kiem tra PM2 (chay nen 24/7)..." -ForegroundColor Cyan
$pm2Cmd = Get-Command pm2 -ErrorAction SilentlyContinue
if (-not $pm2Cmd) {
    Write-Host "   Dang cai dat pm2 toan cuc..." -ForegroundColor Yellow
    npm install -g pm2
    if ($LASTEXITCODE -ne 0) { throw "Cai PM2 that bai." }
}
Write-Host "   PM2 san sang." -ForegroundColor Green

# 3. Ensure folders exist
New-Item -ItemType Directory -Force -Path (Join-Path $ProjectRoot "logs") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $ProjectRoot "hotfixes") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $ProjectRoot "data\backups") | Out-Null

# 4. Install dependencies
Write-Host "[3/7] Cai dat thu vien server & web..." -ForegroundColor Cyan
npm --prefix "$ProjectRoot\server" install
if ($LASTEXITCODE -ne 0) { throw "npm install server that bai." }

npm --prefix "$ProjectRoot\web" install
if ($LASTEXITCODE -ne 0) { throw "npm install web that bai." }

# 5. Build production bundles
Write-Host "[4/7] Bien dich ban Production (server + web)..." -ForegroundColor Cyan
npm --prefix "$ProjectRoot\server" run build
if ($LASTEXITCODE -ne 0) { throw "Build server that bai." }

npm --prefix "$ProjectRoot\web" run build
if ($LASTEXITCODE -ne 0) { throw "Build web that bai." }

# 6. Take initial verified DB backup
if (Test-Path "$ProjectRoot\data\zalo-kc-ledger.db") {
    Write-Host "[5/7] Tao ban sao luu an toan DB ban dau..." -ForegroundColor Cyan
    node "$ProjectRoot\deploy\backup-db.mjs"
} else {
    Write-Host "[5/7] Chua co DB san, server se tu khoi tao khi chay." -ForegroundColor Yellow
}

# 7. Start 24/7 via PM2
Write-Host "[6/7] Khoi chay ZaloKC Server + Web Dashboard bang PM2..." -ForegroundColor Cyan
$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = "Continue"
pm2 delete zalokc-server zalokc-web *> $null
$ErrorActionPreference = $prevErrPref
pm2 start "$ProjectRoot\ecosystem.config.cjs"
if ($LASTEXITCODE -ne 0) { throw "Khoi chay PM2 that bai." }
pm2 save | Out-Null

# 8. Schedule automatic daily SQLite backup at 03:00 AM (best-effort)
Write-Host "[7/7] Dang ky lich tu dong backup DB luc 03:00 sang moi ngay..." -ForegroundColor Cyan
try {
    $nodePath = (Get-Command node).Source
    $taskAction = New-ScheduledTaskAction -Execute $nodePath -Argument "`"$ProjectRoot\deploy\backup-db.mjs`"" -WorkingDirectory $ProjectRoot
    $taskTrigger = New-ScheduledTaskTrigger -Daily -At 3:00AM
    Register-ScheduledTask -TaskName "ZaloKC-Daily-DB-Backup" -Action $taskAction -Trigger $taskTrigger -Force -ErrorAction Stop | Out-Null
    Write-Host "   Da bat lich backup tu dong 03:00 sang hang ngay!" -ForegroundColor Green
} catch {
    Write-Host "   (Bo qua lich backup tu dong vi chua chay bang quyen Administrator — anh van bam 4-BACKUP-NGAY.bat duoc bat cu luc nao.)" -ForegroundColor Yellow
}

# Wait & verify health endpoint
Write-Host ""
Write-Host "Dang kiem tra ket noi server..." -ForegroundColor Cyan
$healthy = $false
for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:4000/api/health" -TimeoutSec 2
        if ($resp.ok -eq $true) {
            $healthy = $true
            break
        }
    } catch { }
}

Write-Host ""
if ($healthy) {
    Write-Host "======================================================" -ForegroundColor Green
    Write-Host "   GO-LIVE THANH CONG! HE THONG DANG CHAY 24/7!       " -ForegroundColor Green
    Write-Host "======================================================" -ForegroundColor Green
    Write-Host " - Web Dashboard : http://localhost:3000" -ForegroundColor White
    Write-Host " - Backend API   : http://127.0.0.1:4000 (chi noi bo)" -ForegroundColor White
    Write-Host ""
    Write-Host "BUOC CUOI TREN CHROME CUA VPS:" -ForegroundColor Yellow
    Write-Host " 1. Mo chrome://extensions -> Bat Developer mode -> Load unpacked -> chon thu muc:" -ForegroundColor White
    Write-Host "    $ProjectRoot\chrome-extension" -ForegroundColor Cyan
    Write-Host " 2. Mo http://localhost:3000 -> tab BCMS -> Copy Bridge Token dan vao popup Extension." -ForegroundColor White
    Write-Host " 3. Mo san 3 tab (Ghim / Pin tab):" -ForegroundColor White
    Write-Host "    - https://bcms.live/" -ForegroundColor Cyan
    Write-Host "    - https://bcms.live/fund/history" -ForegroundColor Cyan
    Write-Host "    - https://www.bigo.tv/static-fed/reseller/index.html?source=quickly_pay#/withdrawOrderList" -ForegroundColor Cyan
    Write-Host " 4. Tat Memory Saver trong chrome://settings/performance." -ForegroundColor White
    Write-Host " 5. Khi thoat Remote Desktop, CHI BAM DAU X (KHONG Sign out) de Chrome chay 24/7!" -ForegroundColor Yellow
} else {
    Write-Host "[CANH BAO] Server chua phan hoi /api/health sau 15s. Chay 3-XEM-TRANG-THAI.bat de xem log!" -ForegroundColor Red
    exit 1
}
