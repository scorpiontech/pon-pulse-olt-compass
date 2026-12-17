#!/usr/bin/env bash
# Instala dependências, confere o contrato, roda os testes e compila o backend em backend/dist.
set -euo pipefail
cd "$(dirname "$0")/../backend"
npm ci
npm run typecheck
npm test -- --maxWorkers=2
rm -rf dist
npm run build
echo "Backend compilado em backend/dist."
