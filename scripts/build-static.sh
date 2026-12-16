#!/usr/bin/env bash
# Gera os arquivos estáticos do painel (modo real) para o Nginx servir: dist/client.
# O painel passa a falar só com /api/v1 na mesma origem; não há dados de demonstração.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v bun >/dev/null && PM="bun" || PM="npm"
[ -d node_modules ] || $PM install
rm -rf dist
STATIC_BUILD=1 VITE_API_MODE=real $PM run build
test -f dist/client/_shell.html || { echo "ERRO: dist/client/_shell.html não foi gerado." >&2; exit 1; }
if grep -rqs "Modo demonstração" dist/client/_shell.html; then
  echo "ERRO: o build estático saiu em modo demonstração." >&2; exit 1
fi
echo "Arquivos estáticos em dist/client ($(find dist/client -type f | wc -l) arquivos)."
