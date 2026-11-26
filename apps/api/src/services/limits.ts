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
export async function usage(db: Db, tenantId: string): Promise<Partial<Record<LimitKey, number>>> {
  const users = (await db.query(
    `SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1 AND status = 'active'`, [tenantId],
  )).rows[0].n;
  return { users };
}

export async function assertLimit(db: Db, tenantId: string, key: LimitKey, adding = 1): Promise<void> {
  const plan = await effectivePlan(db, tenantId);
  if (!plan) throw forbidden('Empresa sem assinatura.');
  const max = plan.limits[key];
  if (max === null || max === undefined) return;   // ilimitado
  const current = (await usage(db, tenantId))[key] ?? 0;
  if (current + adding > max) {
    throw limitReached(`Limite do plano atingido: ${LIMIT_KEYS[key]} (${max}). Faça upgrade do plano para continuar.`);
  }
}

export async function assertFeature(db: Db, tenantId: string, feature: FeatureKey): Promise<void> {
  const plan = await effectivePlan(db, tenantId);
  if (!plan?.features[feature]) throw limitReached('Este recurso não está incluído no seu plano.');
}
