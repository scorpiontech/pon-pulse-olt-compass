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

## Estado atual (etapa 3)

- Leitura real: uplink por SNMP IF-MIB e tempo do agente SNMP ligados por padrão; inventário
  (whitelist) e óptica por Telnet implementados e **desligados** até a conferência com
  respostas reais da OLT (`docs/testes-vm.md`).
- **Escritas na OLT desabilitadas por padrão**: fila e orquestração implementadas; cada tipo
  só pode ser liberado após homologação registrada (`docs/homologacao-escrita.md`).
- Sem fonte validada (ficam como "não suportado", nunca como zero): estado online/offline
  das ONUs, descobertas pendentes, CPU, uptime do sistema e eventos LOS/dying gasp.

## Instalação no Ubuntu 22.04 LTS

Pacote pronto com painel estático, API e worker; Node.js 22, PostgreSQL 14+ e Nginx 1.18+.
Siga [a instalação](docs/instalacao.md) ou [a atualização da Etapa 3](docs/atualizacao-etapa3.md).
Confira o `.sha256` e rode `bash scripts/check-ubuntu22.sh` na VM antes de instalar.
A conferência não altera o sistema nem habilita escritas na OLT.

## Comandos

```bash
scripts/build-static.sh      # painel em modo real → dist/client (servido pelo Nginx)
scripts/build-backend.sh     # testes + compilação do backend → backend/dist
scripts/package-release.sh   # pacote para a VM → dist/release/gtech-olt-ubuntu22.04-*.tar.gz
bunx vitest run              # testes do painel
cd backend && npm test       # testes do backend (TEST_DATABASE_URL habilita os de banco)
```

O contrato entre painel e API fica em `src/lib/olt/types.ts`; depois de alterá-lo, rode
`scripts/sync-contract.sh` (um teste do backend falha se as cópias divergirem).
