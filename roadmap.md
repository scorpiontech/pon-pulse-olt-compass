# Leituras da OLT real (AN6001-G16, RP1300-IB)

- [x] Guardar as capturas reais de 2026-12-19 (versão, placas, whitelist vazia) como referência de teste.
- [x] Ajustar os interpretadores ao formato real, mantendo resposta incompleta como erro.
- [x] Validar 18 testes do painel, 93 da API/worker e 6 de requisitos; pacote gtech-olt-ubuntu22.04-20261219-191354.tar.gz gerado e conferido.

## Fora deste ambiente

- [ ] Atualizar a VM com o pacote novo, repetir o `probe` e só então ligar `CAP_INVENTORY`.
- [ ] Capturar a whitelist com ONU cadastrada e a leitura óptica quando houver a primeira ONU.
- [ ] Homologar SNMP (uplinks) e as escritas; escritas permanecem desligadas até lá.
