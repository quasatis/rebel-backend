# Pull production Strapi content into local Docker MySQL (Cloudinary URLs; no upload binaries).
#
# Prerequisites:
#   - MySQL service up: docker compose -f docker-compose.yml up -d mysql
#   - Production CLOUDINARY_* in rebel-backend/.env
#   - SEED_DEMO_CONTENT=false in .env (recommended)
#   - Transfer token from production Strapi Admin → Settings → Transfer Tokens
#
# Usage (PowerShell, from rebel-backend/):
#   $env:STRAPI_TRANSFER_TOKEN = '<token>'
#   .\scripts\pull-production-content.ps1
#
# Optional:
#   $env:STRAPI_TRANSFER_FROM = 'https://rebel-backend-production.up.railway.app/admin'

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$From = if ($env:STRAPI_TRANSFER_FROM) { $env:STRAPI_TRANSFER_FROM } else { 'https://rebel-backend-production.up.railway.app/admin' }
$Token = [string]$env:STRAPI_TRANSFER_TOKEN
if (-not $Token.Trim()) {
  Write-Error 'Set STRAPI_TRANSFER_TOKEN (production transfer token). Do not commit it.'
}

$Compose = @('compose', '-f', 'docker-compose.yml')

Write-Host 'Building Strapi image (picks up config changes)...'
& docker @Compose build strapi
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host 'Stopping running Strapi (transfer must be the only writer)...'
& docker @Compose stop strapi | Out-Null

try {
  Write-Host "Starting content-only transfer from $From ..."
  & docker @Compose run --rm --no-deps `
    -e CRON_ENABLED=false `
  strapi npm run strapi transfer -- `
    --from $From `
    --from-token $Token `
    --only content `
    --force
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
finally {
  Write-Host 'Starting Strapi again...'
  & docker @Compose up -d strapi
}

Write-Host 'Done.'