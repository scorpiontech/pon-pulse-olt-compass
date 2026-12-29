# Atualização da VM para a Etapa 3

A Etapa 3 acrescenta a fila de operações (provisionar e desprovisionar), a leitura de
descobertas e a ferramenta de perfis. **Depois da atualização nada muda no comportamento**:
a coleta continua como estava e as escritas seguem desligadas até você liberar cada tipo
em `worker.env`, conforme `docs/homologacao-escrita.md`.

## 1. Atualizar

O pacote atual tem como alvo Ubuntu Server 22.04 LTS. Antes de parar os serviços,
confira o checksum e execute `scripts/check-ubuntu22.sh` do pacote extraído, conforme
`docs/instalacao.md`, seção 3. Não faça downgrade do sistema operacional ou do PostgreSQL
sobre uma VM existente: para trocar de sistema, prepare outra VM e restaure um backup
compatível. Os arquivos de `/etc/gtech-olt/` serão preservados.

```bash
sudo /opt/gtech-olt/scripts/backup.sh
sudo systemctl stop gtech-olt-worker gtech-olt-api
sudo tar -xzf gtech-olt-ubuntu22.04-<nova data>.tar.gz -C /opt --no-same-owner
cd /opt/gtech-olt/backend && sudo npm ci --omit=dev
sudo /opt/gtech-olt/scripts/migrate.sh          # aplica as migrações novas (002, 003)
sudo systemctl start gtech-olt-api gtech-olt-worker
```

A migração `002_operations.sql` só cria tabela, colunas e índices novos (prévias, vínculo
da operação a usuário/alvo/perfil, reserva de ONU-ID). A `003_service_types.sql` acrescenta o
tipo de serviço do perfil (os perfis existentes ficam como `bridge`) e duas colunas nas
operações. Nenhuma altera dados de coleta.

## 2. Arquivos de configuração

Os arquivos em `/etc/gtech-olt/` não são sobrescritos. As chaves novas têm valor padrão
seguro (tudo desligado), então a atualização funciona sem editá-los. Para usar a Etapa 3,
copie os blocos novos dos modelos:

- `deploy/env/worker.env.example`: bloco "Etapa 3: descobertas e escritas".
- `deploy/env/worker.rp1300-ib.env.example`: sequências do RP1300-IB já usadas à mão pelo
  operador (autorizar, bridge, ONT de outro fabricante, ONT Fiberhome, remover, gravar).
- `deploy/env/api.env.example`: `PREVIEW_TTL_S` (validade da prévia; padrão 300 s).

O worker recusa iniciar se um tipo de escrita for ligado sem as sequências, sem a leitura
do modo de autenticação ou sem `WRITE_HOMOLOGATION_REF`. A mensagem no
`journalctl -u gtech-olt-worker` diz o que falta.

## 3. Conferir depois de atualizar

```bash
systemctl status gtech-olt-api gtech-olt-worker --no-pager
curl -sk https://olt.gtech.lan/api/v1/health
journalctl -u gtech-olt-worker -n 20 --no-pager     # "... escritas liberadas: nenhuma"
```

No painel: Configuração mostra "Modo de escrita: Somente leitura"; em Operações, a prévia
informa que a escrita não está liberada. As coletas seguem com a mesma saúde de antes.

## 4. Perfis de serviço

O provisionamento usa a versão mais recente de um perfil com homologação registrada:

```bash
cd /opt/gtech-olt/backend
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; node dist/tools/profile.js create Residencial --models <MODELO1>,<MODELO2> --vlan <VLAN> --lan 1'
# Tipo de serviço: --service bridge (padrão), veip (ONT de outro fabricante) ou router (ONT Fiberhome com PPPoE e Wi-Fi pela OLT)
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; node dist/tools/profile.js create "Roteador Fiberhome" --service router --models <TIPO> --vlan <VLAN>'
# Rádio Wi-Fi da ONT roteada: --wifi wifi6 (2,4 e 5 GHz, padrão), wifi5 (2,4 e 5 GHz sem ax) ou 2g (banda única)
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; node dist/tools/profile.js create "ONT Fiberhome 2.4G" --service router --wifi 2g --models 5506-SFU --vlan <VLAN>'
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; node dist/tools/profile.js approve Residencial 1 "<data, responsável, firmware, nº do registro>"'
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; node dist/tools/profile.js list'
```

Use em `--models` o texto exato da coluna de tipo/modelo que a OLT mostra. Criar uma nova
versão invalida as prévias feitas com a anterior.

## 5. Voltar atrás

- Desligar as escritas: `CAP_PROVISION=false` e `CAP_DEPROVISION=false` em `worker.env` e
  `sudo systemctl restart gtech-olt-worker`. Operações na fila são canceladas sem tocar na
  OLT; uma operação que já tinha escrito fica como "Requer revisão".
- Voltar ao pacote anterior: restaure o backup da seção 1 com `scripts/restore.sh` e
  extraia o pacote antigo. A migração 002 não tem reversão automática.

## Identificação do cliente (0.4.4)

Após atualizar, entre como operador ou administrador. Abra ONUs, clique no serial e use **Editar identificação** → **Nome do cliente / Descrição** → **Salvar identificação**. Na lista, pesquise por serial ou cliente. No provisionamento, o campo é opcional e fica no inventário após sucesso. Pode ficar vazio, tem limite de 200 caracteres e não modifica a OLT. Não precisa mudar `worker.env` nem habilitar escritas para editar ONUs existentes.


## Estado Online/Offline (0.4.5)

A coleta agora pode combinar a whitelist com `show authorization <frame>/<slot>/<pon>`.
Na VM, após atualizar o pacote, mantenha `CAP_INVENTORY=true` e adicione
`CAP_ONU_STATE=true` em `/etc/gtech-olt/worker.env`. Reinicie `gtech-olt-worker`.
Não há nova migração nem alteração nos comandos de escrita. `CAP_PROVISION` e
`CAP_DEPROVISION` continuam desligadas; não precisa ativar SNMP ou óptica.

`ST=A` com `OST=up` significa Online; `ST=A` com `OST=dn` significa Offline (a CLI do
RP1300-IB abrevia "down" como `dn`; a partir da 0.4.6 as duas formas são aceitas).
Preautorizada/reservada (`P`/`R`) fica Desconhecido. Cada leitura precisa confirmar
ONU-ID e serial da whitelist. Se falhar ou divergir, a PON não é reconciliada nessa
rodada: último estado/horário e identificação são preservados, com motivo da falha
(e último estado marcado desatualizado). PON vazia só vale após whitelist completa;
não se consulta autorização quando ela não tem ONUs. O sucesso seguinte limpa a falha.

Confira a ONU de bancada no painel e compare com `show authorization 1/1/1` na OLT.
Para testar Offline, desconecte somente a ONU de bancada e confirme `OST=dn` na CLI;
reconecte para confirmar Online. Isso verifica enlace óptico, não sessão PPPoE.

## Prévia com o painel aberto por HTTP (0.4.7)

Com o painel aberto por HTTP no endereço da VM (sem HTTPS), "Gerar prévia" falhava com
`crypto.randomUUID is not a function` e a etapa de confirmação não aparecia: o navegador
só oferece essa função em HTTPS ou localhost. A chave de idempotência passou a ser gerada
com `crypto.getRandomValues`, disponível nos dois casos. Só o painel mudou; não há migração
nem alteração no `worker.env`. Depois de atualizar, recarregue o painel com Ctrl+F5.

## Leitura ilegível depois de uma escrita (0.4.8)

No primeiro desprovisionamento real, a remoção foi aceita pela OLT, mas a leitura de conferência
(`show whitelist phy-id`) voltou sem o cabeçalho da tabela e a operação terminou em "Requer revisão",
sem enviar o `save`. A causa na OLT não foi capturada. Como leitura não altera a OLT, uma resposta que
não pôde ser interpretada passa a ser repetida uma vez, em sessão Telnet nova; se continuar ilegível,
o resultado segue sendo "Requer revisão". A mensagem agora distingue "a OLT devolveu uma resposta
vazia" de "cabeçalho da tabela não encontrado".

## Resposta da OLT na mensagem de leitura ilegível (0.4.9)

Depois do primeiro desprovisionamento na OLT real, a conferência e, em seguida, a coleta de
inventário das 16 PONs passaram a falhar com "cabeçalho da tabela não encontrado", sem que a
tela mostrasse o que a OLT devolveu. A mensagem agora traz a primeira linha da resposta
(`a OLT respondeu "..."`), para que a causa apareça no alarme e na operação. Nenhum comando
enviado à OLT mudou.

A mensagem também informa o prompt da sessão (`prompt da OLT: "..."`), que mostra em que modo
da CLI a leitura foi feita. Em tabela com coluna de senha, uma linha de dados nunca é citada.

## Lista de ONUs vazia só com a faixa de título (0.4.10)

Captura real de 2026-12-21: depois de removida a última ONU, `show whitelist phy-id 1/1/1`
devolve apenas ` ----- Physical Address Whitelist -----`, sem cabeçalho nem rodapé
`slot s pon p item 0` (formato visto em 2026-12-19). O interpretador recusava essa resposta,
o que deixou a operação em "Requer revisão" e as 16 PONs sem leitura. Agora essa faixa exata,
sozinha, vale como PON verificada com zero ONUs; qualquer outra linha junto continua sendo erro.

O `probe.js` deixou de parar quando não consegue gravar em `fixtures/real` (caso de rodar como
o usuário do worker): ele avisa e mostra a resposta anonimizada na tela.

## VLANs por porta PON (0.5.0)

A VLAN do serviço deixou de vir só do perfil. A tela **VLANs** do painel guarda a VLAN de cada
porta PON e as VLANs coringa (válidas em qualquer PON, para equipamento novo ou resetado). O
provisionamento sugere a VLAN da porta onde a ONU foi descoberta, permite trocar por uma
coringa e recusa a VLAN de outra porta. Um único perfil por tipo de serviço atende as 16 PONs.

- Migração nova: `004_service_vlans.sql` (tabela `service_vlans` e a coluna da VLAN na prévia,
  na operação e na ONU). É aplicada pelo `scripts/migrate.sh`.
- O cadastro é local: nada cria ou altera VLAN na OLT nem no uplink. Só administradores o alteram.
- PON sem VLAN cadastrada continua usando a VLAN do perfil, como antes.
- ONUs provisionadas antes desta versão não têm a VLAN registrada; para elas vale a do perfil.
- Não há alteração no `worker.env`: as sequências já usam `{vlan}`.

## CPU Fiberhome em centésimos (0.5.1)

O coletor aceita escala explícita: `SNMP_CPU_DIVISOR=1` mantém percentual direto;
`SNMP_CPU_DIVISOR=100` converte centésimos (2142 → 21,42%, 42 → 0,42%). Não há
heurística baseada no tamanho do valor. Leituras inválidas continuam indisponíveis,
nunca zero. Para a leitura da controladora slot 9 apresentada na bancada:

```env
CAP_CPU=true
SNMP_CPU_OID=1.3.6.1.4.1.5875.800.3.9.8.1.1.5.9
SNMP_CPU_DIVISOR=100
SNMP_CPU_SCOPE='Controladora slot 9'
```

Atualize o pacote antes de ativar CPU e reinicie `gtech-olt-worker`. Sem migração
nova. Confirme o percentual com a leitura da própria OLT; o print SNMP identifica
o valor bruto, não comprova sozinho a escala. `sysUpTime.0` é o tempo do agente
SNMP, não uma comprovação do tempo de atividade do sistema.


## ONT roteada Fiberhome: rádio Wi-Fi por perfil (0.6.0)

Há migração nova (`005_wifi_radio.sql`): rode `scripts/migrate.sh` na atualização.

O perfil `router` passa a dizer qual rádio Wi-Fi a ONT tem, e cada rádio usa a sua sequência
no `worker.env`:

| `profile.js create --wifi` | Rádio | Sequência no `worker.env` |
|---|---|---|
| `wifi6` (padrão) | 2,4 e 5 GHz, Wi-Fi 6 | `OLT_WRITE_SERVICE_ROUTER` |
| `wifi5` | 2,4 e 5 GHz, sem ax | `OLT_WRITE_SERVICE_ROUTER_WIFI5` |
| `2g` | banda única, só 2,4 GHz | `OLT_WRITE_SERVICE_ROUTER_2G` |

A leitura de conferência é uma só para os três (`OLT_READ_SERVICE_ROUTER` + `_EXPECT`). Um
perfil cujo rádio não tem sequência preenchida fica bloqueado na prévia; perfis `router` já
existentes continuam como `wifi6`. Os valores prontos estão em
`deploy/env/worker.rp1300-ib.env.example`:

- a sequência `2g` e a leitura foram conferidas em 2026-12-22 na HG6145D (tipo `5506-SFU`):
  `show onu wan-service` mostra modo roteado, VLAN e usuário PPPoE; `show onu running-config`
  mostra o nome da rede e o rádio de 2,4 GHz ligado;
- a sequência `wifi6` vem do roteiro do operador e a `wifi5` ainda não foi conferida numa ONT
  de duas bandas: teste em bancada antes de usar em cliente;
- o Wi-Fi de 5 GHz não entra na leitura de conferência; fica comprovado só pelo aceite do
  comando. Numa ONT de banda única a OLT responde `onu not support 5g wifi` e a operação
  para no serviço, com a autorização já aplicada.

A resposta de `show onu running-config` traz a chave do Wi-Fi em claro e a senha PPPoE
embaralhada. O texto guardado para recuperação num desprovisionamento sai com `***` no lugar
das duas. O `probe.js <pon> <onu-id>` passa a capturar também `show onu wan-service`.

## ONT Fiberhome de duas bandas: tipo na autorização, IPv4 + IPv6 e 5 GHz (0.7.0)

Há migração nova (`006_onu_type.sql`): rode `scripts/migrate.sh` na atualização.

- **Tipo na autorização.** A HG6145D aparece na descoberta como `5506-SFU`, e autorizada com
  esse tipo a OLT recusa o 5 GHz (`onu not support 5g wifi`). O perfil pode fixar o tipo:
  `profile.js create ... --models 5506-SFU --onu-type HG6145E`. `--models` continua sendo o tipo
  que a OLT mostra em Descobertas; `--onu-type` é o que vai no `whitelist add`. A prévia avisa.
- **IPv4 e IPv6.** As três sequências `OLT_WRITE_SERVICE_ROUTER*` do exemplo ganharam
  `onu ipv6-wan-cfg {onu} index 1 ip-stack-mode both ipv6-src-type slaac prefix-src-type delegate`
  logo depois da WAN (antes dela a OLT responde `getWANConnectionIpv6:error ret -5`).
- **Conferência.** A leitura passa a exigir `ip-stack-mode both` e, nos perfis de duas bandas, o
  nome da rede e o rádio ligado também no `serv-no 2`. A banda única usa
  `OLT_READ_SERVICE_ROUTER_EXPECT_2G`. Copie as 6 linhas `OLT_*_SERVICE_ROUTER*` do exemplo.
- O painel envia **o mesmo nome e a mesma senha** de Wi-Fi nas duas bandas.

Conferido na bancada em 2026-12-23 (HG6145D, autorizada como `HG6145E`): PPPoE com IPv4, IPv6 e
prefixo delegado; todos os comandos aceitos e gravados pela OLT. **Não comprovado:** a ONT
continuou transmitindo o nome antigo no 5 GHz depois de reiniciar e de voltar ao padrão de
fábrica. A leitura da OLT prova o que a OLT guardou, não o que a ONT transmite: confira no
celular antes de usar em cliente.

## Nomes independentes por banda (0.7.1)

O painel pede `wifiSsid` para 2,4 GHz e `wifiSsid5g` para 5 GHz; a senha permanece compartilhada. Perfis de banda única não pedem o segundo nome.
Atualize painel e API juntos e, antes de iniciar o worker, substitua as seis linhas `OLT_*_SERVICE_ROUTER*` pelas do exemplo do pacote. As escritas e as leituras do `serv-no 2` usam `{wifi_ssid_5g}`; as do `serv-no 1` continuam com `{wifi_ssid}`. Uma sequência dual band antiga é recusada ao iniciar, evitando ignorar o nome do 5 GHz. Não há nova migração além da 006 da versão 0.7.0.
A leitura confirma o nome guardado na OLT, não o nome transmitido pela ONT; a validação no equipamento continua necessária.

## HG6145D com Wi-Fi manual e botão Forçar descoberta (0.8.0)

Atualize painel, API e worker juntos e aplique `007_manual_wifi.sql` com `scripts/migrate.sh`.
Acrescente apenas `OLT_WRITE_SERVICE_ROUTER_MANUAL` e `OLT_READ_SERVICE_ROUTER_EXPECT_MANUAL`
do exemplo. Preserve as sequências dos demais perfis e a leitura compartilhada
`OLT_READ_SERVICE_ROUTER`, que deve executar wan-service e running-config.
Crie um perfil separado com `--service router --wifi none --models 5506-SFU --onu-type HG6145E`.
Registre a aprovação somente após conferir o caso na bancada. Esse perfil pede só PPPoE,
aplica VLAN/IPv4/IPv6, mantém vínculos `entries 4 fe1 fe2 ssid1 ssid5` e não escreve Wi-Fi.
Diferente da proposta inicial `entries 2`, manter os SSIDs no vínculo WAN é necessário
para não excluí-los da conexão de Internet; isso não configura nome/senha ou liga rádios.

Prepare ICMP e HTTP na ONT apenas para as origens de gerência/NOC ou VPN, nunca para
qualquer endereço da Internet; HTTP não cifra credenciais. Prefira HTTPS se suportado.
A sessão PPPoE não garante acesso remoto: confira rotas, ACL e alcance do endereço recebido.
Configure o Wi-Fi manualmente pela ONT e desabilite os SSIDs secundários não utilizados.

Em ONUs → Descobertas pendentes, Forçar descoberta solicita leitura real via fila local,
com CAP_DISCOVERY; não é somente atualizar o navegador. Falha preserva a lista anterior.

## ONT de outro fabricante: VEIP transparente (0.8.2, substitui a 0.8.1)

Sem migração nova. Atualize painel, API e worker e copie do exemplo as três linhas
`OLT_WRITE_SERVICE_VEIP`, `OLT_READ_SERVICE_VEIP` e `OLT_READ_SERVICE_VEIP_EXPECT`.
Conferido com a TP-Link XC220-G3, que a OLT descobre e autoriza como tipo `HG260`:
a VEIP não aceita tráfego sem marcação, e a VLAN da WAN da ONT tem de ser a mesma aplicada
na OLT (`onu veip <id> cvlan-tpid 33024 cvlan-id <vlan> cvlan-cos 0`).
A troca de VLAN da 0.8.1 (`trans-vlan-id`) foi retirada: nos testes de 2026-12-29 a OLT guardou
o comando mas não trocou a VLAN, nem com o `port-service-mode-profile 1` (transparente) nem com
um perfil 2 (`cvlan tag`, `translate enable`), nos dois sentidos.
O perfil `veip` já criado continua valendo; não é preciso recriar nem aprovar de novo.
Numa ONU que já recebeu `onu veip` à mão, remova-a antes de provisionar pelo painel: a OLT recusa
uma segunda VEIP com o mesmo `cvlan-id`.

## Usuários pelo painel e telas adaptadas ao celular (0.9.0)

Sem migração de banco e sem mudança no `worker.env`. Depois de atualizar, o administrador
encontra o item **Usuários** no menu: cria uma conta por pessoa, escolhe o perfil
(visualizador, operador ou administrador), redefine senha e desativa contas. Cada pessoa troca
a própria senha no botão com o nome dela, no topo da tela. O procedimento
`node dist/tools/user.js` continua disponível no servidor para recuperar o acesso.
