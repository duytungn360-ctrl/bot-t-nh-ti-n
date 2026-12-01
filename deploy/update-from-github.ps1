param(
    [switch]$Reconfigure,
    [switch]$Force,
    [string]$LocalZipOverride = ""
)

$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$configPath = Join-Path $ProjectRoot "deploy\.github-update.json"
$lastShaPath = Join-Path $ProjectRoot "deploy\.last-github-sha"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "    ZaloKC Bot - CAP NHAT ONLINE 1-CLICK (PRIVATE GITHUB) " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

function Normalize-RepoSlug {
    param([string]$InputText)
    $s = $InputText.Trim()
    $s = $s -replace "^https?://github\.com/", ""
    $s = $s -replace "\.git$", ""
    $s = $s.Trim("/")
    if ($s -notmatch "^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$") {
        throw "Ten repo khong hop le! Nhap dang: ten-user/ten-repo (VD: tungn/zalo-bill-splitter)"
    }
    return $s
}

function Decrypt-DpapiToken {
    param([string]$ProtectedText)
    if (-not $ProtectedText) { return "" }
    $sec = ConvertTo-SecureString $ProtectedText
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

function Save-UpdateConfig {
    Write-Host "[CAU HINH LAN DAU - CHI LAM 1 LAN DUY NHAT]" -ForegroundColor Yellow
    Write-Host "Token se duoc ma hoa Windows DPAPI cuc bo tren VPS (khong luu dang chu thuong)." -ForegroundColor Gray
    Write-Host ""
    $rawRepo = Read-Host "1. Nhap ten GitHub Repo (VD: ten-user/zalo-bill-splitter hoac dan link GitHub)"
    $repoSlug = Normalize-RepoSlug $rawRepo
    $branchInput = Read-Host "2. Nhap ten nhanh (bam Enter de mac dinh: main)"
    $branch = if ([string]::IsNullOrWhiteSpace($branchInput)) { "main" } else { $branchInput.Trim() }
    Write-Host "3. Dan GitHub Read-Only Token (github_pat_... - dung CHUOT PHAI de dan, khong dung Ctrl+V):" -ForegroundColor White
    $rawToken = (Read-Host "   Token").Trim()
    # Strip any accidental control characters / whitespace
    $cleanToken = ($rawToken -replace "[\x00-\x1F\x7F\s]+", "").Trim()
    if ($cleanToken.Length -lt 20) {
        throw "Token qua ngan hoac chua dan duoc (chi nhan $($cleanToken.Length) ky tu)! Hay dung CHUOT PHAI de dan lai."
    }
    $secToken = ConvertTo-SecureString -String $cleanToken -AsPlainText -Force
    $protected = ConvertFrom-SecureString $secToken

    $cfgObj = [ordered]@{
        repo = $repoSlug
        branch = $branch
        tokenProtected = $protected
        configuredAt = (Get-Date).ToString("o")
    }
    $cfgObj | ConvertTo-Json -Depth 3 | Set-Content -Path $configPath -Encoding UTF8
    Clear-Host
    Write-Host "[OK] Da ma hoa & luu cau hinh ket noi toi $repoSlug ($branch)." -ForegroundColor Green
    Write-Host ""
}

function Get-FileSha256 {
    param([string]$Path)
    if (-not (Test-Path $Path -PathType Leaf)) { return "" }
    return (Get-FileHash -Path $Path -Algorithm SHA256).Hash
}

$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("zalokc-gh-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
    $targetSha = ""
    $commitSummary = ""
    $sourceTreeRoot = ""

    if ($LocalZipOverride) {
        if (-not (Test-Path $LocalZipOverride -PathType Leaf)) {
            throw "Khong tim thay file LocalZipOverride: $LocalZipOverride"
        }
        $targetSha = "localtest-" + (Get-Date -Format "yyyyMMddHHmmss")
        $commitSummary = "Local test archive"
        $extractDir = Join-Path $tempRoot "extract"
        Expand-Archive -Path $LocalZipOverride -DestinationPath $extractDir -Force
        $topDirs = Get-ChildItem -Path $extractDir -Directory
        $sourceTreeRoot = if ($topDirs.Count -eq 1 -and -not (Test-Path (Join-Path $extractDir "server"))) {
            $topDirs[0].FullName
        } else {
            $extractDir
        }
    } else {
        if ($Reconfigure -or -not (Test-Path $configPath -PathType Leaf)) {
            Save-UpdateConfig
        }

        $cfg = Get-Content -Path $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $repoSlug = Normalize-RepoSlug ([string]$cfg.repo)
        $branch = if ($cfg.branch) { [string]$cfg.branch } else { "main" }
        $tokenPlain = Decrypt-DpapiToken ([string]$cfg.tokenProtected)
        if (-not $tokenPlain) {
            throw "Khong giai ma duoc Token. Hay chay: 6-CAP-NHAT-ONLINE.bat --setup"
        }

        $headers = @{
            "Authorization" = "Bearer $tokenPlain"
            "Accept" = "application/vnd.github+json"
            "User-Agent" = "ZaloKC-VPS-Updater/1.0"
            "X-GitHub-Api-Version" = "2022-11-28"
        }

        Write-Host "[1/6] Dang kiem tra ban cap nhat moi nhat tu $repoSlug ($branch)..." -ForegroundColor Cyan
        $commitUrl = "https://api.github.com/repos/$repoSlug/commits/$branch"
        try {
            $commitInfo = Invoke-RestMethod -Uri $commitUrl -Headers $headers -Method Get -TimeoutSec 20
        } catch {
            $errMsg = $_.Exception.Message
            throw "Khong ket noi duoc GitHub ($repoSlug): $errMsg`nNeu doi Token/Repo, hay chay: 6-CAP-NHAT-ONLINE.bat --setup"
        }

        $targetSha = [string]$commitInfo.sha
        $shortSha = if ($targetSha.Length -ge 7) { $targetSha.Substring(0, 7) } else { $targetSha }
        $commitSummary = ([string]$commitInfo.commit.message -split "`r?`n")[0].Trim()
        $commitDate = [string]$commitInfo.commit.committer.date

        Write-Host "   Ban moi nhat : $shortSha ($commitDate)" -ForegroundColor White
        Write-Host "   Noi dung     : $commitSummary" -ForegroundColor Green

        $lastSha = if (Test-Path $lastShaPath -PathType Leaf) {
            (Get-Content -Path $lastShaPath -Raw -Encoding UTF8).Trim()
        } else { "" }

        if (-not $Force -and $lastSha -and $lastSha -eq $targetSha) {
            Write-Host ""
            Write-Host "[OK] VPS da o dung phien ban moi nhat ($shortSha), khong can cap nhat them!" -ForegroundColor Green
            Write-Host "     (Muon ep cap nhat lai toan bo, chay: 6-CAP-NHAT-ONLINE.bat --force)" -ForegroundColor Gray
            exit 0
        }

        Write-Host "[2/6] Dang tai goi code moi qua HTTPS..." -ForegroundColor Cyan
        $zipFile = Join-Path $tempRoot "repo.zip"
        $zipUrl = "https://api.github.com/repos/$repoSlug/zipball/$targetSha"
        Invoke-WebRequest -Uri $zipUrl -Headers $headers -OutFile $zipFile -UseBasicParsing -TimeoutSec 60

        $extractDir = Join-Path $tempRoot "extract"
        Expand-Archive -Path $zipFile -DestinationPath $extractDir -Force
        $topDirs = Get-ChildItem -Path $extractDir -Directory
        if ($topDirs.Count -ne 1) {
            throw "Cau truc goi zip tu GitHub khong hop le."
        }
        $sourceTreeRoot = $topDirs[0].FullName
    }

    # STRICT SAFETY FILTER: ONLY allow code/script files; NEVER touch data, .env, sessions, keys, node_modules!
    $allowedExact = @(
        ".env.example",
        ".gitignore",
        "ecosystem.config.cjs",
        "package.json",
        "package-lock.json",
        "README.md",
        "HUONG-DAN-GO-LIVE-VPS.md"
    )
    $allCandidates = Get-ChildItem -Path $sourceTreeRoot -Recurse -File
    $filesToApply = @()

    foreach ($f in $allCandidates) {
        $rel = $f.FullName.Substring($sourceTreeRoot.Length).TrimStart("\", "/").Replace("\", "/")
        if ($rel -match "(^|/)\.\.(/|$)") { continue }
        # Hard denylist — NEVER overwrite user data, secrets, DBs, builds, or local GitHub token config!
        if ($rel -match "^(data/|\.env(?!\.example)|server/\.env|web/\.env|zalo-session\.json|\.local-secret\.key|node_modules/|server/node_modules/|web/node_modules/|server/dist/|web/\.next/|hotfixes/|release/|logs/|\.git/|deploy/\.github-update\.json|deploy/\.last-github-sha)") {
            continue
        }
        $isAllowed = (
            ($allowedExact -contains $rel) -or
            ($rel -match "^[^/]+\.bat$") -or
            ($rel -match "^(server|web|chrome-extension|deploy)/")
        )
        if (-not $isAllowed) { continue }

        $dest = Join-Path $ProjectRoot ($rel.Replace("/", "\"))
        $srcHash = Get-FileSha256 $f.FullName
        $dstHash = Get-FileSha256 $dest
        if ($Force -or $srcHash -ne $dstHash) {
            $filesToApply += [PSCustomObject]@{
                Rel = $rel
                Src = $f.FullName
                Dest = $dest
            }
        }
    }

    if ($filesToApply.Count -eq 0) {
        if ($targetSha -and -not $LocalZipOverride) {
            Set-Content -Path $lastShaPath -Value $targetSha -Encoding UTF8
        }
        Write-Host ""
        Write-Host "[OK] Toan bo file code tren VPS da trung khop 100% voi ban moi nhat!" -ForegroundColor Green
        exit 0
    }

    # Backup SQLite database BEFORE modifying any file!
    $dbPath = Join-Path $ProjectRoot "data\zalo-kc-ledger.db"
    if (Test-Path $dbPath -PathType Leaf) {
        Write-Host "[3/6] Sao luu an toan database truoc khi cap nhat..." -ForegroundColor Cyan
        $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
        $shortTag = if ($targetSha.Length -ge 7) { $targetSha.Substring(0, 7) } else { "update" }
        node "$ProjectRoot\deploy\backup-db.mjs" "data/backups/before-online-$stamp-$shortTag.db"
        if ($LASTEXITCODE -ne 0) {
            throw "Backup database that bai - huy cap nhat de bao ve du lieu!"
        }
    } else {
        Write-Host "[3/6] Chua co file database, bo qua buoc backup." -ForegroundColor Gray
    }

    # Copy ONLY changed files and detect which services need rebuild
    $needsServerInstall = $false
    $needsWebInstall = $false
    $needsServerBuild = $false
    $needsWebBuild = $false
    $extensionUpdated = $false

    Write-Host "[4/6] Dang cap nhat $($filesToApply.Count) file co thay doi..." -ForegroundColor Cyan
    foreach ($item in $filesToApply) {
        $destDir = Split-Path -Parent $item.Dest
        if (-not (Test-Path $destDir)) {
            New-Item -ItemType Directory -Force -Path $destDir | Out-Null
        }
        Copy-Item -Path $item.Src -Destination $item.Dest -Force
        Write-Host "   + $($item.Rel)" -ForegroundColor Gray

        if ($item.Rel -like "server/*") { $needsServerBuild = $true }
        if ($item.Rel -eq "server/package.json" -or $item.Rel -eq "server/package-lock.json") { $needsServerInstall = $true }
        if ($item.Rel -like "web/*") { $needsWebBuild = $true }
        if ($item.Rel -eq "web/package.json" -or $item.Rel -eq "web/package-lock.json") { $needsWebInstall = $true }
        if ($item.Rel -like "chrome-extension/*") { $extensionUpdated = $true }
    }

    if ($needsServerInstall) {
        Write-Host "[5/6] Cai thu vien moi cho Server..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\server" install
        if ($LASTEXITCODE -ne 0) { throw "npm install server that bai!" }
    }
    if ($needsWebInstall) {
        Write-Host "[5/6] Cai thu vien moi cho Web Dashboard..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\web" install
        if ($LASTEXITCODE -ne 0) { throw "npm install web that bai!" }
    }

    $restartedServer = $false
    $restartedWeb = $false
    if ($needsServerBuild) {
        Write-Host "[5/6] Bien dich lai Server..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\server" run build
        if ($LASTEXITCODE -ne 0) { throw "Build server that bai!" }
        if (Get-Command pm2 -ErrorAction SilentlyContinue) {
            pm2 restart zalokc-server
            $restartedServer = $true
        }
    }
    if ($needsWebBuild) {
        Write-Host "[5/6] Bien dich lai Web Dashboard..." -ForegroundColor Cyan
        npm --prefix "$ProjectRoot\web" run build
        if ($LASTEXITCODE -ne 0) { throw "Build web that bai!" }
        if (Get-Command pm2 -ErrorAction SilentlyContinue) {
            pm2 restart zalokc-web
            $restartedWeb = $true
        }
    }
    if (-not $needsServerBuild -and -not $needsWebBuild) {
        Write-Host "[5/6] Khong co thay doi server/web, khong can bien dich lai." -ForegroundColor Gray
    }

    if ($restartedServer) {
        Write-Host "[6/6] Kiem tra Server hoat dong sau cap nhat..." -ForegroundColor Cyan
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
            throw "Server chua phan hoi /api/health sau 15s! Kiem tra: pm2 logs zalokc-server"
        }
    } else {
        Write-Host "[6/6] Hoan tat kiem tra." -ForegroundColor Cyan
    }

    if ($targetSha -and -not $LocalZipOverride) {
        Set-Content -Path $lastShaPath -Value $targetSha -Encoding UTF8
    }

    $shortShaOut = if ($targetSha.Length -ge 7) { $targetSha.Substring(0, 7) } else { $targetSha }
    $logDir = Join-Path $ProjectRoot "data"
    if (Test-Path $logDir) {
        $logEntry = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') | github:$shortShaOut | $commitSummary | $($filesToApply.Count) files"
        Add-Content -Path (Join-Path $logDir "hotfix-history.log") -Value $logEntry -Encoding UTF8
    }

    Write-Host ""
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host "   CAP NHAT ONLINE THANH CONG! ($shortShaOut - $($filesToApply.Count) file)" -ForegroundColor Green
    Write-Host "==========================================================" -ForegroundColor Green

    if ($extensionUpdated) {
        $extVer = ""
        $manifestFile = Join-Path $ProjectRoot "chrome-extension\manifest.json"
        if (Test-Path $manifestFile) {
            try { $extVer = "v" + ((Get-Content $manifestFile -Raw | ConvertFrom-Json).version) } catch { }
        }
        Write-Host ""
        Write-Host "!!! LUU Y: CO CAP NHAT CHROME EXTENSION ($extVer) !!!" -ForegroundColor Yellow
        Write-Host "  1. Mo Chrome tren VPS -> vao chrome://extensions" -ForegroundColor White
        Write-Host "  2. Bam nut RELOAD tren ZaloKC Bridge" -ForegroundColor White
        Write-Host "  3. Bam F5 tai lai cac tab bcms.live va bigo.tv" -ForegroundColor White
    }
} finally {
    if (Test-Path $tempRoot) {
        Remove-Item -Path $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}
