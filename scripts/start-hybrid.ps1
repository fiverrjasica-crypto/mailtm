# Starts the local mail.tm proxy and a Cloudflare quick tunnel, then prints the
# value to put in Render's MAILTM_API_URL.
#
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File scripts/start-hybrid.ps1
#
# The quick-tunnel hostname changes every time cloudflared restarts, so after
# running this, update the MAILTM_API_URL env var in the Render dashboard and
# let it redeploy. Keep this PC awake while the Render app is in use.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$prefix = (Get-Content (Join-Path $root '.proxy-prefix') -Raw).Trim()
if (-not $prefix) { throw '.proxy-prefix is missing; run node scripts/mailtm-proxy.mjs once first.' }

$health = "http://127.0.0.1:8787/$prefix/__health"
$proxyUp = $false
try {
  $r = Invoke-WebRequest -Uri $health -UseBasicParsing -TimeoutSec 2
  $proxyUp = ($r.StatusCode -eq 200)
} catch {}

if (-not $proxyUp) {
  Write-Host 'Starting mail.tm proxy...'
  Start-Process -FilePath 'node' -ArgumentList @('scripts/mailtm-proxy.mjs') -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $env:TEMP 'mailtm-proxy.out') `
    -RedirectStandardError  (Join-Path $env:TEMP 'mailtm-proxy.err')
  for ($i = 0; $i -lt 40; $i++) {
    Start-Sleep -Milliseconds 250
    try { if ((Invoke-WebRequest -Uri $health -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200) { $proxyUp = $true; break } } catch {}
  }
  if (-not $proxyUp) { throw "Proxy did not start. Check $env:TEMP\mailtm-proxy.err" }
}
Write-Host "Proxy OK: $health"

$cf = (Get-Command cloudflared -ErrorAction SilentlyContinue)
if (-not $cf) { throw 'cloudflared not found on PATH.' }

$log = Join-Path $env:TEMP 'mailtm-cloudflared.log'
Remove-Item $log -ErrorAction SilentlyContinue
Write-Host 'Starting Cloudflare tunnel...'
$cfProc = Start-Process -FilePath $cf.Source -ArgumentList @('tunnel', '--url', 'http://127.0.0.1:8787', '--no-autoupdate') `
  -RedirectStandardError $log -RedirectStandardOutput (Join-Path $env:TEMP 'mailtm-cloudflared.out') `
  -PassThru -WindowStyle Hidden

$tunnel = $null
for ($i = 0; $i -lt 120; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-Path $log) {
    $m = [regex]::Match((Get-Content $log -Raw -ErrorAction SilentlyContinue), 'https://[a-z0-9-]+\.trycloudflare\.com')
    if ($m.Success) { $tunnel = $m.Value; break }
  }
  if ($cfProc.HasExited) { throw "cloudflared exited early. Check $log" }
}
if (-not $tunnel) { throw "No tunnel URL appeared. Check $log" }

$apiUrl = "$tunnel/$prefix"
Set-Content -LiteralPath (Join-Path $root '.tunnel-url') -Value $apiUrl
Write-Host ''
Write-Host 'Tunnel ready.' -ForegroundColor Green
Write-Host ''
Write-Host 'Set this in Render -> mailtm-1 -> Environment, then redeploy:' -ForegroundColor Yellow
Write-Host "  MAILTM_API_URL = $apiUrl" -ForegroundColor Cyan
Write-Host ''
Write-Host 'cloudflared PID: ' -NoNewline; Write-Host $cfProc.Id
