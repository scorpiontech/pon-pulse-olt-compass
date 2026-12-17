# Pacote para Ubuntu Server 22.04 LTS

- [x] Atualizar requisitos, instruções de instalação e atualização sem alterar coleta ou permissões.
- [x] Incluir conferência prévia, identificação do alvo e checksum no pacote.
- [x] Validar 6 testes de requisitos, 18 do painel e 83 da API/worker com Node.js 22.16 e PostgreSQL 14.18.
- [x] Gerar e conferir gtech-olt-ubuntu22.04-20261217-184952.tar.gz e checksum; pacote extraído com dependências de produção, migrações repetíveis, login e leituras HTTP em modo real somente leitura.

## Fora deste ambiente

- [ ] Instalar e conferir serviços na VM Ubuntu 22.04 do usuário.
- [ ] Homologar leituras e escritas na OLT real; escritas permanecem desligadas até lá.
