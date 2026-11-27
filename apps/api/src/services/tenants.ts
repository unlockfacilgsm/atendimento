import { DEFAULT_TENANT_SETTINGS, SYSTEM_ROLES, type TenantSettings } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict } from '../lib/errors.js';
import { hashPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';

export function slugify(name: string): string {
  return name.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'empresa';
}

async function uniqueSlug(db: Db, base: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const slug = i === 0 ? base : `${base}-${i + 1}`;
    const { rowCount } = await db.query('SELECT 1 FROM tenants WHERE slug = $1', [slug]);
    if (!rowCount) return slug;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export interface CreateTenantInput {
  companyName: string;
  adminName: string;
  adminEmail: string;
  adminPassword: string;
  /** Hash argon2 já calculado (cadastro verificado por e-mail). Tem prioridade sobre adminPassword. */
  adminPasswordHash?: string;
  emailVerified?: boolean;
  mustChangePassword?: boolean;
  planKey: string;
  publicSignup: boolean;
  actor: { userId: string | null; kind: 'user' | 'platform' | 'system'; ip?: string | null; userAgent?: string | null };
}

/**
 * Cria uma empresa completa: empresa, papéis padrão, administrador, assinatura.
 * Precisa do papel de sistema (a empresa ainda não existe para o RLS).
 */
export async function createTenant(db: Db, input: CreateTenantInput) {
  const plan = (await db.query(
    `SELECT * FROM plans WHERE key = $1 AND active ${input.publicSignup ? 'AND is_public' : ''}`, [input.planKey],
  )).rows[0];
  if (!plan) throw badRequest('Plano indisponível.');

  const existing = (await db.query('SELECT id FROM users WHERE email = $1', [input.adminEmail])).rows[0];
  // No cadastro público, um e-mail já existente não pode virar dono de outra empresa
  // sem provar a senha (evita usar o e-mail de outra pessoa). O SaaS pode vincular.
  if (existing && input.publicSignup) throw conflict('Este e-mail já tem conta. Entre com ele para criar outra empresa.', 'email_taken');

  const settings: TenantSettings = { ...DEFAULT_TENANT_SETTINGS, platformName: input.companyName };
  const tenant = (await db.query(
    `INSERT INTO tenants (name, slug, settings) VALUES ($1, $2, $3) RETURNING *`,
    [input.companyName, await uniqueSlug(db, slugify(input.companyName)), JSON.stringify(settings)],
  )).rows[0];

  let adminRoleId = '';
  for (const r of SYSTEM_ROLES) {
    const row = (await db.query(
      `INSERT INTO roles (tenant_id, key, name, permissions, is_system) VALUES ($1,$2,$3,$4,true) RETURNING id`,
      [tenant.id, r.key, r.name, r.permissions],
    )).rows[0];
    if (r.key === 'admin') adminRoleId = row.id;
  }

  const userId: string = existing?.id ?? (await db.query(
    `INSERT INTO users (email, name, password_hash, must_change_password, email_verified_at)
     VALUES ($1,$2,$3,$4, CASE WHEN $5 THEN now() END) RETURNING id`,
    [input.adminEmail, input.adminName, input.adminPasswordHash ?? await hashPassword(input.adminPassword), !!input.mustChangePassword, !!input.emailVerified],
  )).rows[0].id;

  await db.query(
    `INSERT INTO memberships (tenant_id, user_id, role_id, is_owner) VALUES ($1,$2,$3,true)`,
    [tenant.id, userId, adminRoleId],
  );

  // Teste grátis → "trialing" até o fim do teste. Plano gratuito → ativo sem vencimento.
  // Plano pago sem teste → aguardando o 1º pagamento (vencimento hoje).
  const trialDays: number = plan.trial_days;
  const now = Date.now();
  const trialEnd = trialDays > 0 ? new Date(now + trialDays * 86400_000) : null;
  const isFree = plan.price_cents === 0;
  const status = trialEnd ? 'trialing' : isFree ? 'active' : 'past_due';
  const periodEnd = trialEnd ?? (isFree ? null : new Date(now));
  const sub = (await db.query(
    `INSERT INTO subscriptions (tenant_id, plan_id, status, trial_ends_at, current_period_end)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [tenant.id, plan.id, status, trialEnd, periodEnd],
  )).rows[0];
  await db.query(
    `INSERT INTO subscription_events (tenant_id, subscription_id, type, to_value, actor_user_id) VALUES ($1,$2,'created',$3,$4)`,
    [tenant.id, sub.id, plan.key, input.actor.userId],
  );

  await audit(db, {
    tenantId: tenant.id, actorUserId: input.actor.userId ?? userId, actorKind: input.actor.kind,
    action: 'tenant.created', targetType: 'tenant', targetId: tenant.id,
    ip: input.actor.ip, userAgent: input.actor.userAgent,
    metadata: { plan: plan.key, publicSignup: input.publicSignup, linkedExistingUser: !!existing },
  });

  return { tenant, userId, planKey: plan.key as string };
}
