#!/usr/bin/env bash
# Testa os requisitos com ferramentas sintéticas; não simula uma instalação de Ubuntu.
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/check-ubuntu22.sh"
BASH_BIN="$(command -v bash)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/bin"
cat > "$TMP/bin/node" <<'EOF'
#!/bin/bash
echo "${TEST_NODE_VERSION:-22.22.0}"
EOF
for cmd in psql pg_dump pg_restore; do
  printf '#!/bin/bash\necho "%s (PostgreSQL) ${TEST_PG_VERSION:-14.24}"\n' "$cmd" > "$TMP/bin/$cmd"
done
cat > "$TMP/bin/nginx" <<'EOF'
#!/bin/bash
echo "nginx version: nginx/${TEST_NGINX_VERSION:-1.18.0}" >&2
EOF
printf '#!/bin/bash\nexit 0\n' > "$TMP/bin/npm"
cp "$TMP/bin/npm" "$TMP/bin/systemctl"
chmod +x "$TMP/bin/"*
printf 'ID=ubuntu\nVERSION_ID=22.04\n' > "$TMP/os-release"
export OS_RELEASE_FILE="$TMP/os-release"
export TEST_NODE_VERSION=22.22.0 TEST_PG_VERSION=14.24 TEST_NGINX_VERSION=1.18.0
check() {
  local expected="$1" text="$2" code=0
  PATH="$TMP/bin" "$BASH_BIN" "$SCRIPT" > "$TMP/result" 2>&1 || code=$?
  if [ "$code" -ne "$expected" ] || ! grep -Fq "$text" "$TMP/result"; then
    cat "$TMP/result"
    echo "Teste falhou: esperado código $expected e texto $text" >&2
    exit 1
  fi
}
check 0 'Requisitos locais conferidos.'
TEST_NODE_VERSION=12.22.9; check 1 'É necessário Node.js 22'; TEST_NODE_VERSION=22.22.0
TEST_PG_VERSION=13.23; check 1 'psql precisa ser do PostgreSQL 14'; TEST_PG_VERSION=14.24
TEST_NGINX_VERSION=1.16.0; check 1 'É necessário Nginx 1.18'; TEST_NGINX_VERSION=1.18.0
mv "$TMP/bin/npm" "$TMP/npm"
check 1 'Ferramenta ausente: npm'
mv "$TMP/npm" "$TMP/bin/npm"
printf 'ID=ubuntu\nVERSION_ID=24.04\n' > "$TMP/os-release"
check 1 'Este pacote tem como alvo Ubuntu 22.04'
echo '6 testes da conferência Ubuntu 22.04 passaram.'