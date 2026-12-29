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
| POST | `/onus/:id/identification` | `{ label: string }` | operador |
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
| GET | `/vlans` | `{ items: ServiceVlan[] }` | visualizador |
| POST | `/vlans` | `ServiceVlan` (corpo `ServiceVlanInput`; 409 `vlan_exists`) | administrador |
| DELETE | `/vlans/:id` | 204 | administrador |
| POST | `/session/password` | 204 (corpo `{ currentPassword, newPassword }`; 400 `wrong_password`) | qualquer sessão |
| GET | `/users` | `{ items: UserAccount[] }` | administrador |
| POST | `/users` | `UserAccount` (corpo `UserCreateInput`; 409 `user_exists`) | administrador |
| PATCH | `/users/:id` | `UserAccount` (corpo `UserUpdateInput`) | administrador |

`GET /system` foi acrescentado ao contrato original para alimentar a tela de Configuração
(firmware reportado, capacidades, coletores e perfis).

`GET /health` (sem sessão) responde `{ "status": "ok" }` quando a API alcança o banco.

Outros códigos de erro: `429 too_many_attempts` (login), `403 csrf` e `403 bad_origin`
(mutações), `409 capability_disabled` (leitura cuja fonte ainda não foi habilitada no
servidor) e `409 write_disabled` (tipo de escrita não liberado na configuração local).

ONUs inventariadas sem perfil associado têm `profileId`, `profileName` e `profileVersion`
nulos; `OnuDetail.thresholds` traz os limites em vigor. `Dashboard.onuState` informa se a
separação online/offline tem fonte: com `unsupported`, online e offline não são contagens.

## Operações

1. `POST /operations/preview` devolve `previewToken`, validade (`PREVIEW_TTL_S`), alvo
   (serial, modelo, PON, ONU-ID), perfil/versão, `vlan`, etapas e, quando a operação não
   pode seguir, `blockedReason`. No modo real `steps[].command` é `null`: os comandos ficam
   no servidor local e só aparecem na etapa depois de executados.
2. `POST /operations` confirma com o `previewToken` (e `confirmSerial` no
   desprovisionamento). A prévia vale uma vez, só para quem a gerou; a confirmação confere
   de novo papel, liberação da escrita, alvo e versão do perfil, e reserva o ONU-ID.
   Responde `201` na criação e `200` quando a mesma `Idempotency-Key` é repetida.
3. `GET /operations/:id` mostra o progresso por etapa. Estados finais: `succeeded`, `failed`
   e `needs_review` (resultado não comprovado por leitura). `checks` traz, em separado,
   `service`, `opticalActivation` e `pppoe`; `recovery` traz o perfil e o estado
   registrados antes de um desprovisionamento.

Tipos de serviço: `Profile.serviceType` é `bridge` (VLAN na porta LAN), `veip` (ONT de outro
fabricante: a OLT só entrega a VLAN) ou `router` (ONT Fiberhome com PPPoE e Wi-Fi pela OLT).
Num perfil `router`, `Profile.wifiRadio` diz o rádio Wi-Fi da ONT (`dual_wifi6`, `dual_wifi5` ou
`single_2g`, banda única) e escolhe a sequência de Wi-Fi; nos outros tipos é `null`.
`Profile.onuType` é o tipo com que a ONU é autorizada na OLT quando o perfil o fixa; `null` usa o
tipo informado na descoberta. A regra é `authorizeType`, e a prévia avisa quando os dois diferem.
A prévia de um perfil `router` traz `requiresCustomerAccess: true`; a confirmação precisa
então do campo `customer` (`pppoeUser`, `pppoePassword`, `wifiSsid` (2,4 GHz), `wifiSsid5g` (obrigatório em dual band), `wifiPassword` (compartilhada), nos
formatos de `CUSTOMER_ACCESS_PATTERNS`). Esses dados nunca vão na prévia, nunca são
devolvidos e são apagados do servidor quando a operação termina; nas etapas, as senhas
aparecem como `***`. Um perfil cujo tipo não tem sequência configurada no worker vem com
`blockedReason`.

Erros de `POST /operations`: `400 customer_required`, `400 customer_not_applicable`,
`400 invalid_preview`, `400 serial_mismatch`, `403 forbidden`,
`409 write_disabled`, `409 preview_expired`, `409 preview_used`, `409 idempotency_conflict`,
`409 target_changed`, `409 profile_changed`, `409 onu_id_taken`, `409 operation_pending` e
`409 target_unverified` (PON sem inventário recente).

## Identificação local do cliente

`POST /onus/:id/identification` recebe `{ label: string }` (texto de uma linha, até 200 caracteres; espaços externos removidos; vazio limpa). Exige sessão, operador/admin e CSRF. Salva `onus.label`, evento e auditoria, sem enviar comandos à OLT e sem exigir liberação de escrita. ONUs removidas não podem ser editadas. A pesquisa `serial` também encontra `label`, sem distinguir maiúsculas/minúsculas.

A confirmação de provisionamento aceita `label` opcional em `OperationCreateRequest`, guardado em `target.label` e aplicado ao inventário após sucesso. Coletas não sobrescrevem identificação. Remoção não aceita alterar o campo. Nenhuma migração adicional é necessária.

## VLANs de serviço por porta PON

`ServiceVlan` é um cadastro local (PostgreSQL): cada VLAN pertence a uma porta PON ou, com
`ponId` nulo, é coringa e vale em qualquer PON. Nenhuma rota de `/vlans` fala com a OLT.

No provisionamento, `POST /operations/preview` aceita `vlan` opcional. A regra é a função
`resolveServiceVlan` do contrato: sem `vlan`, vale a da PON da descoberta; PON sem VLAN
cadastrada usa a do perfil; um `vlan` informado só é aceito se for da própria PON ou coringa
(a VLAN de outra PON bloqueia a prévia). A confirmação refaz a conferência e responde
`409 vlan_changed` se o cadastro mudou. A VLAN aplicada fica em `Onu.serviceVlan` e é a
usada na conferência e no registro de recuperação do desprovisionamento.

## HG6145D pré-configurada e descoberta sob demanda (0.8.0)

`wifiRadio: "manual"` (`profile.js create --service router --wifi none`) mantém o serviço
router, mas exige somente `customer.pppoeUser` e `customer.pppoePassword`. Campos Wi-Fi
são descartados pelo servidor nesse perfil. O worker usa `OLT_WRITE_SERVICE_ROUTER_MANUAL`
e `OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL`, sem fallback para a leitura Wi-Fi. Nenhum
comando `onu wifi` é permitido nessa sequência. O equipamento deve ter Wi-Fi e ACL
preparados à mão; o painel não libera ACL nem testa acesso remoto.

`POST /discoveries/refresh` → `DiscoveryRefreshResult`: operador/admin, sessão + CSRF,
CAP_DISCOVERY. Enfileira `discovery_refresh` com prioridade 10 no worker local; não autoriza
ONUs e não altera inventário. Uma solicitação por OLT a cada 30 segundos e nunca duas
pendentes. Aguarda até 25 s; retorna completed, failed ou queued (a lista continua sendo
revalidada pelo painel). Falha de leitura preserva todas as descobertas anteriores.

## Usuários do painel

`UserAccount` nunca traz senha nem hash. Nome de usuário: 3 a 32 caracteres minúsculos
(`usernameProblem`); senha: 12 a 128 caracteres (`passwordProblem`). `PATCH /users/:id` muda só
os campos enviados; `password` redefine a senha e `active: false` desativa a conta, e ambos
encerram as sessões abertas dela. A mudança de perfil vale na requisição seguinte. Um
administrador não altera a própria conta por essa rota (`userChangeProblem`), o que garante
sempre um administrador ativo. `POST /session/password` exige a senha atual, mantém a sessão
que fez a troca e encerra as outras; erros contam no limite de tentativas do login. A
auditoria (`user.create`, `user.update`, `session.password`) registra quem, o quê e o
resultado, nunca a senha. Não há migração: usa as tabelas `users` e `sessions` existentes.
O procedimento `node dist/tools/user.js` continua valendo para criar o primeiro administrador
ou recuperar o acesso pelo servidor.
