#!/usr/bin/env bash
# Monta dist/release/gtech-olt-ubuntu22.04-<data>.tar.gz com tudo o que a VM precisa (sem segredos).
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/test-check-ubuntu22.sh
if command -v bun >/dev/null; then
  bun run test -- --maxWorkers=2
else
  npm test -- --maxWorkers=2
fi
scripts/build-static.sh
scripts/build-backend.sh
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
RELEASE_DIR="${RELEASE_DIR:-dist/release}"
mkdir -p "$STAGE/gtech-olt/backend" "$RELEASE_DIR"
cp -r dist/client "$STAGE/gtech-olt/web"
cp -r backend/dist backend/migrations backend/fixtures backend/package.json backend/package-lock.json "$STAGE/gtech-olt/backend/"
cp -r deploy docs "$STAGE/gtech-olt/"
mkdir -p "$STAGE/gtech-olt/scripts" && cp scripts/migrate.sh scripts/backup.sh scripts/restore.sh scripts/check-ubuntu22.sh "$STAGE/gtech-olt/scripts/"
cat > "$STAGE/gtech-olt/RELEASE.txt" <<EOF
GTech OLT Manager — Etapa 3
Alvo de instalação: Ubuntu Server 22.04 LTS (Jammy)
Gerado em UTC: $(date -u +%Y-%m-%dT%H:%M:%SZ)
Node.js: 22 recomendado (mínimo 22)
PostgreSQL: mínimo 14
Nginx: mínimo 1.18; systemd
Painel: estático, VITE_API_MODE=real, API local /api/v1
Escritas: desligadas por padrão; exigem homologação na OLT real
Instalação: docs/instalacao.md
Atualização: docs/atualizacao-etapa3.md
Conferência sem alterações: bash scripts/check-ubuntu22.sh
Dependências do backend: instalar na VM com npm ci --omit=dev
Não inclui credenciais, banco de dados nem comandos de escrita homologados.
EOF
OUT="$RELEASE_DIR/gtech-olt-ubuntu22.04-$(date -u +%Y%m%d-%H%M%S).tar.gz"
tar -C "$STAGE" -czf "$OUT" gtech-olt
(cd "$(dirname "$OUT")" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256")
echo "Pacote: $OUT"
echo "Checksum: $OUT.sha256"
