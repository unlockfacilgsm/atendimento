// Limites de plano. null = ilimitado. Sempre verificados no backend.
export const LIMIT_KEYS = {
  users: 'Funcionários',
  whatsapp_numbers: 'Números de WhatsApp',
  conversations_month: 'Conversas por mês',
  messages_month: 'Mensagens por mês',
  campaigns_month: 'Campanhas por mês',
  ai_agents: 'Agentes de IA',
  ai_tokens_month: 'Tokens de IA por mês',
  chatbots: 'Chatbots',
  storage_mb: 'Armazenamento (MB)',
} as const;
export type LimitKey = keyof typeof LIMIT_KEYS;
export type PlanLimits = Partial<Record<LimitKey, number | null>>;

export const FEATURE_KEYS = {
  chatbots: 'Chatbots',
  ai: 'Inteligência artificial',
  campaigns: 'Campanhas',
  crm: 'CRM e pipelines',
  api: 'API e webhooks',
  reports: 'Relatórios avançados',
} as const;
export type FeatureKey = keyof typeof FEATURE_KEYS;
export type PlanFeatures = Partial<Record<FeatureKey, boolean>>;

export const SUBSCRIPTION_STATUS = ['trialing', 'active', 'past_due', 'suspended', 'cancelled'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUS)[number];

export const TENANT_STATUS = ['active', 'suspended', 'cancelled'] as const;
export type TenantStatus = (typeof TENANT_STATUS)[number];
