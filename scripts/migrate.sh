#!/usr/bin/env bash
# Aplica as migrações SQL pendentes. Uso na VM: sudo scripts/migrate.sh
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/gtech-olt}"
ENV_FILE="${ENV_FILE:-/etc/gtech-olt/api.env}"
set -a; . "$ENV_FILE"; set +a
cd "$APP_DIR/backend"
node dist/migrate.js
