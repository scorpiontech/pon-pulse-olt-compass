# Leituras da OLT real (AN6001-G16, RP1300-IB)

- [x] Capturas reais de 2026-12-19 (versão, placas, whitelist vazia) interpretadas e guardadas como teste.
- [x] Whitelist com ONU cadastrada sem senha (`Phy-Pwd` em branco, captura de 2026-12-20) interpretada pela posição das colunas.
- [x] Erro de formato da whitelist não repete a linha (pode conter a senha da ONU).

## Fora deste ambiente

- [ ] Atualizar a VM com o pacote novo, repetir `probe.js 1` e só então ligar `CAP_INVENTORY`.
- [ ] Entender por que a OLT às vezes devolve só o título da whitelist (hoje tratado como resposta incompleta).
- [ ] Capturar `show onu optical-info` da ONU 1 (`probe.js 1 1`) e ajustar o interpretador; depende do comando que entra na PON.
- [ ] Capturar uma ONU cadastrada com senha (`Phy-Pwd` preenchida).
- [ ] Homologar SNMP (uplinks) e as escritas; escritas permanecem desligadas até lá.
