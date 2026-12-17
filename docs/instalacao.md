# Instalação na VM (Ubuntu Server 22.04 LTS)

A instalação usa PostgreSQL e autenticação próprios; nada depende de serviços do Lovable.
Processos: Nginx (HTTPS, arquivos estáticos e proxy de `/api/`), API e worker (systemd) e
PostgreSQL local.

```text
navegador (rede administrativa/VPN)
   │ HTTPS 443
 Nginx ── /            → /opt/gtech-olt/web (build estático)
   └──── /api/         → 127.0.0.1:3001  API (gtech-olt-api)      ── PostgreSQL local
                                           worker (gtech-olt-worker) ─┘
                                              │ SNMPv3 161/udp, Telnet 23/tcp, syslog ← OLT (VLAN de gerência)
```

## 1. Rede e acesso (antes de instalar)

- Painel acessível só pela rede administrativa ou VPN (`allow`/`deny` no Nginx e firewall).
- Na OLT, restrinja o Telnet (23/tcp) ao IP da VM na VLAN de gerência: Telnet trafega
  usuário, senha e dados em claro. Faça o mesmo para SNMP (161/udp).
- Prefira SNMPv3 authPriv somente leitura. Crie na OLT um usuário SNMP só de leitura e uma
  conta Telnet dedicada ao painel.
- A VM precisa alcançar o IP de gerência da OLT; a OLT precisa alcançar a VM para syslog.

## 2. Pacotes e requisitos do Ubuntu 22.04

Alvo: Ubuntu Server **22.04 LTS (Jammy)**, Node.js **22**, PostgreSQL **14 ou superior**,
Nginx **1.18 ou superior** e systemd. Mantenha as atualizações de segurança instaladas.
O Node.js 12 do repositório padrão do Jammy **não serve** para esta aplicação.
O PostgreSQL 14 e o Nginx 1.18 do Ubuntu atendem aos requisitos; não é necessário
adicionar repositório externo de PostgreSQL ou trocar o Nginx.

Referências: [Node.js do Jammy](https://packages.ubuntu.com/jammy/nodejs),
[PostgreSQL](https://packages.ubuntu.com/postgresql) e
[Nginx do Jammy](https://packages.ubuntu.com/en/jammy/nginx).

O comando abaixo adiciona o repositório NodeSource para instalar o Node.js 22.
Baixe e revise o script antes de executá-lo com privilégios administrativos:

```bash
sudo apt update
sudo apt install -y nginx postgresql postgresql-client ca-certificates curl gnupg snmp ufw
curl -fsSL https://deb.nodesource.com/setup_22.x -o /tmp/nodesource-setup-22.sh
less /tmp/nodesource-setup-22.sh
sudo bash /tmp/nodesource-setup-22.sh
sudo apt install -y nodejs
/usr/bin/node --version             # v22.x
npm --version
sudo systemctl enable --now postgresql nginx
```

## 3. Obter o pacote e conferir os requisitos

Se recebeu o pacote pronto, **não precisa compilar na VM** nem instalar Bun ou TypeScript.
Copie o `.tar.gz` e o `.sha256` para a mesma pasta e confira antes de extrair:

```bash
sha256sum -c gtech-olt-ubuntu22.04-<data>.tar.gz.sha256
mkdir -p /tmp/gtech-olt-conferencia
tar -xzf gtech-olt-ubuntu22.04-<data>.tar.gz -C /tmp/gtech-olt-conferencia --no-same-owner
bash /tmp/gtech-olt-conferencia/gtech-olt/scripts/check-ubuntu22.sh
```

A conferência não instala nada, não lê segredos, não muda serviços e não toca na OLT.
Ela verifica o sistema e as ferramentas locais; **não comprova** conectividade com o banco,
certificado, firewall nem acesso à OLT. Confira também a versão do servidor PostgreSQL:

```bash
sudo -u postgres psql -Atc 'show server_version;'
```

`RELEASE.txt` dentro do pacote identifica o alvo e os requisitos.

### Gerar a partir do código (opcional)

Em uma máquina com acesso ao repositório (pode ser a própria VM; precisa de Node.js e internet
para baixar dependências):

```bash
git clone <repositório exportado do Lovable para o GitHub> gtech-olt && cd gtech-olt
scripts/package-release.sh           # testes e pacote dist/release/gtech-olt-ubuntu22.04-<data>.tar.gz
```

`package-release.sh` falha se os testes falharem ou se o painel sair em modo demonstração.
Para incluir os testes de banco, defina `TEST_DATABASE_URL` apontando para um banco
**descartável**, nunca para o banco de produção (ver `docs/testes-vm.md`).

## 4. Usuários, pastas e arquivos

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin gtech-olt-api
sudo useradd --system --no-create-home --shell /usr/sbin/nologin gtech-olt-worker
sudo mkdir -p /opt/gtech-olt /etc/gtech-olt
sudo tar -xzf gtech-olt-ubuntu22.04-<data>.tar.gz -C /opt --no-same-owner      # cria /opt/gtech-olt
cd /opt/gtech-olt/backend && sudo npm ci --omit=dev
sudo chown -R root:root /opt/gtech-olt && sudo chmod -R go-w /opt/gtech-olt
```

## 5. Banco de dados

```bash
sudo -u postgres createuser --pwprompt gtech_olt          # anote a senha
sudo -u postgres createdb --owner=gtech_olt gtech_olt
```

Mantenha o PostgreSQL acessível apenas em `localhost`. Confira `listen_addresses` e as
regras de `pg_hba.conf` em `/etc/postgresql/14/main/` (ajuste 14 se usar outra versão).
Não exponha a porta 5432 na rede.

## 6. Configuração (segredos ficam só aqui)

```bash
sudo install -m 0640 -o root -g gtech-olt-api    /opt/gtech-olt/deploy/env/api.env.example    /etc/gtech-olt/api.env
sudo install -m 0640 -o root -g gtech-olt-worker /opt/gtech-olt/deploy/env/worker.env.example /etc/gtech-olt/worker.env
sudoedit /etc/gtech-olt/api.env       # DATABASE_URL, PUBLIC_ORIGIN, limites ópticos
sudoedit /etc/gtech-olt/worker.env    # DATABASE_URL, OLT_HOST, SNMP, UPLINKS, Telnet
```

- `api.env` não tem credenciais da OLT; só o worker lê `worker.env`.
- `PUBLIC_ORIGIN` é o endereço exato digitado no navegador (ex.: `https://olt.gtech.lan`).
- IP e portas da OLT ficam fixos em `worker.env`; o painel não os altera.
- Os `.env` são lidos pelo systemd **e** pelos scripts Bash. Valores com espaços,
  `;`, `|`, `#` ou outros caracteres especiais devem ficar entre aspas simples.
  Na senha dentro de `DATABASE_URL`, use codificação URL para caracteres especiais.
- Comece com `CAP_INVENTORY`, `CAP_OPTICS`, `CAP_CPU` e `CAP_SYSLOG` em `false`
  (ver `docs/testes-vm.md`).

## 7. Migrações e primeiro administrador

```bash
sudo /opt/gtech-olt/scripts/migrate.sh
sudo bash -c 'set -a; . /etc/gtech-olt/api.env; set +a; cd /opt/gtech-olt/backend && node dist/tools/user.js create <usuario> admin'
```

A senha (12+ caracteres) é digitada no terminal e guardada só como hash Argon2id. Outros
comandos: `password`, `role`, `disable` (revoga as sessões), `enable`, `list`. Papéis:
`viewer` (visualizador), `operator` (operador) e `admin` (administrador).

## 8. Serviços

```bash
sudo cp /opt/gtech-olt/deploy/systemd/*.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gtech-olt-api gtech-olt-worker
```

## 9. Nginx e HTTPS

Use um certificado da CA interna (ou autoassinado, importado nas máquinas administrativas):

```bash
sudo sed -e 's|__SERVER_NAME__|olt.gtech.lan|g' -e 's|__ADMIN_CIDR__|10.0.10.0/24|' \
         -e 's|__CERT__|/etc/ssl/gtech-olt/fullchain.pem|' -e 's|__CERT_KEY__|/etc/ssl/gtech-olt/privkey.pem|' \
         /opt/gtech-olt/deploy/nginx/gtech-olt.conf.template | sudo tee /etc/nginx/sites-available/gtech-olt.conf >/dev/null
sudo ln -sf /etc/nginx/sites-available/gtech-olt.conf /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
sudo ufw allow from 10.0.10.0/24 to any port 443 proto tcp      # ajuste à rede administrativa
sudo ufw status verbose
```

Se habilitar o UFW, libere antes o SSH somente da rede administrativa e confirme que
sua sessão remota continuará acessível. Não abra 3001 (API), 5432 (banco) ou 23 para o público.
Os nomes, IPs e caminhos de certificado acima são **exemplos**: substitua pelos seus.

Para syslog da OLT, libere a porta do worker só para o IP da OLT:
`sudo ufw allow from <IP da OLT> to any port 5514 proto udp`.

## 10. Verificação

```bash
systemctl status gtech-olt-api gtech-olt-worker --no-pager
curl -sk https://olt.gtech.lan/api/v1/health            # {"status":"ok"}
curl -sk -o /dev/null -w '%{http_code}\n' https://olt.gtech.lan/api/v1/dashboard   # 401 sem sessão
journalctl -u gtech-olt-worker -n 50 --no-pager          # "worker iniciado ...; coletores ativos: ..."
```

No navegador: a tela de login aparece, **sem** a faixa "Modo demonstração". Depois do login,
Configuração mostra "Origem dos dados: API local", "Modo de escrita: Somente leitura" e a
saúde de cada coletor. Siga então `docs/testes-vm.md`.

## 11. Backup

```bash
sudo /opt/gtech-olt/scripts/backup.sh                    # /var/backups/gtech-olt/*.dump, mantém 14 dias
echo '15 2 * * * root /opt/gtech-olt/scripts/backup.sh' | sudo tee /etc/cron.d/gtech-olt-backup
```

Copie os `.dump` e os dois arquivos de `/etc/gtech-olt/` para fora da VM (os `.env` contêm
segredos: guarde-os cifrados). O snapshot do Proxmox complementa, mas não substitui o dump.

## 12. Recuperação

1. VM nova: repita as seções 2, 4, 5, 6 (restaure os `.env`), 8 e 9.
2. `sudo /opt/gtech-olt/scripts/restore.sh /caminho/gtech_olt-<data>.dump` — para os
   serviços, recria o banco, restaura, aplica migrações pendentes e sobe os serviços.
3. Refaça a verificação da seção 10 e confira no painel que a última coleta é recente.

Séries perdidas entre o backup e a falha não são recuperáveis; o inventário é reconstruído
na próxima coleta.

## 13. Atualização

```bash
sudo /opt/gtech-olt/scripts/backup.sh
# Confira o checksum e os requisitos da seção 3 antes de parar os serviços.
sudo systemctl stop gtech-olt-worker gtech-olt-api
sudo tar -xzf gtech-olt-ubuntu22.04-<nova data>.tar.gz -C /opt --no-same-owner
cd /opt/gtech-olt/backend && sudo npm ci --omit=dev
sudo /opt/gtech-olt/scripts/migrate.sh
sudo systemctl start gtech-olt-api gtech-olt-worker
```

Para a Etapa 3 (fila de operações), siga `docs/atualizacao-etapa3.md` e, antes de liberar
qualquer escrita, `docs/homologacao-escrita.md`.
