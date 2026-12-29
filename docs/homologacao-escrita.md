# Roteiro de homologação das escritas (RP1300-IB)

Este roteiro libera, um tipo por vez, o provisionamento e o desprovisionamento. O código
**não traz nenhum comando de escrita**: as sequências ficam em `/etc/gtech-olt/worker.env`
e só devem ser preenchidas com o que foi testado à mão na OLT. Tudo aqui é feito em janela
combinada, com **ONU de bancada**, nunca com assinante em produção.

O que o servidor faz sozinho em cada operação, e que você vai conferir:

```text
prévia (API)  → confirmação: papel, validade, alvo, versão do perfil, reserva do ONU-ID
worker        → 1 relê a OLT (firmware, serial, modo de autenticação, ONU-ID)
                2 envia a sequência da etapa   3 confere por leitura
                4 grava a configuração         5 confere a persistência
queda do Telnet ou reinício no meio de uma escrita → relê a OLT antes de decidir;
sem resposta clara → "Requer revisão" e nada mais é enviado
```

## 0. Pré-requisitos

| # | Item | Feito |
|---|---|---|
| 0.1 | `docs/testes-vm.md` seções 1 a 3 concluídas; `CAP_INVENTORY=true` em uso | ☐ |
| 0.2 | VM atualizada conforme `docs/atualizacao-etapa3.md`; backup recente | ☐ |
| 0.3 | Backup da configuração da OLT feito pelo procedimento do fabricante | ☐ |
| 0.4 | ONU de bancada disponível, PON e modelo anotados | ☐ |
| 0.5 | Conta Telnet do painel com permissão para os comandos usados | ☐ |

## 1. Capturar à mão cada comando

Em uma sessão Telnet manual, execute e guarde a saída (redigida) de cada item. Anote a
sintaxe exata, o modo da CLI em que o comando funciona e a mensagem de erro quando o alvo
não existe.

| Chave em `worker.env` | O que precisa fazer | Marcadores obrigatórios |
|---|---|---|
| `OLT_CLI_DISCOVERY` | Listar ONUs vistas e não autorizadas. No RP1300-IB: `show discovery {frame}/{slot}` (a resposta diz a PON de cada ONU) | `{pon}` ou `{slot}` |
| `OLT_READ_AUTH_MODE` + `_EXPECT` | Mostrar o modo de autenticação da PON; `_EXPECT` é o texto do modo homologado (whitelist física). No RP1300-IB: `show port authentication-mode all` com `^slot {slot} pon {pon} ,auth mode is physical id[.]` | `{pon}` no comando ou no `_EXPECT` |
| `OLT_WRITE_AUTHORIZE` | Autorizar o serial no ONU-ID informado | `{serial}`, `{onu}` |
| `OLT_WRITE_SERVICE` | Aplicar o serviço do perfil (VLAN, porta LAN) | `{onu}` |
| `OLT_READ_SERVICE` + `_EXPECT` | Mostrar o serviço da ONU; `_EXPECT` casa só quando o serviço existe | `{onu}` |
| `OLT_WRITE_DEAUTHORIZE` | Retirar o serviço e a autorização | `{onu}` |
| `OLT_WRITE_SAVE` | Gravar a configuração | — |
| `OLT_READ_PERSISTENCE` + `_EXPECT` (opcional) | Comprovar que a configuração foi gravada | — |

As sequências que o operador já usa à mão no RP1300-IB (autorizar, bridge, ONT de outro
fabricante, ONT Fiberhome com PPPoE e Wi-Fi, remover e gravar) estão prontas em
`deploy/env/worker.rp1300-ib.env.example`. A leitura do bridge e a da ONT Fiberhome roteada
e a da ONT de outro fabricante (VEIP, TP-Link XC220-G3 em 2026-12-28) já foram conferidas com
respostas reais.

Tipos de serviço: o perfil escolhe a sequência com `profile.js create ... --service
bridge|veip|router`. `veip` usa `OLT_WRITE_SERVICE_VEIP` e `router` usa
`OLT_WRITE_SERVICE_ROUTER`, cada um com a sua leitura (`OLT_READ_SERVICE_<TIPO>` +
`_EXPECT`); um tipo sem os três campos fica bloqueado na prévia. No tipo `router` o perfil
também diz o rádio Wi-Fi da ONT (`--wifi wifi6|wifi5|2g`): `wifi5` usa
`OLT_WRITE_SERVICE_ROUTER_WIFI5` e `2g` (banda única) usa `OLT_WRITE_SERVICE_ROUTER_2G`, com a
mesma leitura; um rádio sem sequência fica bloqueado. O texto esperado pode ser próprio do rádio
(`OLT_READ_SERVICE_ROUTER_EXPECT_WIFI5`, `_2G`); vazio, vale o geral. Quando o tipo que a OLT sugere
na descoberta não libera tudo o que a ONT tem, o perfil fixa o tipo da autorização com
`--onu-type` (a HG6145D aparece como `5506-SFU` e é autorizada como `HG6145E`). No tipo `router` o painel
pede usuário e senha PPPoE, nome e senha do Wi-Fi na confirmação: os valores só aceitam
letras, números e pontuação sem efeito na CLI, as senhas saem como `***` nas etapas e são
apagadas do banco quando a operação termina.

Regras das sequências: comandos separados por `;` (inclua a entrada e a saída do contexto
da PON quando o comando exigir); marcadores aceitos `{frame} {slot} {pon} {onu} {serial}
{model} {vlan} {lan} {vlan_mode} {line_profile}` (e `{pppoe_user} {pppoe_password} {wifi_ssid} {wifi_ssid_5g}
{wifi_password}` no serviço `router`); `_EXPECT` é expressão regular e pode usar
os mesmos marcadores (ex.: o ONU-ID e a VLAN do alvo). Uma sequência de autorização ou
remoção sem o marcador do alvo é recusada na partida do worker, assim como qualquer
sequência com `no whitelist phy-id` sem `{serial}` logo depois (nesta CLI isso apaga todas
as ONUs da PON). O `{serial}` é enviado como a OLT o exibe, com as minúsculas.

No RP1300-IB a resposta de `show discovery <frame>/<slot>` já é interpretada (captura de
2026-12-20). Para outro comando: se a saída não for uma tabela com `Phy-ID` e `Type`, não ligue
`CAP_DISCOVERY`: o interpretador (`parseDiscovery` em `backend/src/driver/an6001.ts`)
precisa ser ajustado ao formato real primeiro. Traga a captura para `backend/fixtures/real/`.

## 2. Descobertas (somente leitura)

1. Preencha `OLT_CLI_DISCOVERY`, ligue `CAP_DISCOVERY=true` e reinicie o worker.
2. Ligue a ONU de bancada sem autorizá-la.

| # | Teste | Esperado | Resultado |
|---|---|---|---|
| 2.1 | Dashboard e Operações → Provisionar | A ONU aparece como descoberta, com serial e modelo iguais aos da CLI; fora da soma de autorizadas | |
| 2.2 | Desligar a ONU e aguardar uma coleta | A descoberta some | |
| 2.3 | Cortar o Telnet por 5 min | Inventário e descobertas anteriores mantidos, marcados como desatualizados | |

## 3. Provisionamento

1. Crie e homologue o perfil (`docs/atualizacao-etapa3.md`, seção 4).
2. Preencha as sequências, `WRITE_HOMOLOGATION_REF` e ligue **só** `CAP_PROVISION=true`.
3. Reinicie o worker; o log deve dizer `escritas liberadas: provisionar`.

| # | Teste | Esperado | Resultado |
|---|---|---|---|
| 3.1 | Prévia como operador | Serial/PHY-ID, modelo, PON, ONU-ID livre, perfil com versão e VLAN; nenhum comando enviado à OLT | |
| 3.2 | Confirmar | Operação na fila; etapas em ordem; releitura antes da primeira escrita | |
| 3.3 | Conferir na CLI ao final | Serial no ONU-ID da prévia; serviço igual ao perfil; configuração gravada | |
| 3.4 | Resultado no painel | "Serviço configurado" confirmado; "Ativação óptica" e "Teste PPPoE" em linhas separadas | |
| 3.5 | PPPoE no concentrador | Sessão do assinante de teste estabelecida (o painel não testa PPPoE) | |
| 3.6 | Reiniciar a OLT em janela, se o procedimento prever | Cadastro e serviço permanecem | |
| 3.7 | Clicar duas vezes em Confirmar / reenviar o mesmo pedido | Uma única operação | |
| 3.8 | Gerar a prévia, autorizar outra ONU à mão no mesmo ONU-ID, confirmar | Interrompida na releitura, "ONU-ID ocupado", nenhuma escrita | |
| 3.9 | Gerar a prévia, desligar a ONU, aguardar e confirmar | Recusada ("alvo mudou") | |
| 3.10 | Deixar a prévia passar da validade | Recusada ("a prévia expirou") | |
| 3.11 | Visualizador tenta confirmar | Botão indisponível; via `curl`, HTTP 403 e linha em `audit_log` | |
| 3.12 | Perfil com VLAN inexistente na OLT (bancada) | Falha na etapa do serviço; painel mostra a autorização como alteração já aplicada | |
| 3.13 | Derrubar o Telnet da VM durante a autorização (`ufw`/ACL) | Releitura ao voltar; se a leitura confirmar, segue; senão "Requer revisão" | |
| 3.14 | `systemctl restart gtech-olt-worker` durante a execução | Ao subir, relê a OLT antes de continuar; nunca repete escrita às cegas | |

### 3B. Outros tipos de serviço

Repita 3.1 a 3.5 com uma ONU de bancada de cada tipo que for usar.

| # | Teste | Esperado | Resultado |
|---|---|---|---|
| 3B.1 | Perfil `veip`, ONT de outro fabricante com PPPoE na WAN marcada na mesma VLAN do provisionamento | A OLT guarda a VEIP sem troca de VLAN e o PPPoE sobe nessa VLAN; o painel avisa que PPPoE e Wi-Fi ficam na ONT e que a WAN precisa sair marcada na mesma VLAN | |
| 3B.2 | Perfil `router`, ONT Fiberhome Wi-Fi 6 | PPPoE sobe; Wi-Fi 2,4 e 5 GHz com o nome e a senha digitados | |
| 3B.3 | Detalhe da operação e `operation_steps` no banco | Senhas como `***`; `operations.customer` nulo ao final | |
| 3B.4 | Perfil `router --wifi wifi6` em ONT de banda única | A OLT recusa o 5 GHz (`onu not support 5g wifi`); operação para no serviço, autorização listada como aplicada | |
| 3B.4a | Perfil `router --wifi 2g`, ONT de banda única (HG6145D) | PPPoE sobe; Wi-Fi 2,4 GHz com o nome e a senha digitados; nenhum comando de 5 GHz enviado | |
| 3B.4b | Perfil `router --wifi wifi5`, ONT Wi-Fi 5 de duas bandas | PPPoE sobe; Wi-Fi 2,4 e 5 GHz com o nome e a senha digitados | |
| 3B.4c | Perfil `router --wifi wifi6 --onu-type HG6145E`, HG6145D (descoberta como 5506-SFU) | Autorizada como HG6145E; PPPoE com IPv4 e IPv6; Wi-Fi 2,4 e 5 GHz **transmitindo** o nome e a senha digitados (conferir no celular, não só na leitura da OLT) | |
| 3B.5 | Senha com espaço ou `;` na confirmação | Recusada antes de criar a operação | |

## 4. Desprovisionamento

Só depois da seção 3 aprovada. Ligue `CAP_DEPROVISION=true` e reinicie o worker.

| # | Teste | Esperado | Resultado |
|---|---|---|---|
| 4.1 | Operador abre Operações | Desprovisionar indisponível; via `curl`, HTTP 403 | |
| 4.2 | Prévia como administrador | Impacto descrito; exige digitar o serial | |
| 4.3 | Serial digitado errado | Recusado | |
| 4.4 | Confirmar com o serial certo | Releitura de serial, PON e ONU-ID; remoção; leitura confirma ausência | |
| 4.5 | Conferir na CLI | Sem cadastro e sem serviço da ONU; configuração gravada | |
| 4.6 | Detalhe da operação | "Registro para recuperação" com perfil, versão, VLAN e o serviço lido antes | |
| 4.7 | Tela da ONU e histórico de operações | Histórico e eventos preservados | |
| 4.8 | Mover a ONU de ONU-ID à mão entre a prévia e a confirmação | Interrompida na releitura, nenhuma escrita | |
| 4.10 | Remover uma ONU cadastrada à mão (sem perfil no painel) | Cadastro removido e conferido; "Serviço configurado" fica como não verificado | |
| 4.9 | Reprovisionar a ONU usando o registro de recuperação | Serviço de volta com o mesmo perfil | |

## 5. Registro

Guarde este quadro preenchido (e as capturas redigidas) junto do backup da VM. O
identificador abaixo é o valor de `WRITE_HOMOLOGATION_REF`; ele aparece na tela de
Configuração e nas pré-condições de cada operação.

| Campo | Valor |
|---|---|
| Identificador do registro | |
| Data e janela | |
| Responsável | |
| OLT / firmware lido em `show version` | |
| Revisão de hardware | |
| Versão do pacote (`gtech-olt-<data>`) | |
| Tipos liberados | ☐ descobertas ☐ provisionar ☐ desprovisionar |
| Itens reprovados e providência | |

| Item | Data | Saída redigida (arquivo) | Resultado | Quem conferiu |
|---|---|---|---|---|
| 2.1 … 2.3 | | | | |
| 3.1 … 3.14 | | | | |
| 4.1 … 4.9 | | | | |

Qualquer mudança de firmware, de sintaxe ou de perfil exige repetir os itens afetados
antes de manter a escrita ligada (`WRITE_FIRMWARE_MATCH` bloqueia firmware diferente).

## O que foi testado fora da OLT

`backend/test/operations.test.ts` cobre, com banco real e OLT sintética: pedido duplicado,
ONU-ID ocupado (no painel e na OLT), alvo alterado após a prévia, acesso negado, prévia
expirada ou de outro usuário, falha parcial, queda do Telnet (com e sem releitura
conclusiva), reinício do worker e liberação separada de cada escrita. As sequências desses
testes são sintéticas e **não comprovam** a sintaxe do firmware.

## Caso HG6145D pré-configurada (0.8.0)

1. Preparar ACL ICMP/HTTP limitada ao NOC/VPN; testar gerência pela WAN sem expor a Internet.
2. Perfil separado `router --wifi none`, tipo autorizado HG6145E apenas conforme bancada.
3. Confirmar com somente usuário/senha PPPoE, VLAN da PON e IPv4/IPv6; nenhum `onu wifi`.
4. Conferir na ONT que a ACL e o Wi-Fi pré-configurados foram preservados após criar a WAN.
5. Conferir PPPoE e prefixo IPv6 no concentrador, configurar ambos os Wi-Fi pela web,
   desabilitar SSIDs extras e conferir no celular. Sucesso na OLT não prova essas etapas.
6. Forçar descoberta como operador; conferir a lista com a CLI. Visualizador não pode solicitar;
   repetição imediata deve ser recusada; falha de leitura não limpa a lista.
