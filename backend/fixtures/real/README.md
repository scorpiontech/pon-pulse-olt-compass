# Capturas reais da OLT

Coloque aqui as respostas reais (anonimizadas) da AN6001-G16 com firmware RP1300-IB.
`npm run probe` grava os arquivos já anonimizados nesta pasta.

Convenção, lida automaticamente por `test/parsers.test.ts`:

| Arquivo | Interpretado por |
|---|---|
| `show-version*.txt` | `parseVersion` |
| `show-card-info*.txt` | `parseCardInfo` |
| `show-whitelist-phy-id.<slot>-<pon>*.txt` | `parseWhitelist` |
| `show-discovery.<slot>*.txt` | `parseDiscovery` (PON 1) |
| `show-onu-optical-info*.txt` | `parseOpticalInfo` |
| `show-onu-state.<slot>-<pon>-<onu>*.txt` | `parseOnuState` |
| `show-onu-running-config*.txt` | texto esperado de `OLT_READ_SERVICE_EXPECT` (Bridge): `true` só na ONU bridge |
| `show-onu-wan-service.<slot>-<pon>-<onu>*.txt` | texto esperado de `OLT_READ_SERVICE_ROUTER_EXPECT`, junto com a `show-onu-running-config` da mesma ONU e data |
| `show-port-authentication-mode*.txt` | texto esperado de `OLT_READ_AUTH_MODE_EXPECT` em `deploy/env/worker.rp1300-ib.env.example`, PON a PON |

Para cada `nome.txt`, um `nome.expected.json` opcional traz o resultado esperado, conferido
à mão contra a saída. Sem ele, o teste só exige que a captura seja interpretada sem erro.
Um arquivo `nome.error.txt` (sem `.expected.json`) precisa ser rejeitado com erro de interpretação.

A `show-onu-running-config.1-1-4.2026-12-28` (TP-Link XC220-G3, tipo `HG260`, modo VEIP) foi
transcrita do print do operador, com o serial trocado. Tem duas VEIP: a `onuveip 1`, feita no
primeiro teste (VLAN 3001 direta, sem troca), que o texto esperado de
`OLT_READ_SERVICE_VEIP_EXPECT` aprova, e a `onuveip 2`, com a troca 1001 -> 3001. A OLT guardou
a troca mas não a executou (testes de 2026-12-29); o texto esperado recusa essa linha.

Não versione capturas com seriais, IPs ou nomes de clientes reais.

As duas capturas de 2026-12-22 (ONT HG6145D, ONU 3) foram transcritas dos prints do operador,
não gravadas pelo `probe`: o usuário PPPoE foi trocado por `teste@bancada` e as senhas por `***`.
Substitua pelas do `probe` quando houver; ele mascara o usuário PPPoE, que o teste precisa
ler, então recoloque um usuário de teste na linha `wan pppoe user`.

A `show-onu-running-config.1-1-3.2026-12-23` foi copiada do terminal do operador (mesma HG6145D,
autorizada como `HG6145E`, com IPv4 e IPv6 na WAN e os dois rádios ligados), com a mesma troca de
usuário e senhas. O operador usou um nome de rede em cada banda; o painel envia um só. A captura
de 2026-12-22 (IPv6 desligado, 5 GHz recusado) deixou de ser aprovada pelo texto esperado, que
agora exige o IPv6 ligado.

As cinco `show-onu-state.1-1-2.2026-12-30` (a–e) foram transcritas do terminal do operador, na
bancada com a 5506-01-A1: (a) depois da primeira retirada da fibra, (b) com a fibra fora de novo,
(c) fora depois do teste da fonte, (d) de volta online e (e) já com o relógio da OLT acertado em
2026-12-30, repetindo desligamento da fonte (`Onu inactive`) e retirada da fibra (`Onu loss`).
O padrão se manteve nas cinco capturas: fibra retirada = `Onu loss` (3/3) e fonte desligada =
`Onu inactive` (2/2; o painel exibe como "ONU inativa (possível queda de energia)" junto com o
texto original da OLT).
