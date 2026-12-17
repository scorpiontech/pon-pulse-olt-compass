# Etapa 3 — fila e orquestração de escrita

- [ ] Contrato: verificações separadas (serviço, ativação óptica, PPPoE), registro de recuperação e VLAN na prévia.
- [ ] Migração 002: prévias, reserva de ONU-ID, vínculo da operação a usuário/alvo/perfil.
- [ ] API: prévia com validade, confirmação vinculada, idempotência, papéis e liberação por tipo de escrita.
- [ ] Worker: fila persistente de uma escrita por vez, releitura antes/depois, recuperação após queda ou reinício.
- [ ] Leitura de descobertas e do modo de autenticação (configuráveis, desligadas por padrão).
- [ ] Ferramenta de perfis (criar versão e registrar homologação).
- [ ] Telas: prévia, resultado com as três verificações, recuperação.
- [ ] Testes: duplicado, ONU-ID ocupado, alvo alterado, acesso negado, falha parcial, queda do Telnet, reinício do worker.
- [ ] Documentos: atualização da VM e roteiro de homologação com registro.
- [ ] Gerar e conferir o pacote atualizado.

## Fora deste ambiente

- [ ] Instalar/atualizar na VM e homologar leituras e escritas na OLT real (`docs/instalacao.md`, `docs/testes-vm.md`, `docs/homologacao-escrita.md`).
