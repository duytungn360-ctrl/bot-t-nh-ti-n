$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$releaseDir = Join-Path $ProjectRoot "release"
New-Item -ItemType Directory -Force -Path $releaseDir | Out-Null

$dateTag = Get-Date -Format "yyyyMMdd-HHmm"
$zipPath = Join-Path $releaseDir "ZaloKC-GoLive-$dateTag.zip"
$stageRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("zalokc-golive-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$stageApp = Join-Path $stageRoot "ZaloKC"
New-Item -ItemType Directory -Force -Path $stageApp | Out-Null

function Copy-CleanTree {
    param([string]$Src, [string]$Dst, [string[]]$ExcludeDirs)
    New-Item -ItemType Directory -Force -Path $Dst | Out-Null
    $rcArgs = @($Src, $Dst, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP")
    if ($ExcludeDirs.Count -gt 0) {
        $rcArgs += "/XD"
        $rcArgs += $ExcludeDirs
    }
    $rcArgs += @("/XF", "*.log", "*.tmp", "Thumbs.db", ".DS_Store")
    & robocopy @rcArgs | Out-Null
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy loi khi copy $Src (exit code $LASTEXITCODE)"
    }
}

try {
    Write-Host "[1/4] Copy ma nguon sach (server, web, chrome-extension, deploy)..." -ForegroundColor Cyan
    Copy-CleanTree "$ProjectRoot\server" "$stageApp\server" @("node_modules", "dist")
    Copy-CleanTree "$ProjectRoot\web" "$stageApp\web" @("node_modules", ".next")
    Copy-CleanTree "$ProjectRoot\chrome-extension" "$stageApp\chrome-extension" @()
    Copy-CleanTree "$ProjectRoot\deploy" "$stageApp\deploy" @()

    $rootFiles = @(
        "package.json",
        ".env.example",
        ".gitignore",
        "ecosystem.config.cjs",
        "README.md",
        "HUONG-DAN-GO-LIVE-VPS.md",
        "1-CAI-DAT-VPS.bat",
        "2-CAP-NHAT-HOTFIX.bat",
        "3-XEM-TRANG-THAI.bat",
        "4-BACKUP-NGAY.bat"
    )
    foreach ($rf in $rootFiles) {
        $p = Join-Path $ProjectRoot $rf
        if (Test-Path $p) {
            Copy-Item -Path $p -Destination (Join-Path $stageApp $rf) -Force
        }
    }
    if (Test-Path "$ProjectRoot\.env") {
        Copy-Item -Path "$ProjectRoot\.env" -Destination "$stageApp\.env" -Force
    }
    if (Test-Path "$ProjectRoot\server\.env") {
        Copy-Item -Path "$ProjectRoot\server\.env" -Destination "$stageApp\server\.env" -Force
    }

    # 2. Export a 100% consistent single-file SQLite snapshot (flushes 4MB+ WAL safely!)
    Write-Host "[2/4] Dong goi database SQLite sach (VACUUM INTO -> khong mat du lieu WAL)..." -ForegroundColor Cyan
    $stageData = Join-Path $stageApp "data"
    New-Item -ItemType Directory -Force -Path $stageData | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $stageData "backups") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $stageApp "hotfixes") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $stageApp "logs") | Out-Null

    node "$ProjectRoot\deploy\backup-db.mjs" (Join-Path $stageData "zalo-kc-ledger.db")
    if ($LASTEXITCODE -ne 0) { throw "Snapshot SQLite that bai!" }

    # Copy Zalo session & local AES encryption key (for Bigo auto-relogin)
    foreach ($secretFile in @("zalo-session.json", ".local-secret.key")) {
        $sp = Join-Path "$ProjectRoot\data" $secretFile
        if (Test-Path $sp) {
            Copy-Item -Path $sp -Destination (Join-Path $stageData $secretFile) -Force
        }
    }

    # Copy uploaded bill images (skip temporary generated QR PNGs)
    if (Test-Path "$ProjectRoot\data\uploads") {
        Copy-CleanTree "$ProjectRoot\data\uploads" "$stageData\uploads" @("qr")
    }

    # 3. Compress into single Go-Live zip
    Write-Host "[3/4] Nen goi Go-Live zip..." -ForegroundColor Cyan
    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Compress-Archive -Path "$stageApp" -DestinationPath $zipPath -CompressionLevel Optimal

    $mb = [Math]::Round((Get-Item $zipPath).Length / 1MB, 2)
    Write-Host "[4/4] HOAN TAT: $zipPath ($mb MB)" -ForegroundColor Green
} finally {
    if (Test-Path $stageRoot) {
        Remove-Item -Path $stageRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
