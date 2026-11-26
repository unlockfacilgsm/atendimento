# Fase 5 — CRM (concluída em 26/11/2026)

## Contatos (menu Contatos)

- **Ficha completa**: nome, sobrenome, telefone, e-mail, empresa, cidade, estado, origem, responsável (vendedor), observações,
  etiquetas, campos personalizados, "não quer receber campanhas" (descadastro). Histórico: conversas, oportunidades,
  **compras** (oportunidades ganhas), alterações (quem mudou o quê, etiquetas, mesclagem, importação).
- **Lista** com busca (nome, telefone, e-mail, empresa), filtros (etiqueta, responsável, sem conversar há 7/30/90 dias,
  com/sem oportunidade aberta), paginação, seleção em massa: adicionar/remover etiqueta, definir responsável, excluir.
- **Transferir carteira**: todos os contatos (e oportunidades abertas) de um vendedor para outro.
- **Importar CSV** (vírgula ou ponto e vírgula, aspas, planilhas antigas do Excel): reconhece as colunas pelo nome,
  telefone já existente atualiza em vez de duplicar (com opção de sobrescrever), etiquetas por nome, campos personalizados
  pelo identificador, relatório com as linhas que deram erro. Até 20 mil linhas por vez.
- **Exportar CSV** com os filtros atuais, no formato que o Excel brasileiro abre direto. Células que começam com `= + - @`
  são neutralizadas (proteção contra fórmulas maliciosas).
- **Duplicados**: mesmo e-mail ou mesmo nome sem telefones diferentes; **mesclar** junta conversas, notas, oportunidades
  e etiquetas e completa os campos vazios. Contatos com telefones diferentes não são mesclados (seriam pessoas diferentes).
- **LGPD**: exportar todos os dados de um contato (JSON) e excluir definitivamente (conversas, mensagens, arquivos, notas,
  oportunidades). A auditoria registra quem excluiu/exportou, sem guardar os dados apagados.
- O telefone de quem já conversou pelo WhatsApp não pode ser trocado (é a identidade da conversa).

## Etiquetas e campos personalizados

- Etiquetas com nome, cor e descrição; botão para criar as sugeridas (VIP, Interessado, Aguardando pagamento…).
  Quem atende pode etiquetar direto do painel da conversa.
- Campos personalizados para contato e oportunidade: texto, número, valor (R$), data, lista de opções, sim/não.
  Validados no servidor (opção inválida, data errada → recusa). Excluir o campo apaga os valores.

## Pipelines (menu CRM)

- Pipeline de vendas padrão criado automaticamente: Novo lead → Primeiro contato → Interessado → Negociação →
  Aguardando pagamento → Venda realizada → Pós-venda → Perdido. Vários pipelines; etapas editáveis (nome, cor, ordem,
  tipo: em andamento / ganho / perdido).
- **Kanban** com arrastar e soltar (atualiza na hora; volta se o servidor recusar), filtro por responsável e busca.
  Mover para "perdido" pede o motivo. Ganhas/perdidas ficam no quadro por 30 dias.
- **Oportunidade**: cliente, título, valor, produto de interesse, responsável, departamento, etapa, etiquetas,
  campos personalizados, observações e histórico (criação, mudanças de etapa, automações).
- **Automação por etapa**: ao entrar na etapa, adiciona/remove etiquetas do cliente e (opcional) envia uma mensagem
  no WhatsApp com variáveis — pela conversa mais recente do cliente.
- **Indicadores** (últimos 30 dias): valor em negociação, vendas, perdidas, criadas, taxa de conversão, desempenho por
  responsável e por departamento.
- Recurso controlado pelo plano (`crm`): plano sem CRM recebe "não incluído" no servidor.

## Atendimento

Painel do cliente ganhou etiquetas, ficha (campos personalizados), oportunidades (criar e editar sem sair da conversa).
Em telas menores que 1280 px o painel abre como gaveta (antes ficava escondido).

## Testes (77 no total, 10 novos)

Cadastro com campos validados e etiquetas; duplicado por telefone; filtros; permissão (atendente etiqueta mas não gerencia);
importação (cria/atualiza/erros/etiquetas/campos) e exportação segura; mesclagem; exclusão LGPD apagando conversas e mensagens;
transferência de carteira; pipeline padrão, ganho/perdido e indicadores; automação de etapa (etiqueta + WhatsApp);
isolamento entre empresas e bloqueio por plano.

## Limitações e próximos passos

- "Histórico de compras" vem das oportunidades ganhas. Pagamentos reais (gateway/ERP) entram com as integrações (Fase 9).
- Automações por regras de tempo ("não respondeu há 24 h", "não conversa há 30 dias") são da Fase 8.
- Contatos são visíveis a todos com "Gerenciar contatos" (não há restrição por carteira na visualização).
