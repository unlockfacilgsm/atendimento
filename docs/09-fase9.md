# Fase 9 — Relatórios, API pública e webhooks (concluída em 26/11/2026)

## Relatórios (menu Relatórios) e Dashboard

- Filtros: período (atalhos hoje / 7 / 30 / 90 dias, máximo 1 ano, no fuso da empresa), departamento, atendente e número.
- **Visão geral** (todos os planos): conversas novas e finalizadas, 1ª resposta média, resolução média, espera na fila, mensagens recebidas
  e enviadas (separadas em equipe / robô / IA / campanhas), situação agora (aguardando, abertas, com robô/IA), gráfico por dia,
  mensagens por hora do dia (para montar escala), avaliações (média e distribuição), automação (execuções do robô, conversas com IA e
  quantas passaram para pessoas).
- **Avançados** (planos com "Relatórios avançados"): por atendente (recebidas, finalizadas, mensagens, 1ª resposta, resolução, avaliação,
  abertas agora), por departamento (novas, finalizadas, espera, resolução, aguardando), vendas por pipeline (criadas, ganhas, perdidas,
  valor ganho, em aberto, conversão).
- **Exportar CSV** (padrão brasileiro, `;`, abre no Excel): por dia, atendentes, departamentos, vendas e todas as conversas do período.
- **Dashboard** agora mostra os atendimentos de hoje (novas, finalizadas, aguardando agora, 1ª resposta média), atualizando a cada 30 s.

## API pública (`/api/v1`)

- Documentação interativa em **`/api/v1/docs`** (OpenAPI em `/api/v1/openapi.json`), com exemplos, escopos e erros.
- **Tokens** em Integrações → Tokens da API: um por sistema, com **escopos** (ler/editar contatos, ler conversas, enviar mensagens,
  ler/editar CRM) e validade opcional. O token aparece **uma vez**; no banco só fica o hash. Mostra último uso (data e IP). Revogar é imediato.
- Cada requisição confere token, validade, empresa ativa, assinatura em dia, plano com API e escopo. Limite de 600 requisições/min por empresa.
- Endpoints: `GET /me`; contatos (listar com filtros por telefone, nome, etiqueta, alterados desde; ver; **criar-ou-atualizar pelo telefone**;
  editar, com etiquetas por nome e descadastro); **enviar mensagem** (cria o contato se precisar; `marketing: true` recusa descadastrados);
  situação da mensagem; conversas e mensagens; pipelines; oportunidades (listar, criar, mudar etapa — roda a automação da etapa).

## Webhooks

- Integrações → Webhooks: URL, eventos assinados (mensagem recebida/enviada, conversa nova/atribuída/transferida/finalizada/reaberta,
  contato criado/descadastrado, oportunidade criada/mudou de etapa, campanha concluída), ativar/desativar, **testar**, **novo segredo**.
- Entrega: `POST` JSON com `X-Webhook-Event`, `X-Webhook-Id` (único — para ignorar repetição), `X-Webhook-Timestamp` e
  `X-Webhook-Signature: v1=HMAC-SHA256(segredo, "timestamp.corpo")`. A tela mostra o código para conferir.
- **Nada se perde**: o evento entra na fila na mesma transação do acontecimento. Sem resposta 2xx em 10 s, há novas tentativas em
  1 min, 5 min, 30 min, 2 h e 6 h. Depois de 30 falhas seguidas o destino é desativado (com aviso na tela).
- **Histórico de entregas**: o que foi enviado, a resposta do sistema, tempo, tentativas, e botão para reenviar.
- Destinos de rede interna são bloqueados em produção (mesma proteção SSRF da Fase 7); redirecionamentos não são seguidos.

## Testes (122 no total, 8 novos)

Plano sem API, token mostrado uma vez e guardado como hash; autenticação, escopo, revogação, expiração, plano rebaixado e isolamento
entre empresas; contatos pela API (upsert por telefone, etiquetas por nome, filtros, descadastro); envio de mensagem pela API até o
WhatsApp simulado, situação, recusa promocional; documentação; webhooks com servidor HTTP real: assinatura conferida, eventos certos,
falha → nova tentativa, reenvio manual, teste, evento de CRM, só eventos assinados e nada de outra empresa; relatórios (visão geral,
por atendente, CSV, período inválido, avançados bloqueados no plano gratuito).

## Observação

- A documentação mostra só a API pública. As rotas internas do painel não são contrato para terceiros e podem mudar.
