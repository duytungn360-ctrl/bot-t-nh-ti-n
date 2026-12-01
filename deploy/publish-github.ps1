param(
    [Parameter(Mandatory = $true)]
    [string]$Message
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

if (-not (Test-Path ".git")) {
    throw "Chua khoi tao Git repo. Chay git init truoc!"
}

$remoteUrl = (git remote get-url origin 2>$null)
if (-not $remoteUrl) {
    throw "Chua gan remote 'origin'. Chay: git remote add origin https://github.com/<user>/<repo>.git"
}

# Safety check: verify NO sensitive files are ever staged or tracked!
git add -A
$staged = git diff --cached --name-only
$forbidden = $staged | Where-Object {
    $_ -match "^(data/|\.env(?!\.example)|server/\.env|web/\.env|zalo-session\.json|\.local-secret\.key|hotfixes/|release/|deploy/\.github-update\.json|deploy/\.last-github-sha)" -or
    $_ -match "\.(db|db-shm|db-wal|bak|zip)$"
}
if ($forbidden) {
    git reset | Out-Null
    throw "CHAN BAO MAT: Phat hien file nhay cam sap bi day len GitHub: $($forbidden -join ', ')"
}

if (-not $staged) {
    Write-Host "[Git] Khong co thay doi moi de commit. Dang kiem tra push..." -ForegroundColor Yellow
    git push -u origin main
    exit 0
}

git commit -m $Message
git push -u origin main
$sha = (git rev-parse --short HEAD).Trim()
Write-Host "[Git] Da day thanh cong ban $sha len GitHub! Tren VPS chi can bam dup 6-CAP-NHAT-ONLINE.bat." -ForegroundColor Green
