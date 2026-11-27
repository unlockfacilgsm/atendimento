// Catálogo de eventos de webhook e escopos da API pública (o mesmo no servidor e na tela).

export const WEBHOOK_EVENTS = {
  'message.received': 'Mensagem recebida do cliente',
  'message.sent': 'Mensagem enviada pela plataforma (atendente, robô, IA, campanha, API)',
  'conversation.created': 'Conversa nova',
  'conversation.assigned': 'Conversa atribuída a um atendente',
  'conversation.transferred': 'Conversa transferida',
  'conversation.closed': 'Conversa finalizada',
  'conversation.reopened': 'Conversa reaberta',
  'contact.created': 'Contato criado',
  'contact.opted_out': 'Contato pediu para não receber campanhas',
  'deal.created': 'Oportunidade criada',
  'deal.stage_changed': 'Oportunidade mudou de etapa',
  'campaign.completed': 'Campanha concluída',
} as const;
export type WebhookEvent = keyof typeof WEBHOOK_EVENTS;
export const WEBHOOK_EVENT_LIST = Object.keys(WEBHOOK_EVENTS) as WebhookEvent[];

export const API_SCOPES = {
  'contacts:read': 'Ler contatos',
  'contacts:write': 'Criar e editar contatos (etiquetas, campos, descadastro)',
  'conversations:read': 'Ler conversas e mensagens',
  'messages:send': 'Enviar mensagens pelo WhatsApp',
  'crm:read': 'Ler oportunidades',
  'crm:write': 'Criar oportunidades e mudar de etapa',
} as const;
export type ApiScope = keyof typeof API_SCOPES;
export const API_SCOPE_LIST = Object.keys(API_SCOPES) as ApiScope[];
