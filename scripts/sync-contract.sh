#!/usr/bin/env bash
# Copia o contrato do frontend para o backend. Um teste do backend falha se divergirem.
set -euo pipefail
cd "$(dirname "$0")/.."
cp src/lib/olt/types.ts backend/src/contract/types.ts
cp src/lib/olt/traffic.ts backend/src/contract/traffic.ts
sed -i 's|from "./types";|from "./types.js";|' backend/src/contract/traffic.ts
echo "Contrato sincronizado."
