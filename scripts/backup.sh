#!/usr/bin/env bash
# Backup do banco (formato custom do pg_dump) com rotação. Uso: sudo scripts/backup.sh
set -euo pipefail
BACKUP_DIR="${BACKUP_DIR:-/var/backups/gtech-olt}"
KEEP_DAYS="${KEEP_DAYS:-14}"
DB_NAME="${DB_NAME:-gtech_olt}"
install -d -m 0700 -o postgres -g postgres "$BACKUP_DIR"
FILE="$BACKUP_DIR/${DB_NAME}-$(date -u +%Y%m%dT%H%M%SZ).dump"
sudo -u postgres pg_dump --format=custom --file="$FILE" "$DB_NAME"
sudo -u postgres pg_restore --list "$FILE" >/dev/null   # confere se o arquivo é legível
find "$BACKUP_DIR" -name "${DB_NAME}-*.dump" -mtime "+$KEEP_DAYS" -delete
echo "Backup gravado: $FILE"
