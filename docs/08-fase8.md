# Fase 8 — Campanhas, mensagens agendadas, acompanhamento e feriados (concluída em 26/11/2026)

## Campanhas (menu Campanhas)

- **Público**: etiquetas (qualquer uma / todas), exclusão por etiqueta, carteira do vendedor, etapa do funil (CRM),
  data de cadastro. Prévia ao vivo com total, quantos descadastrados ficam de fora, exemplos e estimativa de dias.
  Sempre fora: contatos sem telefone e **descadastrados**. Na hora do disparo, o público vira uma lista fixa.
- **Mensagem** com variáveis (`{{primeiro_nome}}`…) e imagem/arquivo opcional.
- **Fila segura (protege o número)**: um envio por vez, com intervalo aleatório entre mínimo e máximo; limite diário por número;
  janela de horário (fuso da empresa, pode atravessar a meia-noite). Fora da janela ou no limite, continua no próximo período.
  Número desconectado: espera reconectar. **8 falhas seguidas pausam a campanha sozinha.** O limite de mensagens do plano também pausa.
- **Disparar agora ou agendar**; pausar, retomar, cancelar, duplicar. Depois de disparada, público e texto ficam fixos
  (só o ritmo pode mudar).
- **Métricas**: enviadas, entregues, lidas, responderam (até 7 dias depois), puladas, falharam, descadastraram — e a lista de
  destinatários filtrável por situação.
- Mensagens de campanha aparecem como "Campanha" no histórico do contato e **não abrem atendimento na fila**: se o cliente
  responder, aí sim vira uma conversa normal.

## Descadastro (LGPD)

- Cliente responde **SAIR** / PARAR / DESCADASTRAR (mensagem exata): fica descadastrado, recebe confirmação, não abre atendimento
  e não aciona robô. **VOLTAR** reativa. Fica registrado na ficha do contato e na conversa.
- O descadastro também pode ser marcado manualmente na ficha (já existia) — e agora é respeitado ao **criar** um contato com ele marcado
  (corrigido: antes era ignorado na criação).

## Mensagens agendadas (menu Mensagens agendadas)

- Agendar para um contato: data e hora, **repetir** (todo dia / semana / mês), número que envia, variáveis, anotação interna.
- **Calendário** do mês (mensagens e campanhas) e **lista** por situação (pendentes, enviadas, falharam, canceladas).
  Editar, cancelar, reenviar as que falharam.
- Saem com o nome de quem agendou (se a pessoa ainda estiver na equipe). Funcionam com o painel fechado.
- Cada um vê os próprios agendamentos; quem tem "ver conversas de outros" vê os da equipe.

## Acompanhamento automático (aba na mesma tela)

- Regras "**cliente não respondeu nossa última mensagem** há X tempo" e "**X tempo depois de finalizar** o atendimento".
- Envia **uma vez por silêncio** (só volta a enviar depois que o cliente responder e sumir de novo) — testado.
- Filtros por número e departamento, respeitar descadastro, e "só no horário de funcionamento" (considera feriados).
- Não dispara em conversa com robô ou IA (eles têm os próprios prazos).

## Feriados

- Em Configurações → Atendimento. Nesses dias o horário dos departamentos (mensagem de fora do horário), o bloco
  "Verificar horário" dos chatbots, os agentes de IA e o acompanhamento consideram a empresa fechada.

## Testes (114 no total, 9 novos)

Feriado e janela de envio; plano sem campanhas; público (etiquetas qualquer/todas, exclusão, descadastrado, isolamento entre empresas);
disparo completo com variáveis, descadastro depois do disparo pulado, campanha não abre fila, resposta contada; janela fechada,
pausar/retomar/cancelar, limite mensal de campanhas, agendada não sai antes da hora; SAIR/VOLTAR; agendada única e recorrente,
visibilidade entre atendentes; acompanhamento uma vez por silêncio; feriados nas configurações.

## Ficou para depois

- Botões/listas interativas (não suportados por esta conexão) e teste A/B de mensagens.
- Agendar direto de dentro da conversa (hoje é pela tela de agendamentos, buscando o contato).
