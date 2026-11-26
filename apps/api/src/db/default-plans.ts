import type { Db } from './pool.js';

// Planos iniciais. Os PREÇOS SÃO PROVISÓRIOS: ajuste no painel do SaaS (Planos)
// antes de abrir o cadastro ao público. Rodar de novo não sobrescreve planos já
// existentes (só cria os que faltam).
export const DEFAULT_PLANS = [
  { key: 'gratuito', name: 'Gratuito', price: 0, trial: 0, order: 1,
    limits: { users: 2, whatsapp_numbers: 1, conversations_month: 100, messages_month: 1000, campaigns_month: 0, ai_agents: 0, ai_tokens_month: 0, chatbots: 1, storage_mb: 200 },
    features: { chatbots: true, ai: false, campaigns: false, crm: true, api: false, reports: false } },
  { key: 'basico', name: 'Básico', price: 9700, trial: 7, order: 2,
    limits: { users: 5, whatsapp_numbers: 1, conversations_month: 1000, messages_month: 20000, campaigns_month: 4, ai_agents: 1, ai_tokens_month: 500000, chatbots: 3, storage_mb: 2000 },
    features: { chatbots: true, ai: true, campaigns: true, crm: true, api: false, reports: true } },
  { key: 'profissional', name: 'Profissional', price: 19700, trial: 7, order: 3,
    limits: { users: 15, whatsapp_numbers: 3, conversations_month: 5000, messages_month: 100000, campaigns_month: 20, ai_agents: 5, ai_tokens_month: 3000000, chatbots: 10, storage_mb: 10000 },
    features: { chatbots: true, ai: true, campaigns: true, crm: true, api: true, reports: true } },
  { key: 'empresarial', name: 'Empresarial', price: 39700, trial: 7, order: 4,
    limits: { users: 50, whatsapp_numbers: 10, conversations_month: null, messages_month: null, campaigns_month: null, ai_agents: 20, ai_tokens_month: 15000000, chatbots: null, storage_mb: 50000 },
    features: { chatbots: true, ai: true, campaigns: true, crm: true, api: true, reports: true } },
  // Base para planos negociados: limites ajustados por empresa na assinatura.
  { key: 'personalizado', name: 'Personalizado', price: 0, trial: 0, order: 5, isPublic: false,
    limits: { users: 50, whatsapp_numbers: 10, conversations_month: null, messages_month: null, campaigns_month: null, ai_agents: 20, ai_tokens_month: null, chatbots: null, storage_mb: 50000 },
    features: { chatbots: true, ai: true, campaigns: true, crm: true, api: true, reports: true } },
];

export async function seedPlans(db: Db, log: (m: string) => void = () => {}): Promise<void> {
  for (const p of DEFAULT_PLANS) {
    const r = await db.query(
      `INSERT INTO plans (key, name, price_cents, trial_days, limits, features, is_public, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (key) DO NOTHING`,
      [p.key, p.name, p.price, p.trial, JSON.stringify(p.limits), JSON.stringify(p.features), p.isPublic ?? true, p.order],
    );
    log(`[seed] plano ${p.key}: ${r.rowCount ? 'criado' : 'já existia'}`);
  }
}
