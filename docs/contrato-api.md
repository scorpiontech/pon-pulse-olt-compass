# Contrato da API local — GTech OLT Manager

Base: `/api/v1`. Os tipos de requisição e resposta estão em `src/lib/olt/types.ts` e valem
tanto para o adaptador de demonstração quanto para o modo real (`src/lib/olt/http-adapter.ts`).

## Convenções

- Timestamps em ISO-8601 UTC; a tela apresenta em America/Sao_Paulo.
- Listas paginadas: `{ items, page, pageSize, total }` (`page` começa em 1, `pageSize` até 100).
  Listas curtas (`/pons`, `/discoveries`, `/uplinks`): `{ items }`.
- Erros: `{ "error": { "code": string, "message": string } }` com o status HTTP correspondente
  (400 validação, 401 sem sessão, 403 papel sem permissão, 404, 409 conflito/alvo mudou/prévia
  expirada, 429 coleta sob demanda limitada).
- Leituras usam `Metric<T>`: `{ value, quality, reason, lastValidAt, source }`, com `quality` em
  `available | stale | unavailable | unsupported`. Sem leitura válida, `value` é `null` com motivo;
  perda de coleta nunca vira 0 dBm, 0 bps, PON vazia ou ONU offline.
- Identificadores são internos (`onu_…`, `pon_…`, `op_…`); o alvo real é resolvido no servidor.
- Mutações exigem sessão (cookie) e `X-CSRF-Token`; a permissão é validada no servidor.

## Rotas

| Método | Caminho | Resposta | Papel mínimo |
|---|---|---|---|
| GET | `/session` | `Session` | — |
| POST | `/session` | `Session` (corpo `{ username, password }`) | — |
| DELETE | `/session` | 204 | — |
| GET | `/dashboard` | `Dashboard` | visualizador |
| GET | `/pons` | `{ items: PonPort[] }` | visualizador |
| GET | `/onus?ponId&status&serial&page&pageSize` | `Page<Onu>` | visualizador |
| GET | `/onus/:id` | `OnuDetail` | visualizador |
| GET | `/onus/:id/optics?from&to` | `OpticsHistory` (intervalo máx. 31 dias) | visualizador |
| POST | `/onus/:id/optics/refresh` | `OpticsRefreshResult` | operador |
| GET | `/discoveries` | `{ items: Discovery[] }` | visualizador |
| GET | `/alarms?state&severity&scope&page&pageSize` | `Page<Alarm>` | visualizador |
| POST | `/alarms/:id/acknowledge` | `Alarm` | operador |
| GET | `/uplinks` | `{ items: Uplink[] }` | visualizador |
| GET | `/uplinks/:id/traffic?from&to` | `TrafficHistory` | visualizador |
| POST | `/operations/preview` | `OperationPreview` (sem escrita) | visualizador |
| POST | `/operations` | `Operation` (cabeçalho `Idempotency-Key`) | operador (provisionar), administrador (desprovisionar) |
| GET | `/operations?search&kind&status&page&pageSize` | `Page<Operation>` | visualizador |
| GET | `/operations/:id` | `Operation` | visualizador |
| GET | `/system` | `SystemInfo` | visualizador |

`GET /system` foi acrescentado ao contrato original para alimentar a tela de Configuração
(firmware reportado, capacidades, coletores e perfis).

`GET /health` (sem sessão) responde `{ "status": "ok" }` quando a API alcança o banco.

Outros códigos de erro: `429 too_many_attempts` (login), `403 csrf` e `403 bad_origin`
(mutações), `409 capability_disabled` (leitura cuja fonte ainda não foi habilitada no
servidor) e `409 write_disabled` (toda operação de escrita enquanto nenhum fluxo estiver
homologado).

ONUs inventariadas sem perfil associado têm `profileId`, `profileName` e `profileVersion`
nulos; `OnuDetail.thresholds` traz os limites em vigor. `Dashboard.onuState` informa se a
separação online/offline tem fonte: com `unsupported`, online e offline não são contagens.

## Operações

1. `POST /operations/preview` devolve `previewToken`, validade, alvo, perfil/versão, etapas e,
   quando a operação não pode seguir, `blockedReason`.
2. `POST /operations` confirma com o `previewToken` (e `confirmSerial` no desprovisionamento).
   A mesma `Idempotency-Key` devolve sempre a mesma operação.
3. `GET /operations/:id` mostra o progresso por etapa. Estados finais: `succeeded`, `failed`
   e `needs_review` (sessão perdida depois do envio; exige reconciliação por leitura).
