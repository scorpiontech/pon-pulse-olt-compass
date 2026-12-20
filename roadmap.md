# Provisionamento e remoção pelo painel (AN6001-G16, RP1300-IB)

- [x] Três tipos de serviço por perfil: bridge, ONT de outro fabricante (VEIP) e ONT Fiberhome com PPPoE e Wi-Fi pela OLT.
- [x] Tela de provisionamento pede usuário/senha PPPoE e Wi-Fi no tipo roteador; senhas mascaradas nas etapas e apagadas ao fim.
- [x] Sequências do operador prontas em `deploy/env/worker.rp1300-ib.env.example` (escritas continuam desligadas).
- [x] Serial enviado como a OLT o exibe; `no whitelist phy-id` sem serial recusado; remoção de ONU sem perfil no painel.
- [x] `probe.js` captura as leituras que faltam (não autorizadas, discovery, authorization, running-config).

## Depende de capturas da OLT real

- [ ] Interpretar `show unauthorized-list` / `show discovery` (formato real desconhecido) para ligar `CAP_DISCOVERY`; hoje a leitura exige um comando por PON.
- [ ] Definir `OLT_READ_SERVICE*` e os `_EXPECT` a partir de `show onu running-config` real de cada tipo.
- [ ] Descobrir o comando que mostra o modo de autenticação da PON (`OLT_READ_AUTH_MODE`).
- [ ] Conferir se `save` pede confirmação e se comandos longos (PPPoE/Wi-Fi) voltam com eco quebrado.
- [ ] Sequência para ONT Wi-Fi 5 ou de banda única (hoje só o padrão Wi-Fi 6 de duas bandas).
- [ ] Entender por que a OLT às vezes devolve só o título da whitelist.
- [ ] Capturar `show onu optical-info` e uma ONU com `Phy-Pwd` preenchida.
- [ ] Homologar SNMP (uplinks) e, por fim, cada escrita conforme `docs/homologacao-escrita.md`.
