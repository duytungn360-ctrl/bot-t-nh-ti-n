param(
    [string]$HotfixZip = ""
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

Write-Host "======================================================" -ForegroundColor Cyan
Write-Host "     ZaloKC Bot - AP DUNG BAN CAP NHAT HOTFIX         " -ForegroundColor Cyan
Write-Host "======================================================" -ForegroundColor Cyan
Write-Host ""

# Auto-pick newest hotfix-*.zip inside hotfixes\ (or project root fallback) if not explicitly passed
if (-not $HotfixZip) {
    $searchDirs = @((Join-Path $ProjectRoot "hotfixes"), $ProjectRoot) | Where-Object { Test-Path $_ }
    $latest = $searchDirs |
        ForEach-Object { Get-ChildItem -Path $_ -Filter "hotfix-*.zip" -File -ErrorAction SilentlyContinue } |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if ($latest) {
        $HotfixZip = $latest.FullName
    }
}

if (-not $HotfixZip -or -not (Test-Path $HotfixZip)) {
    Write-Host "[LOI] Khong tim thay file hotfix-*.zip!" -ForegroundColor Red
    Write-Host "Cach dung:" -ForegroundColor Yellow
    Write-Host "  - Cach 1: Copy file hotfix-YYYYMMDD-NN.zip vao thu muc: $ProjectRoot\hotfixes\" -ForegroundColor White
    Write-Host "            roi bam dup vao 2-CAP-NHAT-HOTFIX.bat" -ForegroundColor White
    Write-Host "  - Cach 2: Keo tha file hotfix-*.zip thang len bieu tuong 2-CAP-NHAT-HOTFIX.bat" -ForegroundColor White
    exit 1
}

$HotfixZip = (Resolve-Path $HotfixZip).Path
Write-Host "File hotfix: $HotfixZip" -ForegroundColor White

$tempExtract = Join-Path ([System.IO.Path]::GetTempPath()) ("zalokc-hotfix-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempExtract | Out-Null

try {
    # 1. Extract hotfix archive
    Expand-Archive -Path $HotfixZip -DestinationPath $tempExtract -Force

    $manifestPath = Join-Path $tempExtract "hotfix-manifest.json"
    if (-not (Test-Path $manifestPath)) {
        throw "File zip khong hop le (thieu hotfix-manifest.json)!"
    }
    $manifest = Get-Content -Path $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $filesRoot = Join-Path $tempExtract "files"
    if (-not (Test-Path $filesRoot)) {
        throw "File zip khong hop le (thieu thu muc files/)!"
    }

    Write-Host "Ma Hotfix  : $($manifest.id)" -ForegroundColor Green
    Write-Host "Noi dung   : $($manifest.summary)" -ForegroundColor White
    Write-Host "So file    : $($manifest.files.Count)" -ForegroundColor White
    Write-Host ""

    # 2. HARD SAFETY CHECK: never allow hotfix to touch data/, .env, or escape ProjectRoot!
    $extractedFiles = Get-ChildItem -Path $filesRoot -Recurse -File
    foreach ($f in $extractedFiles) {
        $rel = $f.FullName.Substring($filesRoot.Length).TrimStart("\", "/")
        $relNorm = $rel.Replace("\", "/")
        if ($relNorm -match "(^|/)\.\.(/|$)") {
            throw "CHAN BAO MAT: Duong dan khong hop le trong hotfix: $relNorm"
        }
        if ($relNorm -match "^(data/|\.env|server/\.env|web/\.env|zalo-session\.json|\.local-secret\.key)") {
            throw "CHAN BAO MAT: Hotfix khong duoc phep ghi de du lieu/cau hinh ($relNorm)!"
        }
    }

    # 3. Backup live SQLite database BEFORE touching any code!
    if (Test-Path "$ProjectRoot\data\zalo-kc-ledger.db") {
        Write-Host "[1/5] Sao luu an toan database truoc khi ap hotfix..." -ForegroundColor Cyan
        $safeId = ($manifest.id -replace "[^a-zA-Z0-9_-]", "")
        node "$ProjectRoot\deploy\backup-db.mjs" "data/backups/before-hotfix-$safeId.db"
        if ($LASTEXITCODE -ne 0) { throw "Backup database that bai - huy ap hotfix de dam bao an toan!" }
    }

    # 4. Copy updated files into place
    Write-Host "[2/5] Dang cap nhat $($extractedFiles.Count) file..." -ForegroundColor Cyan
    foreach ($f in $extractedFiles) {
        $rel = $f.FullName.Substring($filesRoot.Length).TrimStart("\", "/")
        $dest = Join-Path $ProjectRoot $rel
        $destDir = Split-Path -Parent $dest
        if (-not (Test-Path $destDir)) {
            New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        Copy-Item -Path $f.FullName -Destination $dest -Force
        Write-Host "   + $rel" -ForegroundColor Gray
    }

    # 5. Optional npm install if package.json changed
    if ($manifest.needsNpmInstallServer -eq $true) {
        Write-Host "[3/5] Cai thu vien moi cho server..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\server" install
        if ($LASTEXITCODE -ne 0) { throw "npm install server that bai!" }
    }
    if ($manifest.needsNpmInstallWeb -eq $true) {
        Write-Host "[3/5] Cai thu vien moi cho web..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\web" install
        if ($LASTEXITCODE -ne 0) { throw "npm install web that bai!" }
    }

    # 6. Build affected services
    $restartedAny = $false
    if ($manifest.needsServerBuild -eq $true) {
        Write-Host "[4/5] Bien dich lai Server..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\server" run build
        if ($LASTEXITCODE -ne 0) { throw "Build server that bai!" }
        pm2 restart zalokc-server
        $restartedAny = $true
    }
    if ($manifest.needsWebBuild -eq $true) {
        Write-Host "[4/5] Bien dich lai Web Dashboard..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\web" run build
        if ($LASTEXITCODE -ne 0) { throw "Build web that bai!" }
        pm2 restart zalokc-web
        $restartedAny = $true
    }
    if (-not $restartedAny) {
        Write-Host "[4/5] Khong can bien dich lai server/web." -ForegroundColor Gray
    }

    # 7. Verify server health
    Write-Host "[5/5] Kiem tra server hoat dong sau cap nhat..." -ForegroundColor Cyan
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

    if (-not $healthy) {
        throw "Server chua phan hoi /api/health sau 15s! Kiem tra pm2 logs zalokc-server."
    }

    # Record history
    $logEntry = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') | $($manifest.id) | $($manifest.summary) | $($extractedFiles.Count) files"
    Add-Content -Path (Join-Path $ProjectRoot "data\hotfix-history.log") -Value $logEntry -Encoding UTF8

    Write-Host ""
    Write-Host "======================================================" -ForegroundColor Green
    Write-Host "   AP DUNG HOTFIX $($manifest.id) THANH CONG!         " -ForegroundColor Green
    Write-Host "======================================================" -ForegroundColor Green

    if ($manifest.extensionUpdated -eq $true) {
        Write-Host ""
        Write-Host "!!! LUU Y QUAN TRONG: HOTFIX NAY CO CAP NHAT CHROME EXTENSION !!!" -ForegroundColor Yellow
        Write-Host "  1. Mo Chrome tren VPS -> vao chrome://extensions" -ForegroundColor White
        Write-Host "  2. Bam nut RELOAD (vong tron) tren ZaloKC Bridge" -ForegroundColor White
        Write-Host "  3. Bam F5 tai lai cac tab bcms.live va bigo.tv" -ForegroundColor White
    }
} finally {
    if (Test-Path $tempExtract) {
        Remove-Item -Path $tempExtract -Recurse -Force -ErrorAction SilentlyContinue
    }
}
