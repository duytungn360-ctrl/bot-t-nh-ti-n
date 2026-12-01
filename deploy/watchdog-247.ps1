$ErrorActionPreference = "Continue"
$ProjectRoot = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectRoot

$logDir = Join-Path $ProjectRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$watchdogLog = Join-Path $logDir "watchdog-247.log"

function Write-WatchdogLog([string]$Message) {
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') | $Message"
    Add-Content -Path $watchdogLog -Value $line -Encoding UTF8
}

# 1. Trim any PM2/watchdog log > 20 MB so VPS disk NEVER fills up over months of 24/7 operation
Get-ChildItem -Path $logDir -Filter "*.log" -ErrorAction SilentlyContinue | ForEach-Object {
    if ($_.Length -gt 20MB) {
        try {
            $tail = Get-Content $_.FullName -Tail 2000 -ErrorAction SilentlyContinue
            Set-Content -Path $_.FullName -Value $tail -Encoding UTF8
            Write-WatchdogLog "Da cat gon file log qua 20MB: $($_.Name)"
        } catch { }
    }
}

# 2. Check Backend API health (http://127.0.0.1:4000/api/health)
$serverHealthy = $false
try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:4000/api/health" -TimeoutSec 5
    if ($health.ok -eq $true) {
        $serverHealthy = $true
    }
} catch { }

if (-not $serverHealthy) {
    Write-WatchdogLog "[CANH BAO] zalokc-server khong phan hoi /api/health -> Tu dong khoi dong lai qua PM2!"
    pm2 restart zalokc-server *> $null
    if ($LASTEXITCODE -ne 0) {
        pm2 start "$ProjectRoot\ecosystem.config.cjs" --only zalokc-server *> $null
    }
}

# 3. Check Web Dashboard (http://127.0.0.1:3000)
$webHealthy = $false
try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:3000" -UseBasicParsing -TimeoutSec 5
    if ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500) {
        $webHealthy = $true
    }
} catch { }

if (-not $webHealthy) {
    Write-WatchdogLog "[CANH BAO] zalokc-web khong phan hoi cong 3000 -> Tu dong khoi dong lai qua PM2!"
    pm2 restart zalokc-web *> $null
    if ($LASTEXITCODE -ne 0) {
        pm2 start "$ProjectRoot\ecosystem.config.cjs" --only zalokc-web *> $null
    }
}
