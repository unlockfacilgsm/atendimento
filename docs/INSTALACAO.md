# Instalação em produção

Guia para colocar a plataforma num servidor próprio, separado de qualquer outro sistema.
Tudo roda em Docker: Postgres, Redis, API, worker e Caddy (painel + HTTPS automático).

## 1. Servidor

- Linux (Ubuntu 24.04 ou Debian 12), **mínimo 2 vCPU e 4 GB de RAM** (até ~20 empresas / 50 números de WhatsApp);
  4 vCPU / 8 GB para crescer. 40 GB de disco (mídias ocupam a maior parte).
- Portas 80 e 443 abertas; o resto fechado (firewall: `ufw allow 22,80,443/tcp && ufw enable`).
- Docker e Docker Compose: `curl -fsSL https://get.docker.com | sh`.
- Um domínio (ex.: `app.suaempresa.com.br`) com registro **A** apontando para o IP do servidor.

## 2. Código e configuração

```bash
sudo mkdir -p /opt/plataforma && sudo chown $USER /opt/plataforma
git clone <repositório> /opt/plataforma && cd /opt/plataforma
cp infra/.env.prod.example infra/.env.prod
nano infra/.env.prod          # preencher domínio, e-mail, senhas e chaves (os comandos para gerar estão no arquivo)
chmod 600 infra/.env.prod
```

> **ENCRYPTION_KEY**: guarde uma cópia num cofre de senhas, **separada** dos backups. Sem ela não é possível ler as sessões de
> WhatsApp, as chaves de IA e os segredos de webhook. Trocar depois exige reconectar os números e recadastrar as chaves.

> **E-mail (obrigatório)**: códigos de cadastro, de entrada, recuperação de senha e convites saem pelo Resend.
> Preencha `RESEND_API_KEY`, `RESEND_FROM_EMAIL` (de um domínio **verificado** no Resend) e `REDIS_PASSWORD`.
> Sem eles a API não sobe em produção. Passo a passo em `docs/12-correcoes-auditoria.md`.

## 3. Subir

```bash
docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod up -d --build
docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod ps      # tudo "healthy"/"running"
curl https://app.suaempresa.com.br/api/health                                     # {"status":"ok","db":"ok","redis":"ok"}
```

As migrations do banco rodam sozinhas quando a API e o worker sobem.

## 4. Primeiro acesso

1. Criar o administrador do SaaS (painel `/saas`):
   ```bash
    docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod exec api node dist/scripts/create-platform-admin.js voce@suaempresa.com.br "Seu Nome" 'SenhaLongaEForte'
   ```
   O comando começa com um **espaço** para não ficar no histórico do terminal (bash com `HISTCONTROL=ignorespace`, padrão no Ubuntu).
   Não existe rota na internet que crie administrador do SaaS: só este comando, no servidor.
2. Entrar em `https://<domínio>/saas`, **ativar a verificação em duas etapas** (obrigatória em produção), revisar os **preços dos planos**.
3. Criar a primeira empresa pelo cadastro (`/cadastro`) ou pelo painel do SaaS.
4. Na empresa: Configurações → WhatsApp → conectar o número lendo o QR Code com o celular.

## 5. Backups

```bash
chmod +x infra/backup/*.sh
infra/backup/backup.sh                       # teste manual
crontab -e                                   # diário às 3h30:
30 3 * * * cd /opt/plataforma && infra/backup/backup.sh >> /var/log/plataforma-backup.log 2>&1
```

- Gera `db-*.dump` (banco) e `arquivos-*.tgz` (mídias) em `BACKUP_DIR`, mantém `BACKUP_KEEP_DAYS` dias e confere se o dump abre.
- **Copie os backups para fora do servidor** (outro provedor), por exemplo com `rclone sync /var/backups/plataforma remoto:plataforma`.
- Restaurar: `infra/backup/restore.sh <db-....dump> <arquivos-....tgz>` (pede confirmação, para os serviços, restaura e sobe de novo).
  O caminho dump → restauração foi testado (tabelas, Row-Level Security e permissões voltam iguais).
- Faça um teste de restauração por mês num servidor de teste.

## 6. Monitoramento

- **Painel do SaaS → Sistema**: workers vivos, banco, Redis, filas (envio do WhatsApp, webhooks, IA, agendadas, campanhas), números por situação,
  última manutenção e **alertas** (sem worker, filas atrasadas, mensagens presas). Atualiza a cada 15 s.
- **Saúde para monitor externo**: `GET https://<domínio>/api/health` (200 = API, banco e Redis ok). Cadastre num serviço gratuito de
  monitoramento (UptimeRobot, Better Stack…) com alerta por e-mail/WhatsApp.
- **Logs**: `docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod logs -f api worker` (JSON estruturado na API).
- Docker reinicia sozinho qualquer serviço que cair (`restart: unless-stopped`).

## 7. Atualizar a versão

```bash
cd /opt/plataforma && infra/backup/backup.sh && git pull
docker compose -f infra/docker-compose.prod.yml --env-file infra/.env.prod up -d --build
```

O worker encerra as sessões de WhatsApp com calma (até 30 s) e o novo worker reassume os números sozinho (sem ler QR de novo).

## 8. Escalar

- Mais números de WhatsApp: aumentar `WA_WORKER_CAPACITY` ou rodar mais workers
  (`docker compose ... up -d --scale worker=2`) — cada número fica com um worker só (sistema de aluguel no banco).
- Arquivos: a interface de armazenamento já aceita trocar o disco por um serviço S3 (não implementado).

## Manutenção automática

De hora em hora o worker:
- apaga **definitivamente** as empresas excluídas cujo prazo de retenção (30 dias) acabou — banco, arquivos e usuários que só pertenciam a ela —
  deixando um registro de auditoria sem dados pessoais;
- apaga registros técnicos antigos: entregas de webhook (30 dias as entregues, 90 as que falharam), passos de robô e eventos de conexão (90 dias),
  sessões de login encerradas (30 dias), registro de acompanhamento (180 dias).
