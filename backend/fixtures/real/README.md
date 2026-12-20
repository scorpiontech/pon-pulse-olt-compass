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
| `show-port-authentication-mode*.txt` | texto esperado de `OLT_READ_AUTH_MODE_EXPECT` em `deploy/env/worker.rp1300-ib.env.example`, PON a PON |

Para cada `nome.txt`, um `nome.expected.json` opcional traz o resultado esperado, conferido
à mão contra a saída. Sem ele, o teste só exige que a captura seja interpretada sem erro.
Um arquivo `nome.error.txt` (sem `.expected.json`) precisa ser rejeitado com erro de interpretação.

Não versione capturas com seriais, IPs ou nomes de clientes reais.
