# Plataforma de Atendimento (SaaS multiempresa)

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
npm run create-platform-admin -w @plataforma/api -- admin@exemplo.com "Seu Nome" "SenhaForte123"
npm run dev:api                   # http://localhost:3200  (Swagger em /api/docs)
npm run dev:web                   # http://localhost:5190
npm run worker -w @plataforma/api # sessões de WhatsApp (processo separado)
```

`WA_DRIVER=simulator` no `.env` para desenvolver sem número real; `WA_DRIVER=baileys` para o WhatsApp de verdade.

IA: cada empresa cadastra o próprio provedor (Google Gemini, compatível com OpenAI como Groq/OpenRouter/Ollama, ou Anthropic Claude) em **Inteligência Artificial → Provedores**. Fora de produção existe o provedor "Teste" (respostas simuladas). Endereços de rede interna para provedores (ex.: Ollama no mesmo servidor) só em produção com `AI_ALLOW_PRIVATE_URLS=1`.

- Painel das empresas: `http://localhost:5190` (cadastro em `/cadastro`)
- Painel do SaaS: `http://localhost:5190/saas`

## Testes

```bash
npm test   # 105 testes de integração contra o banco plataforma_test (recriado a cada execução)
```

Cobrem: cadastro, login, bloqueio por tentativas, rotação e reuso de refresh token, CSRF,
troca de senha, pessoa em várias empresas, **isolamento entre empresas (API e RLS no banco)**,
permissões, limites de plano, suspensão, exclusão com retenção, cobrança automática.

## Decisões de arquitetura

Ver [docs/01-auditoria-e-plano.md](docs/01-auditoria-e-plano.md) e [docs/02-fase2.md](docs/02-fase2.md) , [docs/03-fase3.md](docs/03-fase3.md) , [docs/04-fase4.md](docs/04-fase4.md) , [docs/05-fase5.md](docs/05-fase5.md) e [docs/06-fase6.md](docs/06-fase6.md).
