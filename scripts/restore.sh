#!/usr/bin/env bash
# Restaura um backup em um banco limpo. Uso: sudo scripts/restore.sh /caminho/arquivo.dump
# Para os serviços, recria o banco, restaura e sobe os serviços de novo.
set -euo pipefail
FILE="${1:?Informe o arquivo .dump}"
DB_NAME="${DB_NAME:-gtech_olt}"
DB_OWNER="${DB_OWNER:-gtech_olt}"
[ -r "$FILE" ] || { echo "Arquivo não encontrado: $FILE" >&2; exit 1; }
read -r -p "Isto SUBSTITUI o banco $DB_NAME. Digite o nome do banco para confirmar: " ANSWER
[ "$ANSWER" = "$DB_NAME" ] || { echo "Cancelado."; exit 1; }
systemctl stop gtech-olt-worker gtech-olt-api
sudo -u postgres dropdb --if-exists "$DB_NAME"
sudo -u postgres createdb --owner="$DB_OWNER" "$DB_NAME"
sudo -u postgres pg_restore --no-owner --role="$DB_OWNER" --dbname="$DB_NAME" "$FILE"
"$(dirname "$0")/migrate.sh"
systemctl start gtech-olt-api gtech-olt-worker
echo "Restauração concluída."
