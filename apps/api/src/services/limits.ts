import { LIMIT_KEYS, type FeatureKey, type LimitKey, type PlanFeatures, type PlanLimits } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { forbidden, limitReached } from '../lib/errors.js';

export interface EffectivePlan {
  subscriptionId: string;
  status: string;
  planId: string;
  planKey: string;
  planName: string;
  priceCents: number;
  billingInterval: string;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  limits: PlanLimits;
  features: PlanFeatures;
}

/** Plano em vigor = plano base + ajustes da assinatura (plano personalizado). */
export async function effectivePlan(db: Db, tenantId: string): Promise<EffectivePlan | null> {
  const r = (await db.query(
    `SELECT s.id, s.status, s.trial_ends_at, s.current_period_end, s.cancel_at_period_end,
            s.custom_limits, s.custom_features, s.price_cents_override,
            p.id AS plan_id, p.key, p.name, p.price_cents, p.billing_interval, p.limits, p.features
       FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.tenant_id = $1`, [tenantId],
  )).rows[0];
  if (!r) return null;
  return {
    subscriptionId: r.id,
    status: r.status,
    planId: r.plan_id,
    planKey: r.key,
    planName: r.name,
    priceCents: r.price_cents_override ?? r.price_cents,
    billingInterval: r.billing_interval,
    trialEndsAt: r.trial_ends_at?.toISOString() ?? null,
    currentPeriodEnd: r.current_period_end?.toISOString() ?? null,
    cancelAtPeriodEnd: r.cancel_at_period_end,
    limits: { ...r.limits, ...r.custom_limits },
    features: { ...r.features, ...r.custom_features },
  };
}

// Consumo atual por limite. Cada fase acrescenta os contadores do seu módulo.
const COUNTERS: Partial<Record<LimitKey, string>> = {
  users: `SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND status = 'active'`,
  whatsapp_numbers: `SELECT count(*)::int AS n FROM wa_connections WHERE tenant_id = $1`,
  // Mensagens enviadas pela plataforma no mês (as digitadas no celular não contam).
  messages_month: `SELECT count(*)::int AS n FROM messages WHERE tenant_id = $1 AND direction = 'out'
                     AND sender_type <> 'phone' AND created_at >= date_trunc('month', now())`,
  chatbots: `SELECT count(*)::int AS n FROM chatbots WHERE tenant_id = $1`,
  campaigns_month: `SELECT count(*)::int AS n FROM campaigns WHERE tenant_id = $1 AND launched_at >= date_trunc('month', now())`,
  ai_agents: `SELECT count(*)::int AS n FROM ai_agents WHERE tenant_id = $1`,
  ai_tokens_month: `SELECT COALESCE(sum(input_tokens + output_tokens), 0)::int AS n FROM ai_usage WHERE tenant_id = $1 AND created_at >= date_trunc('month', now())`,
  storage_mb: `SELECT ceil(COALESCE(sum(size_bytes), 0) / 1048576.0)::int AS n FROM media_files WHERE tenant_id = $1`,
};

export async function usageOf(db: Db, tenantId: string, key: LimitKey): Promise<number | undefined> {
  const sql = COUNTERS[key];
  if (!sql) return undefined;
  return (await db.query(sql, [tenantId])).rows[0].n;
}

export async function usage(db: Db, tenantId: string): Promise<Partial<Record<LimitKey, number>>> {
  const out: Partial<Record<LimitKey, number>> = {};
  for (const key of Object.keys(COUNTERS) as LimitKey[]) out[key] = await usageOf(db, tenantId, key);
  return out;
}

export async function assertLimit(db: Db, tenantId: string, key: LimitKey, adding = 1): Promise<void> {
  const plan = await effectivePlan(db, tenantId);
  if (!plan) throw forbidden('Empresa sem assinatura.');
  const max = plan.limits[key];
  if (max === null || max === undefined) return;   // ilimitado
  // F-02: trava por empresa+limite até o fim da transação. Duas requisições simultâneas
  // passam uma de cada vez: a segunda só conta depois que a primeira gravou (ou desistiu).
  // Por isso assertLimit deve ser chamado na MESMA transação que cria o registro.
  // O limite mensal de mensagens fica de fora de propósito: travar cada envio serializaria todo o
  // atendimento da empresa; ali uma diferença de poucas mensagens sob concorrência é aceitável.
  if (key !== 'messages_month') {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`limit:${tenantId}:${key}`]);
  }
  const current = (await usageOf(db, tenantId, key)) ?? 0;
  if (current + adding > max) {
    throw limitReached(`Limite do plano atingido: ${LIMIT_KEYS[key]} (${max}). Faça upgrade do plano para continuar.`);
  }
}

export async function assertFeature(db: Db, tenantId: string, feature: FeatureKey): Promise<void> {
  const plan = await effectivePlan(db, tenantId);
  if (!plan?.features[feature]) throw limitReached('Este recurso não está incluído no seu plano.');
}
