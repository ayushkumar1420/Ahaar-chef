# Ahaar Chef - one-click start (Windows PowerShell)
# Right-click this file > "Run with PowerShell", or in PowerShell:  .\start.ps1
# If Windows blocks it, use start.bat instead (double-click).

$ErrorActionPreference = 'Continue'   # npm prints warnings on stderr; 'Stop' would wrongly abort on them
$root    = $PSScriptRoot
$backend = Join-Path $root 'backend\ahaar-chef-backend'

function Fail($msg) { Write-Host ""; Write-Host "  $msg" -ForegroundColor Red; Write-Host ""; Read-Host "Press Enter to close"; exit 1 }

Write-Host ""
Write-Host "  AHAAR CHEF - starting the backend" -ForegroundColor Yellow
Write-Host ""

# 1) Node.js
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Start-Process "https://nodejs.org/en/download"
  Fail "Node.js is not installed. Install the LTS version from nodejs.org (the page just opened), restart PowerShell, then run this again."
}
$major = [int]((node -v).TrimStart('v').Split('.')[0])
if ($major -lt 22) { Fail "Your Node.js is too old (v$major). Install the current LTS from nodejs.org and run this again." }
Write-Host "  Node.js v$((node -v).TrimStart('v')) found"

Set-Location $backend

# 2) Install packages (first run only). npm.cmd avoids the 'scripts are disabled' PowerShell error.
if (-not (Test-Path (Join-Path $backend 'node_modules'))) {
  Write-Host "  Installing packages (first time only, about a minute)..."
  & npm.cmd install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Fail "npm install failed. Check your internet connection, make sure you use the LTS version of Node.js, then run this again." }
}

# 3) Settings file
if (-not (Test-Path (Join-Path $backend '.env'))) {
  Copy-Item (Join-Path $backend '.env.example') (Join-Path $backend '.env')
  Write-Host "  Created .env with development settings"
}
$port = 4000
$m = Select-String -Path (Join-Path $backend '.env') -Pattern '^\s*PORT\s*=\s*(\d+)' | Select-Object -First 1
if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
$url = "http://localhost:$port"

# 4) Open the site a moment after the server is up
Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 3; Start-Process $u } -ArgumentList $url | Out-Null

Write-Host ""
Write-Host "  Website + API:  $url" -ForegroundColor Green
Write-Host "  Admin desk:     $url/pages/admin.html   (log in with the ADMIN_PHONE from .env, default 9999999999)"
Write-Host "  The login OTP is printed in this window while testing."
Write-Host "  Press Ctrl+C to stop."
Write-Host ""

& node src/server.js
