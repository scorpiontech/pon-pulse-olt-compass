# GTech OLT Manager

Painel operacional interno, em português brasileiro, para uma OLT Intelbras/FiberHome
AN6001-G16 (firmware informado RP1300-IB): ONUs por PON, potência óptica, alarmes, CPU,
uptime e tráfego do uplink.

| Pasta | Conteúdo |
|---|---|
| `src/` | Painel (React/TypeScript). No preview do Lovable roda em **modo demonstração**, com dados sintéticos. |
| `backend/` | API (Fastify) e worker de coleta (Node.js/TypeScript), migrações SQL e testes. |
| `deploy/` | Template do Nginx, unidades systemd e exemplos de ambiente (sem segredos). |
| `scripts/` | Build estático, build do backend, pacote de release, migração, backup e restauração. |
| `docs/` | [Instalação](docs/instalacao.md), [testes na VM e na OLT](docs/testes-vm.md), [contrato da API](docs/contrato-api.md). |

## Estado atual (etapa 2)

- Leitura real: uplink por SNMP IF-MIB e tempo do agente SNMP ligados por padrão; inventário
  (whitelist) e óptica por Telnet implementados e **desligados** até a conferência com
  respostas reais da OLT (`docs/testes-vm.md`).
- **Escritas na OLT desabilitadas**: a API recusa toda operação com `write_disabled`. A fila
  e a orquestração de provisionamento/desprovisionamento são a etapa 3.
- Sem fonte validada (ficam como "não suportado", nunca como zero): estado online/offline
  das ONUs, descobertas pendentes, CPU, uptime do sistema e eventos LOS/dying gasp.

## Comandos

```bash
scripts/build-static.sh      # painel em modo real → dist/client (servido pelo Nginx)
scripts/build-backend.sh     # testes + compilação do backend → backend/dist
scripts/package-release.sh   # pacote para a VM → dist/release/gtech-olt-*.tar.gz
bunx vitest run              # testes do painel
cd backend && npm test       # testes do backend (TEST_DATABASE_URL habilita os de banco)
```

O contrato entre painel e API fica em `src/lib/olt/types.ts`; depois de alterá-lo, rode
`scripts/sync-contract.sh` (um teste do backend falha se as cópias divergirem).
