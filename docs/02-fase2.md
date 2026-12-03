# Fase 2 — Estrutura principal (concluída em 26/11/2026)

## O que funciona

**Empresas e contas**
- Cadastro público: empresa + administrador + escolha de plano (teste grátis automático quando o plano tem).
- Login com escolha de empresa (uma pessoa pode trabalhar em várias), troca de empresa sem sair.
- Bloqueio após 8 senhas erradas (15 min); e-mail inexistente responde igual a senha errada.
- Sessão: access token de 15 min só na memória + refresh token rotativo em cookie httpOnly/SameSite=Strict.
  Reuso de token antigo derruba a sessão (proteção contra roubo). Duas abas renovando juntas não deslogam.
- Troca de senha encerra as outras sessões. Senha temporária obriga troca no 1º acesso.

**Equipe e permissões** (`/equipe`)
- 6 papéis padrão por empresa (Administrador, Gestor, Supervisor, Atendente, Vendedor, Operador de campanhas)
  + papéis personalizados; 20 permissões do catálogo da spec.
- Ajuste individual: conceder ou retirar permissões de uma pessoa específica.
- Adicionar funcionário (senha temporária mostrada uma vez), desativar (derruba o acesso na hora),
  redefinir senha, desconexão administrativa, sessões por pessoa.
- Proteções: a empresa nunca fica sem Administrador; o proprietário continua Administrador;
  admin de empresa **não** redefine senha de quem também acessa outra empresa.

**Configurações** (`/configuracoes`): nome, nome exibido, logotipo (PNG/JPG/WEBP conferido pelos bytes), cor principal,
tema padrão, fuso horário, formato de data e hora (aplicados em todas as datas do painel), minha conta,
assinatura (plano, limites com uso, pagamentos) e auditoria.

**Painel do SaaS** (`/saas`): métricas (empresas, online, MRR, recebido em 30 dias), empresas (criar, buscar,
suspender, reativar, excluir com retenção de 30 dias, desconectar todos), assinatura por empresa (plano,
situação, vencimento, limites personalizados), registro de pagamentos com renovação, planos (criar/editar),
auditoria global, 2FA (TOTP) para os administradores do SaaS.

**Cobrança automática** (a cada 10 min): fim do teste → em atraso; vencida há 3 dias → em atraso;
há 15 dias → suspensa (bloqueia o acesso); cancelamento agendado → cancelada.

## Isolamento entre empresas (3 camadas)

1. Toda tabela de empresa tem `tenant_id`; a empresa vem do token, nunca do navegador.
2. As rotas de empresa usam o papel de banco `jarvis_app`, **sem BYPASSRLS**, dentro de `withTenant()`.
   O Row-Level Security do Postgres só mostra linhas da empresa da transação. Testado: consulta sem
   filtro vê só a própria empresa; sem empresa definida vê zero linhas; inserir com tenant_id alheio falha.
3. O papel da aplicação não lê hash de senha, não altera e-mails e não vê administradores do SaaS.
   Operações de identidade passam por funções controladas no banco (`find_or_create_user`, `admin_reset_password`).

Limite por empresa: 3.000 requisições/min (Redis), além do limite por IP.

## O que ainda NÃO existe (e não finge existir)

- Os módulos Atendimento, Contatos, CRM, Chatbots, IA, Campanhas, Agendamentos, Respostas rápidas,
  Relatórios e Integrações aparecem no menu com "Fase N" e uma tela que diz que ainda não estão prontos.
- Cobrança online: pagamentos são lançados à mão no painel do SaaS. A tabela já aceita gateway (Asaas etc.).
- Recuperação de senha por e-mail: não há provedor de e-mail ainda; o administrador da empresa redefine.
- Idiomas: só português (inglês/espanhol aparecem como "em breve").
- Expurgo definitivo de empresa excluída após a retenção: job da Fase 10.
- Departamentos: Fase 4 (junto com o Atendimento).

## Pendências que dependem de você

- **Preços dos planos são provisórios** (Básico R$ 97, Profissional R$ 197, Empresarial R$ 397). Ajuste em `/saas/planos`.
- Nome do produto (definido em 03/12/2026: Jarvis).

## Decisões técnicas

- MinIO saiu do docker-compose: deixou de publicar imagens gratuitas. Arquivos usam um driver de disco com
  prefixo obrigatório por empresa (`tenants/<id>/…`); a mesma interface recebe S3 depois.
- Migrations em SQL puro (`apps/api/migrations`), aplicadas na inicialização com trava (advisory lock).
- React Router 7 e TypeScript 5.9 (versões estáveis).
