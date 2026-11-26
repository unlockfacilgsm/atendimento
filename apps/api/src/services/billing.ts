import type { PlanFeatures, PlanLimits, SubscriptionStatus } from '@plataforma/shared';
import { config } from '../config.js';
import { withSystem, type Db } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { invalidateAuthCache } from './auth.js';

// Cobrança: hoje os pagamentos são lançados à mão no painel do SaaS. A estrutura
// (payments.provider/provider_ref únicos) já recebe um gateway (Asaas etc.) depois,
// sem mudar o modelo. Nada aqui finge cobrar de verdade.

interface Actor { userId: string | null; ip?: string | null; userAgent?: string | null }

async function event(db: Db, tenantId: string, subId: string, type: string, from: string | null, to: string | null, actor: Actor, metadata: object = {}) {
  await db.query(
    `INSERT INTO subscription_events (tenant_id, subscription_id, type, from_value, to_value, actor_user_id, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [tenantId, subId, type, from, to, actor.userId, JSON.stringify(metadata)],
  );
}

async function lockSub(db: Db, tenantId: string) {
  const s = (await db.query(
    `SELECT s.*, p.key AS plan_key, p.billing_interval, p.price_cents FROM subscriptions s JOIN plans p ON p.id = s.plan_id
      WHERE s.tenant_id = $1 FOR UPDATE OF s`, [tenantId],
  )).rows[0];
  if (!s) throw notFound('Assinatura não encontrada.');
  return s;
}

export interface SubscriptionChange {
  planKey?: string;
  status?: SubscriptionStatus;
  trialEndsAt?: string | null;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
  customLimits?: PlanLimits;
  customFeatures?: PlanFeatures;
  priceCentsOverride?: number | null;
}

/** Upgrade, downgrade, plano personalizado, mudança de status ou vencimento. */
export async function changeSubscription(db: Db, tenantId: string, ch: SubscriptionChange, actor: Actor) {
  const s = await lockSub(db, tenantId);
  if (ch.planKey && ch.planKey !== s.plan_key) {
    const plan = (await db.query('SELECT id, key FROM plans WHERE key = $1 AND active', [ch.planKey])).rows[0];
    if (!plan) throw badRequest('Plano inválido ou inativo.');
    await db.query('UPDATE subscriptions SET plan_id = $2 WHERE id = $1', [s.id, plan.id]);
    await event(db, tenantId, s.id, 'plan_changed', s.plan_key, plan.key, actor);
  }
  if (ch.status && ch.status !== s.status) {
    await db.query(
      `UPDATE subscriptions SET status = $2, cancelled_at = CASE WHEN $2 = 'cancelled' THEN now() ELSE cancelled_at END WHERE id = $1`,
      [s.id, ch.status],
    );
    await event(db, tenantId, s.id, 'status_changed', s.status, ch.status, actor);
  }
  const sets: string[] = [];
  const vals: unknown[] = [s.id];
  const set = (col: string, v: unknown, merge = false) => {
    vals.push(v);
    // Ajustes do plano personalizado se acumulam (jsonb ||), em vez de apagar os anteriores.
    sets.push(merge ? `${col} = ${col} || $${vals.length}::jsonb` : `${col} = $${vals.length}`);
  };
  if (ch.trialEndsAt !== undefined) set('trial_ends_at', ch.trialEndsAt);
  if (ch.currentPeriodEnd !== undefined) set('current_period_end', ch.currentPeriodEnd);
  if (ch.cancelAtPeriodEnd !== undefined) set('cancel_at_period_end', ch.cancelAtPeriodEnd);
  if (ch.customLimits !== undefined) set('custom_limits', JSON.stringify(ch.customLimits), true);
  if (ch.customFeatures !== undefined) set('custom_features', JSON.stringify(ch.customFeatures), true);
  if (ch.priceCentsOverride !== undefined) set('price_cents_override', ch.priceCentsOverride);
  if (sets.length) {
    await db.query(`UPDATE subscriptions SET ${sets.join(', ')} WHERE id = $1`, vals);
    await event(db, tenantId, s.id, 'updated', null, null, actor, ch);
  }
  await audit(db, { tenantId, actorUserId: actor.userId, actorKind: 'platform', action: 'subscription.changed', targetType: 'subscription', targetId: s.id, ip: actor.ip, userAgent: actor.userAgent, metadata: { ...ch } });
  invalidateAuthCache();
}

export interface PaymentInput {
  amountCents: number;
  status: 'pending' | 'paid' | 'failed' | 'refunded' | 'cancelled';
  method: string;
  reference?: string;
  dueDate?: string;
  paidAt?: string;
  notes?: string;
  renew: boolean;   // pago: estende o período em 1 ciclo do plano e reativa
}

export async function recordPayment(db: Db, tenantId: string, p: PaymentInput, actor: Actor) {
  const s = await lockSub(db, tenantId);
  const pay = (await db.query(
    `INSERT INTO payments (tenant_id, subscription_id, amount_cents, status, method, reference, due_date, paid_at, notes, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [tenantId, s.id, p.amountCents, p.status, p.method, p.reference ?? null, p.dueDate ?? null,
      p.status === 'paid' ? (p.paidAt ?? new Date().toISOString()) : null, p.notes ?? null, actor.userId],
  )).rows[0];
  if (p.status === 'paid' && p.renew) {
    const interval = s.billing_interval === 'year' ? '1 year' : '1 month';
    // Renova a partir do vencimento atual (se ainda não venceu) ou de hoje.
    const r = (await db.query(
      `UPDATE subscriptions SET status = 'active', cancelled_at = NULL,
              current_period_start = GREATEST(COALESCE(current_period_end, now()), now()),
              current_period_end = GREATEST(COALESCE(current_period_end, now()), now()) + $2::interval
        WHERE id = $1 RETURNING current_period_end`, [s.id, interval],
    )).rows[0];
    await event(db, tenantId, s.id, 'renewed', s.status, 'active', actor, { paymentId: pay.id, until: r.current_period_end });
  }
  await audit(db, { tenantId, actorUserId: actor.userId, actorKind: 'platform', action: 'payment.recorded', targetType: 'payment', targetId: pay.id, ip: actor.ip, userAgent: actor.userAgent, metadata: { ...p } });
  invalidateAuthCache();
  return pay.id as string;
}

/**
 * Regras automáticas de cobrança (roda periodicamente):
 *  - teste grátis acabou: plano gratuito → ativo; pago → em atraso
 *  - venceu há mais de graceDaysPastDue → em atraso
 *  - em atraso há mais de graceDaysSuspend → suspenso (bloqueia o acesso)
 *  - cancelamento agendado chegou no fim do período → cancelado
 */
export async function sweepSubscriptions(db: Db): Promise<number> {
  const rules: { sql: string; type: string }[] = [
    { type: 'trial_ended', sql: `UPDATE subscriptions s SET status = CASE WHEN p.price_cents = 0 AND s.price_cents_override IS NULL THEN 'active' ELSE 'past_due' END,
           current_period_end = CASE WHEN p.price_cents = 0 AND s.price_cents_override IS NULL THEN NULL ELSE s.current_period_end END
          FROM plans p WHERE p.id = s.plan_id AND s.status = 'trialing' AND s.trial_ends_at < now()
          RETURNING s.id, s.tenant_id, 'trialing' AS from_status, s.status AS to_status` },
    { type: 'cancelled_at_period_end', sql: `UPDATE subscriptions s SET status = 'cancelled', cancelled_at = now()
          WHERE s.cancel_at_period_end AND s.status IN ('active','past_due','trialing') AND s.current_period_end < now()
          RETURNING s.id, s.tenant_id, 'active' AS from_status, s.status AS to_status` },
    { type: 'past_due', sql: `UPDATE subscriptions s SET status = 'past_due'
          WHERE s.status = 'active' AND s.current_period_end IS NOT NULL
            AND s.current_period_end < now() - make_interval(days => ${config.graceDaysPastDue})
          RETURNING s.id, s.tenant_id, 'active' AS from_status, s.status AS to_status` },
    { type: 'suspended_for_debt', sql: `UPDATE subscriptions s SET status = 'suspended'
          WHERE s.status = 'past_due' AND s.current_period_end IS NOT NULL
            AND s.current_period_end < now() - make_interval(days => ${config.graceDaysSuspend})
          RETURNING s.id, s.tenant_id, 'past_due' AS from_status, s.status AS to_status` },
  ];
  let changed = 0;
  for (const rule of rules) {
    const rows = (await db.query(rule.sql)).rows;
    for (const r of rows) {
      await event(db, r.tenant_id, r.id, rule.type, r.from_status, r.to_status, { userId: null });
      await audit(db, { tenantId: r.tenant_id, actorUserId: null, actorKind: 'system', action: `subscription.${rule.type}`, targetType: 'subscription', targetId: r.id });
    }
    changed += rows.length;
  }
  if (changed) invalidateAuthCache();
  return changed;
}

export function startBillingSweeper(log: (msg: string) => void): NodeJS.Timeout {
  const run = () => withSystem(async db => {
    // Só um processo varre por vez (várias instâncias da API).
    const got = (await db.query('SELECT pg_try_advisory_xact_lock(727002) AS ok')).rows[0].ok;
    if (!got) return;
    const n = await sweepSubscriptions(db);
    if (n) log(`[billing] ${n} assinatura(s) atualizadas pelas regras de cobrança`);
  }).catch(err => log(`[billing] falha na varredura: ${(err as Error).message}`));
  void run();
  return setInterval(run, 10 * 60_000).unref();
}
