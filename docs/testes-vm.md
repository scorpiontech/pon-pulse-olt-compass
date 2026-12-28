# Testes a realizar na VM e na OLT

## O que já foi testado fora da VM

No ambiente de desenvolvimento, com PostgreSQL local, OLT sintética (`backend/tools/fake-olt.mjs`)
e Nginx com certificado autoassinado:

- `cd backend && npm test`: 54 testes — sessão Telnet (negociação, login, eco, paginação,
  erro, timeout), interpretadores, fila com prioridade, recuo dos coletores, reconciliação de
  inventário, óptica, uplink com mudança de ifIndex, alarmes sem duplicidade, login, CSRF,
  papéis e leituras sem dado.
- Build estático servido pelo Nginx com o template deste repositório; login, inventário,
  coleta óptica sob demanda, bloqueio de escrita e saída, pelo navegador.

**Não foi testado** e depende da VM/OLT: o cliente SNMP real (`net-snmp`, v3 authPriv), o
formato real das respostas da CLI na RP1300-IB, os comandos de modo da CLI, o recebimento de
syslog da OLT e as unidades systemd. As respostas sintéticas foram escritas a partir do guia
CLI e **não comprovam** o formato do firmware.

Os testes de banco só rodam com `TEST_DATABASE_URL` apontando para um PostgreSQL descartável:

```bash
sudo -u postgres createdb gtech_olt_test
cd backend && TEST_DATABASE_URL=postgresql://gtech_olt:<senha>@127.0.0.1/gtech_olt_test npm test
```

## 1. Base (sem OLT)

| # | Teste | Esperado |
|---|---|---|
| 1.1 | Seção 10 de `instalacao.md` | Serviços ativos, `/health` ok, 401 sem sessão |
| 1.2 | Login com senha errada 5 vezes, depois a correta | 6ª tentativa recusada por 15 min |
| 1.3 | Login como visualizador; tentar reconhecer alarme via `curl` com o cookie | HTTP 403 `forbidden` e linha em `audit_log` |
| 1.4 | `user.js disable <usuario>` com a sessão aberta | Próxima tela volta ao login |
| 1.5 | Acessar o painel de fora da rede administrativa | Recusado pelo Nginx/firewall |
| 1.6 | `scripts/backup.sh` e `scripts/restore.sh` em janela combinada | Dados e usuários de volta |

## 2. SNMP: uplink e tempo do agente (ligados por padrão)

Antes de iniciar o worker, confira na VM:

```bash
snmpget  -v3 -l authPriv -u <user> -a SHA -A '<auth>' -x AES -X '<priv>' <OLT> 1.3.6.1.2.1.1.3.0
snmpwalk -v3 ... <OLT> 1.3.6.1.2.1.31.1.1.1.1      # ifName: use o nome exato em UPLINKS
snmpwalk -v3 ... <OLT> 1.3.6.1.2.1.31.1.1.1.6      # ifHCInOctets deve existir (64 bits)
```

| # | Teste | Esperado |
|---|---|---|
| 2.1 | Configuração → Uplinks mapeados | ifIndex e descrição da porta física correta |
| 2.2 | RX/TX do painel × outro contador (ex.: interface do MikroTik ligada ao uplink) em janela de 5 min | Diferença pequena e coerente; RX da OLT ≈ TX do vizinho |
| 2.3 | Velocidade (`ifHighSpeed`) | Igual à do link; se vier 0, o painel não calcula utilização |
| 2.4 | Parar o worker por 5 min e iniciar | Lacuna no gráfico, sem pico nem queda a zero |
| 2.5 | Bloquear o SNMP da VM por 5 min | Cards "desatualizado" com o último valor; alarme "Coleta sem resposta"; normaliza ao voltar |
| 2.6 | Derrubar e subir um uplink de teste | Um único alarme "Uplink down", normalizado ao voltar |
| 2.7 | Uptime | Rótulo "Tempo do agente SNMP"; uptime do sistema como "não suportado" |

Se a OLT não aceitar SNMPv3 authPriv, registre isso e use `SNMP_VERSION=2c` com comunidade
somente leitura restrita ao IP da VM.

## 3. Telnet: captura real e homologação das leituras

1. Com `CAP_INVENTORY=false` e `CAP_OPTICS=false`, preencha usuário/senha Telnet em `worker.env`.
2. Faça uma sessão manual e anote: prompts de login, prompt da CLI, se é preciso `enable`/modo
   de configuração para os `show` (→ `OLT_CLI_PREAMBLE`) e o comando que entra no contexto
   da PON (→ `OLT_CLI_PON_CONTEXT`).
3. Capture as respostas (só comandos de leitura):

   ```bash
   sudo bash -c 'set -a; . /etc/gtech-olt/worker.env; set +a; cd /opt/gtech-olt/backend && node dist/tools/probe.js <pon> <onu-id>'
   ```

   Grava `fixtures/real/*.txt` anonimizados e informa se o driver interpretou cada resposta.
4. Compare cada arquivo com a tela real, revise a anonimização e traga os arquivos para o
   repositório (`backend/fixtures/real/`), com `<nome>.expected.json` conferido à mão.
   `npm test` passa a rodar o driver contra eles.
5. Se o driver **não** interpretar uma resposta, não ligue a capacidade: o interpretador em
   `backend/src/driver/an6001.ts` precisa ser ajustado ao formato real primeiro.

### Resultado da captura de 2026-12-19 (AN6001-G16, RP1300-IB, V101R001)

- Os `show` só respondem em `Admin(config)#`: use `OLT_CLI_PREAMBLE='enable;config'` e a
  senha do enable em `OLT_CLI_PREAMBLE_PASSWORD`. Sem isso a OLT responde `% Unknown command.`
- `show version`, `show card info` e `show whitelist phy-id` de PON **vazia** estão em
  `backend/fixtures/real/` e são interpretados pelo driver (firmware pela coluna `SOFEVER`,
  placas presentes pela coluna `EXIST`, PON vazia pelo rodapé `slot <s> pon <p> item 0`).
- **Ainda sem captura real:** `show onu optical-info` e uma ONU cadastrada **com** senha
  (`Phy-Pwd` preenchida).
- A whitelist tem a coluna `Phy-Pwd`. O driver não a guarda nem a repete em mensagens de
  erro, mas a captura em `fixtures/real` pode trazê-la: apague essa coluna antes de enviar
  o arquivo a alguém.

### Resultado da captura de 2026-12-20 (primeira ONU, PON 1)

- A ONU 1 (tipo `5506-01-A1`) foi cadastrada sem senha: a coluna `Phy-Pwd` vem em branco e a
  linha tem um campo a menos que o cabeçalho. O driver corta a linha pela régua de traços
  abaixo do cabeçalho; só a `Phy-Pwd` pode ficar em branco. Outra coluna vazia, ou texto fora
  das colunas, continua sendo erro de interpretação.
- A captura `show-whitelist-phy-id.1-1.2026-12-20.txt` versionada foi transcrita do print do
  arquivo anonimizado; a conferência que vale é o `probe.js 1` na VM.
- Em uma sessão manual a OLT devolveu só a faixa de título (`----- Physical Address
  Whitelist -----`), sem tabela nem rodapé. O driver trata isso como resposta incompleta: a
  PON fica com o último inventário válido. Se voltar a acontecer com `CAP_INVENTORY=true`,
  anote o horário e o que estava sendo feito na OLT.

### Capturas que faltam para ligar o provisionamento

`probe.js <pon> [onu-id]` agora também grava, sem interpretar, as leituras que ainda não têm
resposta real: `show unauthorized-list`, `show discovery <frame>/<slot>`,
`show authorization <frame>/<slot>/<pon>` e, com o ONU-ID, `show onu running-config`.
Rode com uma ONU ligada e **ainda não autorizada** em alguma PON, para a lista de
descobertas vir preenchida, e envie os arquivos. Em `show onu running-config` de ONT
roteador o `probe` mascara a senha PPPoE e a chave do Wi-Fi, mas confira antes de enviar.

### Resultado de 2026-12-20 (ONU Bridge autorizada)

- As fixtures de autorização e running-config foram transcritas do print anonimizado do
  operador; os testes não substituem uma nova captura na VM.
- `show authorization 1/1/1` mostra ONU 1, `ST A`, `OST up`, tipo `5506-01-A1`, fabricante
  `ITBS`, modelo real `R1v2`. O interpretador confere total, slot/PON, ONU-ID, estados e a
  confirmação final. Não devolve `PhyPwd`, `LogicId` ou `LogicPwd`.
- O `probe` agora interpreta autorização. Isso não liga a coleta de estado online/offline
  no painel nem altera a conferência de cadastro das operações, que usa a whitelist.
- O exemplo `worker.rp1300-ib.env.example` contém `OLT_READ_SERVICE` e `_EXPECT` para Bridge.
  O texto esperado exige a linha inteira da ONU, LAN e VLAN do perfil. A captura tem VLAN
  **3001**, mas isso não muda o padrão **2000 + PON** da rede: o perfil escolhe a VLAN.
- Na VM, copie essas duas linhas para `/etc/gtech-olt/worker.env`, entre aspas simples, e
  confira novamente `probe.js 1 1`. Mantenha `CAP_PROVISION=false` e
  `CAP_DEPROVISION=false` até os testes de homologação de escrita.
- O print do `probe` também confirmou zero descobertas e óptica numérica (-24,43 dBm na ONU,
  -14,98 dBm na OLT, TX da ONU +5,71 dBm). Falta o arquivo bruto de óptica para versionar a
  captura, e falta a confirmação de `save` na OLT real (as running-config de VEIP e router
  foram capturadas depois, em 2026-12-22 e 2026-12-28).

### Resultado da captura de 2026-12-20 (ONU ligada e não autorizada)

- `show discovery 1/1` é a leitura de descobertas: uma seção por PON (`ONU Unauth Table, SLOT,
  PON, ITEM`), tabela com `OnuType` e `PhyId`, e `Command executes success.` no fim. O driver
  confere o slot, a contagem `ITEM` e a confirmação; as colunas `PhyPwd`, `LogicId` e
  `LogicPwd` nunca são lidas e o `probe` as grava como `***`.
- `show unauthorized-list` **não** é usado: o título disse `ITEM = 0` com uma ONU na tabela e a
  resposta não traz slot nem PON.
- `show authorization 1/1/1` sem ONU autorizada devolve `ONU Auth Table, Total ITEM = 0`; o
  formato com ONU ainda não foi visto.
- `show onu running-config` de ONU não autorizada devolve `onu(1 1 1) not authed.` e
  `Command executes failed.`; essa frase agora é tratada como comando recusado pela OLT.
- Falta conferir: `show discovery` sem nenhuma ONU pendente (o driver só aceita a resposta
  vazia com a confirmação da OLT), e o `running-config` de uma ONU autorizada de cada tipo.

| # | Teste (depois de `CAP_INVENTORY=true`) | Esperado |
|---|---|---|
| 3.1 | Total por PON × `show whitelist phy-id` | Iguais; PON vazia mostra 0 "porta verificada" |
| 3.2 | Soma do dashboard | Autorizadas = soma das PONs; descobertas fora da soma |
| 3.3 | Desligar o Telnet da VM por 5 min | Último inventário mantido, marcado "desatualizado"; nenhuma PON zerada |
| 3.4 | `show version` × Configuração | Firmware e revisão iguais aos reportados |

| # | Teste (depois de `CAP_OPTICS=true`) | Esperado |
|---|---|---|
| 3.5 | ONU online: painel × `show onu optical-info` | RX da ONU = RECV POWER, RX da OLT = OLT RECV POWER, TX da ONU = SEND POWER |
| 3.6 | ONU offline | Sem valor ("—") com motivo; nunca 0 dBm |
| 3.7 | "Coletar óptica agora" durante a varredura | Atendida antes do fim do lote; segunda tentativa em 30 s é limitada |
| 3.8 | Carga da OLT durante a varredura | Ajuste `INTERVAL_OPTICS_S` (alvo 5–15 min) conforme CPU/tempo de resposta |

## 4. O que continua desabilitado até haver fonte comprovada

| Item | O que trazer para habilitar |
|---|---|
| Estado online/offline das ONUs | Capturas A/up e A/dn validadas (a OLT escreve `dn`, aceito a partir da 0.4.6); ligar CAP_ONU_STATE com CAP_INVENTORY |
| Descobertas pendentes | `docs/homologacao-escrita.md`, seção 2 (`CAP_DISCOVERY`) |
| CPU | OID da MIB do equipamento e o escopo da leitura (`SNMP_CPU_OID`, `SNMP_CPU_SCOPE`, `CAP_CPU=true`) |
| Uptime do sistema | Fonte que identifique o uptime do sistema (não o do agente) |
| LOS, dying gasp e outros alarmes de ONU | Mensagens reais de syslog/trap: ligue `CAP_SYSLOG=true`, provoque os eventos em ONU de bancada e exporte `alarm_raw_events` para escrever as regras |
| Tabela de alarmes ativos | Comando/tabela validados, para reconciliar eventos perdidos |
| TX do módulo PON | Fonte validada (não confundir com RX da OLT por ONU) |
| Provisionar / desprovisionar | `docs/homologacao-escrita.md`, seções 3 e 4 (`CAP_PROVISION`, `CAP_DEPROVISION`) |

Traps SNMP não são recebidos nesta etapa; alarmes vêm de `ifOperStatus` (uplink), da saúde
dos coletores e, quando houver regras, do syslog.

## 5. Registro

Para cada item, registre data, versão detectada (`show version`), saída redigida e resultado.
Esse registro é o que autoriza ligar cada capacidade e, na etapa 3, cada fluxo de escrita.
