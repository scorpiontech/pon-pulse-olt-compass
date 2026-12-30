# Provisionamento e remoção pelo painel (AN6001-G16, RP1300-IB)

- [x] Três tipos de serviço por perfil: bridge, ONT de outro fabricante (VEIP) e ONT Fiberhome com PPPoE e Wi-Fi pela OLT.
- [x] Tela de provisionamento pede usuário/senha PPPoE e Wi-Fi no tipo roteador; senhas mascaradas nas etapas e apagadas ao fim.
- [x] Sequências do operador prontas em `deploy/env/worker.rp1300-ib.env.example` (escritas continuam desligadas).
- [x] Serial enviado como a OLT o exibe; `no whitelist phy-id` sem serial recusado; remoção de ONU sem perfil no painel.
- [x] `probe.js` captura as leituras que faltam (não autorizadas, discovery, authorization, running-config).

## Depende de capturas da OLT real

- [x] `show discovery <frame>/<slot>` interpretado pela captura real (um comando por slot); `Command executes failed.` vira comando recusado.
- [x] Conferir `show discovery` sem ONU pendente (print do probe: zero pendentes).
- [x] Interpretar autorização real, sem campos secretos, e definir conferência Bridge por ONU/LAN/VLAN.
- [x] Definir `OLT_READ_SERVICE_VEIP/ROUTER` e os `_EXPECT` pelas capturas de cada ONT.
- [x] Pacote 0.4.3 gerado e validado: 20 testes do painel, 126 da API/worker, checksum e interpretadores compilados conferidos.
- [x] Modo de autenticação da PON: `show port authentication-mode all`, conferido pela captura real (todas as 16 PONs em `physical id`).
- [x] Leitura óptica por ONU confirmada no print do probe (`show onu optical-info`).
- [ ] Conferir se `save` pede confirmação e se comandos longos (PPPoE/Wi-Fi) voltam com eco quebrado.
- [ ] Sequência para ONT Wi-Fi 5 ou de banda única (hoje só o padrão Wi-Fi 6 de duas bandas).
- [ ] Entender por que a OLT às vezes devolve só o título da whitelist (voltou a acontecer em 2026-12-20, com a ONU 1 fora da autorização).
- [ ] Receber o arquivo bruto `show onu optical-info` e captura de uma ONU com `Phy-Pwd` preenchida.
- [x] Homologar SNMP (uplinks): validado em 2026-12-30 (`Uplink 1` = `SFP+ 19/1`, único uplink em uso).

## Identificação do cliente

- [x] Editar e salvar identificação local (operador/admin), exibir e pesquisar nas ONUs.
- [x] Informar identificação opcional no provisionamento e preservar após coleta.
- [x] Testar painel (22 testes e navegador) e API/worker (130 testes com PostgreSQL), gerar pacote 0.4.4 atualizado para a VM.

## Estado Online/Offline (0.4.5)

- [x] Integrar autorização ao inventário com CAP_ONU_STATE, preservar identificação e sinalizar falhas sem inventar Offline.
- [x] Testar com PostgreSQL (140 testes da API/worker e 22 do painel), gerar e conferir pacote 0.4.5 e roteiro de atualização da VM.

## Enlace "dn" na autorização (0.4.6)
- [x] Aceitar `OST = dn` (forma real do RP1300-IB) como Offline; valor desconhecido continua sendo falha de leitura.
- [x] Fixture real de 2026-12-21 e teste do interpretador.
- [x] Conferido na VM em 2026-12-30: ONU de bancada (`ITBSF1A6F900`) aparece Offline ao desligar fibra/energia e volta a Online ao religar.

## Prévia em painel aberto por HTTP (0.4.7)
- [x] Gerar a chave de idempotência sem `crypto.randomUUID` (indisponível fora de HTTPS), para a prévia abrir a confirmação.
- [x] Pacote 0.4.7 gerado e conferido (23 testes do painel, 142 da API/worker) e roteiro de atualização da VM.
- [ ] Conferir na VM: "Gerar prévia" abre a etapa de confirmação do desprovisionamento.

## Leitura ilegível depois de uma escrita (0.4.8)

- [x] Leitura de conferência repetida uma vez em sessão nova; mensagem distingue resposta vazia.
- [x] Pacote 0.4.8 gerado e conferido (23 testes do painel, 143 da API/worker) e roteiro de atualização da VM.
- [ ] Conferir na VM com a OLT real: repetir o desprovisionamento e, se voltar "Requer revisão", capturar a mensagem exata.

## Diagnóstico da leitura ilegível (0.4.9)

- [x] Mensagem "cabeçalho da tabela não encontrado" mostra a primeira linha devolvida pela OLT.
- [x] Mensagem inclui o prompt da sessão; linha de dados da lista de ONUs nunca é citada (coluna de senha).
- [x] Pacote 0.4.9 gerado e conferido (23 testes do painel, 144 da API/worker) e roteiro de atualização; substitui a 0.4.8.
- [x] Causa encontrada pelo print da OLT: lista vazia vem só com a faixa de título (corrigido na 0.4.10).

## Lista de ONUs vazia só com a faixa de título (0.4.10)

- [x] `parseWhitelist` aceita a faixa de título sozinha como PON vazia; fixture real de 2026-12-21 e teste.
- [x] `probe.js` não para quando não consegue gravar a captura.
- [ ] Conferir na VM: a ONU removida sai de Autorizadas, aparece em Descobertas e o alarme "Coleta sem resposta" fecha.
- [ ] Gravar com `save` na OLT a remoção da op_1 (a etapa 4 não foi executada).

## VLANs por porta PON (0.5.0)

- [x] Provisionamento Bridge e desprovisionamento validados na OLT real (op_2, op_3, op_4).
- [x] Tela VLANs: VLAN por porta PON e coringas, só administrador altera; preenchimento em sequência.
- [x] Provisionamento sugere a VLAN da porta, aceita coringa e recusa a de outra porta; VLAN aplicada fica na ONU.
- [x] Pacote 0.5.0 gerado e conferido (28 testes do painel, 152 da API/worker) e roteiro de atualização da VM.
- [ ] Conferir na VM: cadastrar 3001-3016 e a coringa 1001, provisionar com um único perfil Bridge.

## CPU Fiberhome (0.5.1)
- [x] Escala explícita configurável, sem deduzir pelo valor: divisor 100 para centésimos.
- [x] Coletor testado com PostgreSQL: 155 testes da API/worker e 28 do painel; pacote e roteiro 0.5.1 gerados.


## ONT roteada Fiberhome por rádio Wi-Fi (0.6.0)
- [x] Perfil `router` com rádio Wi-Fi (Wi-Fi 6, Wi-Fi 5, banda única), uma sequência por rádio e leitura única.
- [x] Leitura conferida com as respostas reais de 2026-12-22 (HG6145D): `show onu wan-service` + `show onu running-config`.
- [x] Chave do Wi-Fi e senha PPPoE fora do texto guardado para recuperação.
- [x] Pacote 0.6.0 gerado e conferido (31 testes do painel, 164 da API/worker) e roteiro de atualização da VM.
- [x] Conferido na VM (op_10): HG6145D provisionada pelo painel com o perfil de banda única.
- [ ] Sequência Wi-Fi 5 de duas bandas: aguarda ONT de bancada e captura real.

## ONT Fiberhome de duas bandas, IPv4 + IPv6 (0.7.0)
- [x] Perfil fixa o tipo da autorização (`--onu-type`): HG6145D descoberta como 5506-SFU, autorizada como HG6145E.
- [x] Sequências do exemplo com IPv4 e IPv6 na WAN; leitura confere IPv6 e as duas bandas (banda única com texto próprio).
- [x] Pacote 0.7.0 gerado e conferido (33 testes do painel, 168 da API/worker) e roteiro de atualização da VM.
- [ ] Conferir na VM e no celular: 5 GHz transmitindo o nome digitado (na bancada a OLT guardou, a ONT não aplicou).
- [x] Escolha do usuário: dois nomes digitados, um por banda.

## Nomes de Wi-Fi por banda (0.7.1)
- [x] Campos independentes, envio e leitura de cada nome, 34 testes do painel e 169 da API/worker, conferência no navegador e pacote 0.7.1.

## HG6145D pré-configurada e descoberta sob demanda (0.8.0)
- [x] Perfil PPPoE sem Wi-Fi, sequência e validação independentes, testes.
- [x] Botão Forçar descoberta com fila local, permissão e limite de solicitações, testes.
- [x] Navegador conferido, 37 testes do painel e 174 da API/worker, pacote 0.8.0 e roteiro da VM.
- [ ] Validar pré-configuração ACL e Wi-Fi manual na ONT real (depende da bancada do usuário).

## ONT de outro fabricante com VEIP transparente (0.8.2, substitui a troca de VLAN da 0.8.1)
- [x] Troca de VLAN na VEIP descartada: testada em 2026-12-29 nos dois sentidos e com dois perfis de serviço, sem funcionar.
- [x] Sequência e leitura VEIP sem troca: mesma VLAN na OLT e na WAN da ONT; leitura recusa linha com troca.
- [x] Avisos do painel dizem que a WAN da ONT precisa sair marcada na mesma VLAN do provisionamento.
- [x] 37 testes do painel e 178 da API/worker, pacote 0.8.2 e roteiro da VM.
- [x] Conferido na VM em 2026-12-29 (`op_30`): XC220-G3 (`HG260`) provisionada pelo painel com perfil `veip` na PON 1/1/1 e `<pppoe-gtech@gtech>` conectado na `vlan3001` no MikroTik.

## Acesso externo HTTPS (olt.gtechsolucoesti.com.br)
- [x] Arquivo Nginx pronto e roteiro de emissão/renovação de certificado SSL (Let's Encrypt) gerados nos Arquivos.
- [x] Aplicado e validado na VM em 2026-12-29: certificado Let's Encrypt emitido (validade 2027-03-29), Nginx HTTPS e acesso externo confirmados no celular via 5G e no navegador.

## Usuários com perfil de acesso e painel em qualquer tela (0.9.0)
- [x] Tela Usuários (só administrador): criar conta, mudar perfil, redefinir senha, desativar e reativar; troca da própria senha no menu da conta.
- [x] Perfis confirmados pelo usuário em 2026-12-29: os três atuais (visualizador, operador, administrador).
- [x] Administrador não rebaixa nem desativa a própria conta; senha redefinida ou conta desativada encerra as sessões.
- [x] Painel adaptado a celular e tablet: menu lateral recolhível, listas em cartões (ONUs, descobertas, alarmes, operações), filtros e formulários em coluna.
- [x] Testes do painel e da API/worker com PostgreSQL, conferência no navegador em 375, 608, 820 e 1280 px, pacote 0.9.0 e roteiro da VM.
- [x] Aplicado na VM em 2026-12-30 (incluído no pacote 0.10.0).
- [ ] Criar uma conta individual para cada técnico na VM.

## Alarmes de ONU: LOS e queda de energia

- [x] Syslog da OLT chegando na VM (`172.17.17.14:5514`); só traz comandos da CLI, nenhum alarme de ONU.
- [x] Fonte do motivo da queda encontrada: `show onu state <frame>/<slot>/<pon> <onu>`; leitor e capturas reais de 2026-12-30 nos testes.
- [x] Confirmado na bancada com relógio acertado em 2026-12-30 (captura `2026-12-30e`): fibra desconectada = `Onu loss` (3/3) e fonte desligada = `Onu inactive` (2/2).
- [x] Abrir e normalizar o alarme da ONU a partir do motivo lido quando ela cai e volta, atrás da chave `CAP_ONU_EVENTS` no coletor.
- [x] Não gravar em `alarm_raw_events` as linhas `[M12]` de comandos da CLI que a OLT manda pelo syslog, e mascarar segredos nas demais.
- [x] Aplicado e validado na VM em 2026-12-30: `CAP_ONU_EVENTS=true` ativo; abertura e normalização de Perda de sinal (LOS) e ONU inativa confirmadas na bancada (`ITBSF1A6F900`, `1/1/1:2`).

## SNMP (uplinks e saúde) e NTP na OLT

- [x] SNMP validado na VM em 2026-12-30 (`SNMP_VERSION=2c`, `CAP_UPLINK=true`, `CAP_AGENT_UPTIME=true`, `CAP_CPU=true`): `Uplink 1` (`SFP+ 19/1`, 10 Gbps, `up`), tráfego 64 bits sem descontinuidades e saúde da OLT (`Controladora slot 9`, uptime) sem erros; único uplink em uso.
- [x] NTP configurado na OLT em 2026-12-30: fuso de Belém/PA (`GMT-3`, `time ntp hour GMT-3 min 0`) e servidor NTP.br (`ntp mode unicast peeraddr 200.160.7.186`), relógio em `2026-12-30 14:06:05`.
- [ ] Salvar a configuração na OLT (se ainda não salvou) e, como melhoria futura, separar a comunidade SNMP de leitura da de escrita ou migrar para SNMPv3 (`authPriv`).
