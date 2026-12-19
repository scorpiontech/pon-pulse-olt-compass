# Leituras da OLT real (AN6001-G16, RP1300-IB)

- [x] Guardar as capturas reais de 2026-12-19 (versão, placas, whitelist vazia) como referência de teste.
- [x] Ajustar os interpretadores ao formato real, mantendo resposta incompleta como erro.
- [ ] Validar testes do painel e da API/worker e gerar o pacote atualizado para Ubuntu 22.04.

## Fora deste ambiente

- [ ] Atualizar a VM com o pacote novo, repetir o `probe` e só então ligar `CAP_INVENTORY`.
- [ ] Capturar a whitelist com ONU cadastrada e a leitura óptica quando houver a primeira ONU.
- [ ] Homologar SNMP (uplinks) e as escritas; escritas permanecem desligadas até lá.
