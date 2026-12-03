# Jarvis (SaaS multiempresa)

Plataforma de atendimento, CRM e automação via WhatsApp, multiempresa desde a fundação.
Produto independente: não compartilha servidor, banco nem login com nenhum outro sistema.

## Estrutura

```
apps/api         API (Node + TypeScript + Fastify), worker de WhatsApp (src/worker.ts), migrations SQL, testes
apps/web         Painel (React + TypeScript + Vite + Tailwind)
packages/shared  Permissões, limites de plano e validações usados pelos dois lados
infra/           docker-compose (Postgres 16 + pgvector, Redis 7)
docs/            Auditoria, plano e relatório de cada fase
```

## Rodar localmente

Pré-requisitos: Node 22+, Docker Desktop.

```bash
npm install
npm run infra:up                  # Postgres :5441 e Redis :6381
cp apps/api/.env.example apps/api/.env   # gere JWT_SECRET e ENCRYPTION_KEY (comandos no arquivo)
npm run build:shared
npm run seed                      # aplica migrations e cria os planos iniciais
npm run create-platform-admin -w @jarvis/api -- admin@exemplo.com "Seu Nome" "SenhaForte123"
npm run dev:api                   # http://localhost:3200  (documentação da API pública em /api/v1/docs)
npm run dev:web                   # http://localhost:5190
npm run worker -w @jarvis/api # sessões de WhatsApp (processo separado)
```

`WA_DRIVER=simulator` no `.env` para desenvolver sem número real; `WA_DRIVER=baileys` para o WhatsApp de verdade.

IA: cada empresa cadastra o próprio provedor (Google Gemini, compatível com OpenAI como Groq/OpenRouter/Ollama, ou Anthropic Claude) em **Inteligência Artificial → Provedores**. Fora de produção existe o provedor "Teste" (respostas simuladas). Endereços de rede interna para provedores (ex.: Ollama no mesmo servidor) só em produção com `AI_ALLOW_PRIVATE_URLS=1`.

- Painel das empresas: `http://localhost:5190` (cadastro em `/cadastro`)
- Painel do SaaS: `http://localhost:5190/saas`

## Testes

```bash
npm test   # 179 testes de integração contra o banco jarvis_test (recriado a cada execução)
```

Cobrem todos os módulos (contas e segurança, isolamento entre empresas no banco e na API, WhatsApp simulado de ponta a ponta,
atendimento, CRM, chatbots, IA, campanhas, agendadas, API pública, webhooks com servidor HTTP real, relatórios, manutenção),
uma verificação automática de RLS em todas as tabelas e um teste de desempenho com 30 mil mensagens.

### Testes de interface (Playwright)

Abrem um ambiente descartável (banco `jarvis_e2e`, WhatsApp simulado) e testam todas as telas em Chromium, Firefox, WebKit, iPhone e Android.
Precisam do Postgres e do Redis locais (`npm run infra:up`).

```bash
cd e2e && npm ci && npx playwright install   # só na primeira vez
npm run test:jarvis                          # tudo (cerca de 10 min)
npm run test:jarvis -- --project=fluxos      # só os fluxos principais
npx playwright show-report results/jarvis/html
```

## Produção, segurança e operação

- Instalação, backups, monitoramento e atualização: [docs/INSTALACAO.md](docs/INSTALACAO.md)
- Controles de segurança e riscos conhecidos: [docs/SEGURANCA.md](docs/SEGURANCA.md)

## Relatórios de cada fase

[01 auditoria e plano](docs/01-auditoria-e-plano.md) · [02 base multiempresa](docs/02-fase2.md) · [03 WhatsApp](docs/03-fase3.md) ·
[04 atendimento](docs/04-fase4.md) · [05 CRM](docs/05-fase5.md) · [06 chatbots](docs/06-fase6.md) · [07 IA](docs/07-fase7.md) ·
[08 campanhas e agendadas](docs/08-fase8.md) · [09 relatórios, API e webhooks](docs/09-fase9.md) · [10 segurança e produção](docs/10-fase10.md) · [11 pendências](docs/11-pendencias.md)
