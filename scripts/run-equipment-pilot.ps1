[CmdletBinding()]
param(
  [ValidateRange(1024, 65535)][int]$DatabasePort = 55459,
  [ValidateRange(1024, 65535)][int]$AppPort = 3419,
  [ValidateSet('Build', 'Start')][string]$Mode = 'Start'
)

$ErrorActionPreference = 'Stop'
$equipmentPilotRoot = Split-Path -Parent $PSScriptRoot
$env:DATABASE_URL = "postgresql://lmp_assets_pilot@127.0.0.1:$DatabasePort/lmp_assets_pilot"
$env:NEXTAUTH_URL = "http://127.0.0.1:$AppPort"
$env:NEXTAUTH_SECRET = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:STORAGE_ENCRYPTION_KEY = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
$env:APP_STORAGE_DIR = Join-Path $equipmentPilotRoot 'storage\asset-pilot'
$env:STORAGE_PROVIDER = 'local'
$env:DISABLE_CRON = '1'
$env:NEXT_TELEMETRY_DISABLED = '1'
$env:NEXT_DIST_DIR = '.next-build'

Push-Location -LiteralPath $equipmentPilotRoot
try {
  $equipmentNext = 'node_modules/next/dist/bin/next'
  switch ($Mode) {
    'Build' { & node $equipmentNext build --webpack }
    'Start' { & node $equipmentNext start --hostname 127.0.0.1 --port $AppPort }
  }
  exit $LASTEXITCODE
} finally {
  Pop-Location
}
