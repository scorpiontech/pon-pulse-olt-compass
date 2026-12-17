# Etapa 3 — fila e orquestração de escrita

- [x] Contrato: verificações separadas (serviço, ativação óptica, PPPoE), registro de recuperação e VLAN na prévia.
- [x] Migração 002: prévias, reserva de ONU-ID, vínculo da operação a usuário/alvo/perfil.
- [x] API: prévia com validade, confirmação vinculada, idempotência, papéis e liberação por tipo de escrita.
- [x] Worker: fila persistente de uma escrita por vez, releitura antes/depois, recuperação após queda ou reinício.
- [x] Leitura de descobertas e do modo de autenticação (configuráveis, desligadas por padrão).
- [x] Ferramenta de perfis (criar versão e registrar homologação).
- [x] Telas: prévia com VLAN, resultado com as três verificações, registro para recuperação.
- [x] Testes: 83 da API/worker (29 novos de operações) e 18 do painel aprovados.
- [x] Documentos: `docs/atualizacao-etapa3.md` e `docs/homologacao-escrita.md`.
- [x] Pacote `gtech-olt-20261217-1721.tar.gz` gerado, conferido com banco limpo e disponibilizado.

## Fora deste ambiente

- [ ] Atualizar a VM (`docs/atualizacao-etapa3.md`).
- [ ] Preencher as sequências de comando do firmware e homologar na OLT real (`docs/homologacao-escrita.md`); as escritas ficam desligadas até lá.
