param(
    [Parameter(Mandatory = $true)]
    [string]$Slug,

    [Parameter(Mandatory = $true)]
    [string]$Summary,

    [Parameter(Mandatory = $true)]
    [string[]]$Files
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$hotfixOutDir = Join-Path $ProjectRoot "hotfixes"
New-Item -ItemType Directory -Force -Path $hotfixOutDir | Out-Null

$datePrefix = Get-Date -Format "yyyyMMdd"
$existingToday = Get-ChildItem -Path $hotfixOutDir -Filter "hotfix-$datePrefix-*.zip" -File -ErrorAction SilentlyContinue
$seq = "{0:D2}" -f (($existingToday | Measure-Object).Count + 1)
$cleanSlug = ($Slug.ToLower() -replace "[^a-z0-9-]+", "-").Trim("-")
if (-not $cleanSlug) { $cleanSlug = "update" }

$hotfixId = "hotfix-$datePrefix-$seq-$cleanSlug"
$zipPath = Join-Path $hotfixOutDir "$hotfixId.zip"

$stageDir = Join-Path ([System.IO.Path]::GetTempPath()) ("stage-$hotfixId-" + [Guid]::NewGuid().ToString("N").Substring(0, 6))
$filesStage = Join-Path $stageDir "files"
New-Item -ItemType Directory -Force -Path $filesStage | Out-Null

$normalizedFiles = @()
$needsServerBuild = $false
$needsWebBuild = $false
$needsNpmInstallServer = $false
$needsNpmInstallWeb = $false
$extensionUpdated = $false

try {
    foreach ($rawPath in $Files) {
        $rel = $rawPath.Trim().TrimStart("\", "/").Replace("\", "/")
        if ($rel -match "(^|/)\.\.(/|$)") {
            throw "Duong dan khong hop le: $rel"
        }
        if ($rel -match "^(data/|\.env|server/\.env|web/\.env|node_modules/|server/node_modules/|web/node_modules/|web/\.next/|server/dist/|hotfixes/|release/)") {
            throw "Khong duoc dua file du lieu/build vao hotfix: $rel"
        }
        $srcFull = Join-Path $ProjectRoot ($rel.Replace("/", "\"))
        if (-not (Test-Path $srcFull -PathType Leaf)) {
            throw "Khong tim thay file: $rel"
        }
        $dstFull = Join-Path $filesStage ($rel.Replace("/", "\"))
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dstFull) | Out-Null
        Copy-Item -Path $srcFull -Destination $dstFull -Force
        $normalizedFiles += $rel

        if ($rel -like "server/*") { $needsServerBuild = $true }
        if ($rel -eq "server/package.json" -or $rel -eq "server/package-lock.json") { $needsNpmInstallServer = $true }
        if ($rel -like "web/*") { $needsWebBuild = $true }
        if ($rel -eq "web/package.json" -or $rel -eq "web/package-lock.json") { $needsNpmInstallWeb = $true }
        if ($rel -like "chrome-extension/*") { $extensionUpdated = $true }
    }

    $manifestObj = [ordered]@{
        id = $hotfixId
        createdAt = (Get-Date).ToString("o")
        summary = $Summary
        files = $normalizedFiles
        needsNpmInstallServer = $needsNpmInstallServer
        needsNpmInstallWeb = $needsNpmInstallWeb
        needsServerBuild = $needsServerBuild
        needsWebBuild = $needsWebBuild
        extensionUpdated = $extensionUpdated
    }
    $manifestObj | ConvertTo-Json -Depth 4 | Set-Content -Path (Join-Path $stageDir "hotfix-manifest.json") -Encoding UTF8

    $readmeText = @"
HUONG DAN AP DUNG HOTFIX: $hotfixId
Noi dung: $Summary

Cach 1 (Nhanh nhat):
  Copy file $hotfixId.zip vao thu muc hotfixes\ tren VPS
  -> Bam dup file 2-CAP-NHAT-HOTFIX.bat (hoac keo tha file .zip len 2-CAP-NHAT-HOTFIX.bat)

Cach 2 (PowerShell):
  .\deploy\apply-hotfix.ps1 -HotfixZip "duong-dan-den\$hotfixId.zip"

Luu y: Script tu dong backup database truoc khi ap hotfix va KHONG BAO GIO ghi de du lieu/phien Zalo.
"@
    Set-Content -Path (Join-Path $stageDir "HUONG-DAN-HOTFIX.txt") -Value $readmeText -Encoding UTF8

    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
    Compress-Archive -Path "$stageDir\*" -DestinationPath $zipPath -CompressionLevel Optimal

    $kb = [Math]::Round((Get-Item $zipPath).Length / 1KB, 1)
    Write-Host "[Hotfix] Da tao thanh cong: $zipPath ($kb KB, $($normalizedFiles.Count) file)" -ForegroundColor Green
    Write-Host "  serverBuild=$needsServerBuild | webBuild=$needsWebBuild | extensionUpdated=$extensionUpdated" -ForegroundColor Cyan
} finally {
    if (Test-Path $stageDir) {
        Remove-Item -Path $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
