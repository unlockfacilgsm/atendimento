// Catálogo único de permissões. O backend é quem decide; o frontend só usa
// esta lista para esconder botões que o usuário não poderia usar mesmo.
export const PERMISSIONS = {
  'conversations.view': 'Visualizar conversas',
  'conversations.view_all': 'Ver conversas atribuídas a outros operadores',
  'conversations.reply': 'Responder conversas',
  'conversations.close': 'Finalizar conversas',
  'conversations.transfer': 'Transferir conversas',
  'departments.view_all': 'Visualizar outros departamentos',
  'contacts.manage': 'Gerenciar contatos',
  'crm.manage': 'Gerenciar CRM e pipelines',
  'campaigns.create': 'Criar campanhas',
  'campaigns.run': 'Executar campanhas',
  'chatbots.manage': 'Criar e editar chatbots',
  'ai.manage': 'Editar agentes de IA',
  'quick_replies.manage': 'Gerenciar respostas rápidas da equipe',
  'reports.view': 'Visualizar relatórios',
  'team.manage': 'Gerenciar funcionários e papéis',
  'settings.manage': 'Acessar configurações',
  'integrations.manage': 'Gerenciar integrações e API',
  'whatsapp.manage': 'Conectar e gerenciar números de WhatsApp',
  'billing.view': 'Ver plano e assinatura',
  'audit.view': 'Ver log de auditoria',
} as const;

export type Permission = keyof typeof PERMISSIONS;
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

export function isPermission(p: string): p is Permission {
  return p in PERMISSIONS;
}

export const PERMISSION_GROUPS: { label: string; items: Permission[] }[] = [
  { label: 'Atendimento', items: ['conversations.view', 'conversations.view_all', 'conversations.reply', 'conversations.close', 'conversations.transfer', 'departments.view_all', 'quick_replies.manage'] },
  { label: 'CRM', items: ['contacts.manage', 'crm.manage'] },
  { label: 'Automação', items: ['campaigns.create', 'campaigns.run', 'chatbots.manage', 'ai.manage'] },
  { label: 'Gestão', items: ['reports.view', 'team.manage', 'settings.manage', 'integrations.manage', 'whatsapp.manage', 'billing.view', 'audit.view'] },
];

const ATTEND: Permission[] = ['conversations.view', 'conversations.reply', 'conversations.close', 'conversations.transfer'];

// Papéis criados automaticamente em toda empresa nova. A empresa pode editar
// (menos o Administrador) e criar papéis próprios.
export const SYSTEM_ROLES: { key: string; name: string; permissions: Permission[] }[] = [
  { key: 'admin', name: 'Administrador', permissions: ALL_PERMISSIONS },
  { key: 'manager', name: 'Gestor', permissions: ALL_PERMISSIONS.filter(p => p !== 'billing.view' && p !== 'integrations.manage') },
  { key: 'supervisor', name: 'Supervisor', permissions: [...ATTEND, 'conversations.view_all', 'departments.view_all', 'contacts.manage', 'crm.manage', 'quick_replies.manage', 'reports.view'] },
  { key: 'attendant', name: 'Atendente', permissions: [...ATTEND] },
  { key: 'seller', name: 'Vendedor', permissions: [...ATTEND, 'contacts.manage', 'crm.manage'] },
  { key: 'campaign_operator', name: 'Operador de campanhas', permissions: ['conversations.view', 'contacts.manage', 'campaigns.create', 'campaigns.run'] },
];
