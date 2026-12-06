#!/usr/bin/env sh
# Pull production Strapi content into local Docker MySQL (Cloudinary URLs; no upload binaries).
#
# Prerequisites:
#   - MySQL service up: docker compose -f docker-compose.yml up -d mysql
#   - Production CLOUDINARY_* in .env
#   - SEED_DEMO_CONTENT=false in .env (recommended)
#   - export STRAPI_TRANSFER_TOKEN='...'  (production Admin → Transfer Tokens)
#
# Usage (from rebel-backend/):
#   STRAPI_TRANSFER_TOKEN='...' ./scripts/pull-production-content.sh

set -e
cd "$(dirname "$0")/.."

FROM="${STRAPI_TRANSFER_FROM:-https://rebel-backend-production.up.railway.app/admin}"
TOKEN="${STRAPI_TRANSFER_TOKEN:-}"

if [ -z "$TOKEN" ]; then
  echo "Set STRAPI_TRANSFER_TOKEN (production transfer token)." >&2
  exit 1
fi

echo "Building Strapi image (picks up config changes)..."
docker compose -f docker-compose.yml build strapi

echo "Stopping running Strapi (transfer must be the only writer)..."
docker compose -f docker-compose.yml stop strapi

docker compose -f docker-compose.yml run --rm --no-deps \
  -e CRON_ENABLED=false \
  strapi npm run strapi transfer -- \
  --from "$FROM" \
  --from-token "$TOKEN" \
  --only content \
  --force

echo "Starting Strapi again..."
docker compose -f docker-compose.yml up -d strapi
echo "Done."