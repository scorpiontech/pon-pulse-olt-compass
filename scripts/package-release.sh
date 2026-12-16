#!/usr/bin/env bash
# Monta dist/release/gtech-olt-<data>.tar.gz com tudo o que a VM precisa (sem segredos).
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/build-static.sh
scripts/build-backend.sh
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/gtech-olt/backend" dist/release
cp -r dist/client "$STAGE/gtech-olt/web"
cp -r backend/dist backend/migrations backend/fixtures backend/package.json backend/package-lock.json "$STAGE/gtech-olt/backend/"
cp -r deploy docs "$STAGE/gtech-olt/"
mkdir -p "$STAGE/gtech-olt/scripts" && cp scripts/migrate.sh scripts/backup.sh scripts/restore.sh "$STAGE/gtech-olt/scripts/"
OUT="dist/release/gtech-olt-$(date -u +%Y%m%d-%H%M).tar.gz"
tar -C "$STAGE" -czf "$OUT" gtech-olt
echo "Pacote: $OUT"
