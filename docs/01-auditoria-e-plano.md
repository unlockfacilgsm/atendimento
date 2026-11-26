# Plataforma de Atendimento SaaS — Fase 1: Auditoria e Plano Técnico

Data: 26/11/2026 · Status: **aprovado** em 26/11/2026. Fase 2 concluída (ver [02-fase2.md](02-fase2.md)).

> Regra definida na aprovação: o produto é **independente**. Ele não tem relação com nenhum sistema
> existente (servidor, banco, login ou marca). Só reaproveita a mesma tecnologia de conexão (Baileys).
> A auditoria abaixo serviu apenas para conhecer essa tecnologia.

Nome provisório do produto: **"Plataforma"** (trocar quando o nome comercial for definido; nada no código depende dele).

---

## 1. O que foi auditado

| Fonte | O que é | Como foi lido |
|---|---|---|
| `Documentos/smart-sales` | Robô de WhatsApp da Unlock Fácil (produção em `/opt/smart-sales`, systemd `smart-sales`, porta 3002, nginx `/smart/*`) | Código-fonte local (7.300 linhas em `src/`) |
| `Documentos/atendimento-react` | Versão React genérica da Central (24/11), com backend próprio | Código + `CONTEXTO_E_PLANO.md` |
| `uf_frontend` (Central vanilla `admin-atendimento.js`) | Painel atual da equipe | Pelas notas de deploy |
| VPS `200.141.27.15` | Produção da Unlock Fácil | **Ainda não auditada ao vivo** (precisa da senha; só leitura). Usei as notas de deploy |

## 2. Como o WhatsApp está conectado hoje

| Item | Situação atual |
|---|---|
| **Biblioteca** | `@whiskeysockets/baileys` **7.0.0-rc14** (versão fixada, é *release candidate*) — conexão não oficial, sem Meta |
| **Conexão** | QR Code → o sistema vira um "aparelho vinculado" (multi-device). `fetchLatestBaileysVersion()` a cada conexão |
| **Sessão** | `useMultiFileAuthState` → pasta `auth_info/` em disco. **Uma sessão por processo** (variável global `sock`) |
| **Reconexão** | Queda normal (código 428, 2–6×/dia) → reconecta em 1,5 s; keepAlive 20 s; logout no celular → apaga a sessão e gera QR novo |
| **Recebimento** | Evento `messages.upsert`: `notify` sempre; `append` (chegou durante a queda) só se ≤ 30 min. Ignora grupos, status e canais. Converte LID → telefone por `remoteJidAlt`/`senderPn` |
| **Duplicidade** | 3 camadas: memória (`seenIncoming`), `messages.whatsapp_msg_id`, tabela `processed_webhooks`. Fila por telefone (`serializeByPhone`) |
| **Mensagem do celular** | `fromMe` digitada no aparelho → pausa o robô. Mensagens da IA do WhatsApp Business (id `CE…`, 20 hex) não pausam |
| **Envio** | `sock.sendMessage` com id gerado por nós (`ownIds`, para não gravar o eco). Espera até 30 s a reconexão. Suporta resposta citada |
| **Status** | `messages.update` → falhou / pendente / enviada / entregue / lida |
| **Mídia** | Baixa na hora (`downloadMediaMessage`), limite 16 MB, grava em `media/AAAA-MM/uuid.ext`. Envia imagem, vídeo, áudio (como arquivo, não como nota de voz), documento. Figurinha: só recebe |
| **Extras** | Lê as respostas rápidas do WhatsApp Business pela sincronização do app; "digitando…"; marcar como lida; foto de perfil |
| **Tempo real no painel** | SSE (`/smart/admin/stream`), barramento em memória |
| **IA** | Gemini (`@google/genai`) + provedor compatível com OpenAI (Groq) como reserva. **Hoje desligada** (a chave Gemini dá 403). O que responde de verdade é: regras + NLP.js + modelo local `multilingual-e5-small` (grátis, ~10 ms) + corretor ortográfico |
| **Banco** | PostgreSQL do site, schema `smart_sales`, ~20 tabelas, **sem nenhum identificador de empresa** |
| **Login** | Delegado ao site da Unlock Fácil (token de equipe validado no uf_backend) |

## 3. O que dá para reaproveitar

**Reaproveitar quase inteiro (adaptando para várias sessões e várias empresas):**
- `whatsapp.ts`: leitura das mensagens, LID → telefone, dedupe, reconexão, status, mídia, respostas rápidas. É o trecho mais valioso: já foi corrigido com problemas reais de produção.
- Controle robô × humano: pausa quando um humano responde, retomada após inatividade, não pausar com automação do próprio aparelho.
- Motor de fluxo (`botflow.ts`) e o editor visual da versão React: base do novo construtor.
- Regras de segurança das campanhas (1 por vez, intervalo aleatório, pausa após 5 falhas, sem reenvio após reinício).
- Variáveis das respostas rápidas (`{nome}`, `{saudacao}`, `{data}`…).
- Busca por significado com o modelo local e5-small (grátis): vira o motor de busca da base de conhecimento.
- Telas da versão React (`atendimento-react`): servem de referência de layout e comportamento.

**Fica só na Unlock Fácil (não entra no produto):** venda de planos, InfinitePay, PIX e comprovante, entrega e troca de contas, compatibilidade de aparelhos, `dialog.ts` (1.369 linhas de regras do negócio UF).

**Por que não continuar a partir do `atendimento-react`:** ele atende **uma empresa só** (tabelas sem `tenant_id`, um WhatsApp por servidor), é JavaScript sem tipos e usa CSS Modules. A sua regra é multiempresa desde o início, então o banco, a API, o tempo real e o worker de WhatsApp precisam nascer diferentes. As telas e a lógica são portadas, a fundação não.

## 4. Limitações da integração atual (e o que proponho)

| # | Limitação | Proposta |
|---|---|---|
| 1 | Conexão não oficial: risco de banimento, maior em **disparo em massa** para quem nunca falou com o número | Limites por número, intervalos aleatórios, aquecimento de número novo, opt-out obrigatório, padrão = só contatos que já conversaram |
| 2 | **Botões e listas interativas** não funcionam de forma confiável fora da API oficial | Menus em texto numerado ("1, 2, 3"). A interface marca "não suportado nesta conexão" em vez de fingir |
| 3 | Sessão em **arquivos no disco**, uma por processo | Mesma biblioteca, mesma versão; só muda **onde a sessão é guardada**: no PostgreSQL, cifrada, uma por número. O Baileys aceita armazenamento próprio (a própria documentação diz que o de arquivos não é para produção) |
| 4 | Versão RC (7.0.0-rc14) | Manter fixada. Atualizar só depois de testar |
| 5 | Cada sessão usa ~50–150 MB de RAM | Worker de WhatsApp separado da API, com várias sessões por processo e divisão entre vários workers quando crescer |
| 6 | "Lida" depende da configuração do cliente; histórico antigo não vem | Mostrar "lida" só quando chegar; importar o histórico da UF por script, se você quiser |
| 7 | **Um número não pode responder pelas duas plataformas ao mesmo tempo** | O número da UF continua no smart-sales até você decidir migrar. Para testes uso o simulador e um número de teste |

## 5. Arquitetura proposta

```
apps/web         React + TypeScript + Vite + Tailwind (painel da empresa + painel do SaaS)
apps/api         Node + TypeScript (Fastify): API REST + Swagger + Socket.IO
apps/wa-worker   Sessões Baileys (uma por número), separado da API: reiniciar a API não derruba o WhatsApp
apps/jobs        Filas: campanhas, agendamentos, automações, webhooks, IA, temporizadores de fluxo
packages/shared  Tipos, validações (Zod), permissões, contratos de eventos
infra/           docker-compose (Postgres 16 + pgvector, Redis 7, MinIO), nginx, scripts de backup
```

- **Isolamento das empresas** em 3 camadas: (1) toda tabela tem `tenant_id`; (2) a API resolve a empresa pelo login, nunca pelo que o navegador manda; (3) **Row-Level Security** no Postgres: a aplicação conecta com um usuário sem privilégio e cada requisição roda com `app.tenant_id` definido, então uma consulta esquecida sem filtro devolve vazio em vez de dados de outra empresa. Testes automáticos de acesso cruzado em toda rota.
- **Tempo real:** Socket.IO com salas por empresa e por usuário, login validado na conexão. Redis distribui os eventos entre processos.
- **Filas:** BullMQ (Redis), com a empresa em cada tarefa e limite de concorrência por empresa, para uma empresa não travar as outras.
- **Arquivos:** armazenamento compatível com S3 (MinIO local), caminho `tenant/<id>/…`, download só por link temporário depois de checar a permissão.
- **IA:** interface única de provedor (Gemini, qualquer API compatível com OpenAI, como Groq, OpenRouter e Ollama, e Anthropic). A chave de cada empresa fica cifrada. Base de conhecimento com `pgvector` + embeddings locais grátis (o mesmo e5-small) ou do provedor.
- **Segurança:** senhas em argon2id, sessão curta + renovação em cookie httpOnly, proteção CSRF, limites por IP e por empresa, credenciais cifradas (AES-256-GCM), log de auditoria, 2FA no painel do SaaS.
- **Planos:** limites verificados no backend (funcionários, números, mensagens, IA, armazenamento…). Cobrança: estrutura pronta e pagamentos lançados à mão; gateway (Asaas etc.) só quando houver credencial. Nada simulado.
- **LGPD:** exportar e excluir os dados de um contato, retenção configurável por empresa.

**Portas locais (sem conflito com os outros projetos):** Postgres 5441, Redis 6381, MinIO 9010, API 3200, web 5190.
(Já usadas: 5433 UF, 5434 atendimento-react, 5440 leilão, 3001/3002/8080.)

## 6. Onde vai rodar em produção

**Não cabe na VPS da Unlock Fácil.** Ela tem 3,9 GB de RAM e já usa até ~2,7 GB com o checador (Camoufox) + ~600 MB com o robô. Um SaaS com vários números ali derrubaria o site e o robô da UF.
Proposta: **desenvolver tudo localmente agora** (Docker) e, antes da Fase 10, decidir um servidor próprio para a plataforma (a partir de 4–8 GB). Até lá nenhum serviço da UF é tocado.

## 7. Ordem de desenvolvimento

Sigo as suas 10 fases. Cada fase termina com testes automáticos (inclusive de isolamento entre empresas) e um resumo do que funciona e do que depende de algo externo.

| Fase | Entrega | Depende de você? |
|---|---|---|
| 2 | Monorepo, Docker, banco + RLS, cadastro de empresa, login, usuários, papéis, painel do SaaS, planos (estrutura) | Não |
| 3 | Worker de WhatsApp multi-número (Baileys 7.0.0-rc14), QR por empresa, mídia, histórico, tempo real | Número de **teste** para validar de verdade |
| 4 | Caixa de entrada 3 colunas, transferências, departamentos, distribuição, notas, respostas rápidas | Não |
| 5 | Contatos, etiquetas, campos personalizados, CSV, pipelines Kanban | Não |
| 6 | Construtor visual (25 blocos), motor de execução, versões, simulador | Não |
| 7 | Agentes de IA, base de conhecimento (PDF, site, Q&A), transferência para humano | Chave de algum provedor (ou só o modelo local grátis) |
| 8 | Campanhas com fila segura, opt-out, agendamentos, calendário, automações de acompanhamento | Não |
| 9 | Dashboard, relatórios, API pública + Swagger, webhooks assinados | Não |
| 10 | Testes completos, segurança, backups, monitoramento, instalação | Servidor de produção |

É um projeto de várias semanas de trabalho, feito em várias sessões. Cada fase fica utilizável e documentada nesta pasta (`docs/`).
