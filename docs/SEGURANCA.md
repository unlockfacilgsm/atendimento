# Segurança — o que a plataforma faz e o que ainda depende da operação

Revisão feita na Fase 10 (26/11/2026). Os itens marcados com 🧪 têm teste automático (`npm test`).

## Isolamento entre empresas

- 🧪 Toda tabela com `tenant_id` tem **Row-Level Security ligado e forçado** com política de isolamento (o teste percorre o banco inteiro:
  qualquer tabela nova sem RLS quebra o teste).
- A empresa vem do token de login, nunca do que o navegador manda. As rotas de empresa usam o papel `plataforma_app`, que
  🧪 não ignora RLS e 🧪 não lê as sessões do WhatsApp (`wa_auth`).
- 🧪 Testes de isolamento em cada módulo (conversas, contatos, CRM, chatbots, IA, campanhas, API pública, webhooks).

## Contas e acesso

- Senhas com argon2id; bloqueio após 8 tentativas erradas (15 min); tempo de resposta igual para e-mail inexistente.
- Sessão: token de acesso de 15 min em memória + renovação em cookie httpOnly/SameSite=Strict/Secure, com rotação e detecção de reuso
  (reuso fora da janela de 20 s derruba a sessão). Cabeçalho anti-CSRF na renovação.
- Administradores do SaaS: 2FA (TOTP) **obrigatório em produção** (`PLATFORM_REQUIRE_TOTP=1` no compose de produção); só são criados
  pela linha de comando no servidor.
- 🧪 Permissões por papel conferidas no servidor (o painel só esconde botões).
- Log de auditoria das ações administrativas (por empresa e do SaaS).

## Dados sensíveis

- Cifrados com AES-256-GCM (chave `ENCRYPTION_KEY`, amarrados à empresa/registro): sessões do WhatsApp, chaves de provedores de IA,
  segredos de webhook, segredos de 2FA.
- 🧪 Tokens da API e de renovação: só o hash SHA-256 fica guardado; o token aparece uma vez.
- 🧪 Chaves de IA e segredos de webhook nunca voltam para o navegador.
- Arquivos: pasta por empresa, chaves validadas contra `..`; acesso por link assinado com validade.
- LGPD: exportação dos dados do contato, anonimização, descadastro (inclusive respondendo SAIR); 🧪 exclusão definitiva da empresa
  após 30 dias de retenção (banco, arquivos e usuários que só pertenciam a ela).

## Entrada e saída

- 🧪 Cabeçalhos de segurança (Helmet na API; no Caddy: HSTS, CSP restritiva, `X-Frame-Options: DENY`, `nosniff`, sem `Server`).
- 🧪 Erros nunca mostram detalhes internos (JSON malformado agora devolve 400, antes devolvia 500 — corrigido nesta revisão).
- Limite de corpo 256 KB (uploads com limite próprio: 16 MB mídia, 10 MB base de conhecimento); limite de requisições por IP e por empresa;
  API pública 600/min por empresa.
- 🧪 Proteção contra SSRF (endereços internos, metadados de nuvem, credenciais na URL, redirecionamentos) em: importar página para a IA,
  endereço de provedor de IA e destino de webhook.
- CSV exportado com proteção contra injeção de fórmula.
- Webhooks assinados (HMAC-SHA256 com carimbo de tempo).

## Infraestrutura (produção)

- Só o Caddy fica exposto (80/443, HTTPS automático). Banco, Redis, API e worker na rede interna do Docker.
- A API confia no `X-Forwarded-For` (`trustProxy`) porque só o Caddy fala com ela; **não publique a porta 3200**.
- Contêineres da API/worker rodam com usuário sem privilégios.
- `.env.prod` fora do git (🧪 `.gitignore` cobre `.env.*`), permissão 600.

## Dependências (npm audit, 26/11/2026)

- Corrigido: `@fastify/swagger-ui` atualizado para 6.1.5 (a versão anterior trazia `@fastify/static` com falhas de caminho; importante
  porque a documentação da API é pública).
- **Pendente: `zod` 3.x** (aviso GHSA-mrhx-c7xc-m3w5, consumo de memória ao validar coleções muito grandes). A correção só existe no zod 4,
  que muda a validação do sistema todo. Mitigação atual: corpo limitado a 256 KB e todas as listas com `.max()`. Recomendação: migrar para
  zod 4 numa tarefa própria.

## Riscos conhecidos / depende da operação

- **DNS rebinding** na busca de páginas para a base de conhecimento: o nome é conferido e resolvido de novo na conexão. Mitigação recomendada
  em produção: firewall de saída do contêiner bloqueando faixas privadas (ex.: `iptables -I DOCKER-USER -s <rede-docker> -d 10.0.0.0/8 -j DROP`, idem 172.16/12, 192.168/16, 169.254/16).
- **WhatsApp não oficial (Baileys)**: risco de bloqueio do número pelo WhatsApp em uso abusivo. Campanhas têm fila com intervalo, limite
  diário e pausa automática, mas a responsabilidade pelo conteúdo e pelo consentimento é da empresa cliente.
- Backups fora do servidor e guarda da `ENCRYPTION_KEY` são responsabilidade de quem opera (ver INSTALACAO.md).
- Pagamentos: hoje lançados à mão no painel do SaaS; integração com gateway não foi feita.
