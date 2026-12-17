#!/usr/bin/env bash
# Conferência somente leitura. OS_RELEASE_FILE permite testar com uma identificação sintética.
set -euo pipefail
ERRORS=0
fail() { printf 'FALHA: %s\n' "$*" >&2; ERRORS=$((ERRORS + 1)); }
ok() { printf 'OK: %s\n' "$*"; }
OS_FILE="${OS_RELEASE_FILE:-/etc/os-release}"
if [ -r "$OS_FILE" ]; then
  ID= VERSION_ID=
  . "$OS_FILE"
  if [ "$ID" = ubuntu ] && [ "$VERSION_ID" = 22.04 ]; then
    ok 'Ubuntu 22.04 LTS'
  else
    fail "Este pacote tem como alvo Ubuntu 22.04 LTS; encontrado ${ID:-desconhecido} ${VERSION_ID:-desconhecido}."
  fi
else
  fail 'Não foi possível identificar o sistema operacional.'
fi

for cmd in node npm psql pg_dump pg_restore nginx systemctl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    fail "Ferramenta ausente: $cmd. Consulte docs/instalacao.md, seção 2."
  fi
done

if command -v node >/dev/null 2>&1; then
  if version="$(node -p 'process.versions.node' 2>/dev/null)" && [[ "$version" =~ ^([0-9]+)\. ]] && (( BASH_REMATCH[1] >= 22 )); then
    ok "Node.js $version (22 recomendado)"
  else
    fail 'É necessário Node.js 22 ou superior; o Node.js padrão do Jammy não atende.'
  fi
fi
for cmd in psql pg_dump pg_restore; do
  if command -v "$cmd" >/dev/null 2>&1; then
    if version="$("$cmd" --version 2>/dev/null)" && [[ "$version" =~ PostgreSQL\)\ ([0-9]+) ]] && (( BASH_REMATCH[1] >= 14 )); then
      ok "$version"
    else
      fail "$cmd precisa ser do PostgreSQL 14 ou superior."
    fi
  fi
done
if command -v nginx >/dev/null 2>&1; then
  if version="$(nginx -v 2>&1)" && [[ "$version" =~ nginx/([0-9]+)\.([0-9]+) ]] && (( BASH_REMATCH[1] > 1 || (BASH_REMATCH[1] == 1 && BASH_REMATCH[2] >= 18) )); then
    ok "$version"
  else
    fail 'É necessário Nginx 1.18 ou superior.'
  fi
fi
if (( ERRORS > 0 )); then
  printf 'Conferência reprovada: %s requisito(s) pendente(s). Nada foi alterado.\n' "$ERRORS" >&2
  exit 1
fi
printf '%s\n' 'Requisitos locais conferidos. Nada foi alterado.' \
  'Ainda confira servidor PostgreSQL, serviços systemd, HTTPS, rede e acesso à OLT conforme docs/instalacao.md.'