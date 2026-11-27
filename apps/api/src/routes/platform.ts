import { patchSchema } from '../lib/zod.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { authenticator } from 'otplib';
import QRCode from 'qrcode';
import { FEATURE_KEYS, LIMIT_KEYS, SUBSCRIPTION_STATUS, emailSchema, loginSchema, passwordSchema, type FeatureKey, type LimitKey } from '@plataforma/shared';
import { withSystem } from '../db/pool.js';
import { AppError, badRequest, notFound, unauthorized } from '../lib/errors.js';
import { decryptSecret, encryptSecret, temporaryPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { createTenant } from '../services/tenants.js';
import { changeSubscription, recordPayment } from '../services/billing.js';
import { effectivePlan, usage } from '../services/limits.js';
import { invalidateAuthCache, loginPlatform, refreshSession, revokeByRefresh } from '../services/auth.js';
import {
  COOKIE, clearRefreshCookie, clientInfo, parse, requireCsrfHeader, requirePlatform, setRefreshCookie,
} from '../http/guards.js';

const limitsSchema = z.object(Object.fromEntries(
  (Object.keys(LIMIT_KEYS) as LimitKey[]).map(k => [k, z.number().int().min(0).nullable().optional()]),
)).strict();
const featuresSchema = z.object(Object.fromEntries(
  (Object.keys(FEATURE_KEYS) as FeatureKey[]).map(k => [k, z.boolean().optional()]),
)).strict();
const idParam = z.object({ id: z.string().uuid() });

function actor(req: FastifyRequest) {
  if (!req.platformAuth) throw unauthorized();
  return { userId: req.platformAuth.userId, ...clientInfo(req) };
}

export async function platformRoutes(app: FastifyInstance) {
  // ============================================================= autenticação do SaaS
  app.post('/api/platform/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const input = parse(loginSchema, req.body);
    const r = await loginPlatform(input.email, input.password, input.totp, clientInfo(req));
    if (r.kind === 'totp_required') return { totpRequired: true };
    if (r.kind !== 'ok') throw unauthorized();
    setRefreshCookie(reply, 'platform', r.refreshToken);
    return { accessToken: r.accessToken };
  });

  app.post('/api/platform/auth/refresh', async (req, reply) => {
    requireCsrfHeader(req);
    const token = req.cookies[COOKIE.platform.name];
    if (!token) throw unauthorized();
    try {
      const r = await refreshSession(token, 'platform');
      if (r.refreshToken) setRefreshCookie(reply, 'platform', r.refreshToken);
      return { accessToken: r.accessToken };
    } catch (err) {
      clearRefreshCookie(reply, 'platform');
      throw err;
    }
  });

  app.post('/api/platform/auth/logout', async (req, reply) => {
    requireCsrfHeader(req);
    const token = req.cookies[COOKIE.platform.name];
    if (token) await revokeByRefresh(token);
    invalidateAuthCache();
    clearRefreshCookie(reply, 'platform');
    return { ok: true };
  });

  const noTotp = { preHandler: requirePlatform({ allowWithoutTotp: true }) };
  const guard = { preHandler: requirePlatform() };

  app.get('/api/platform/auth/me', noTotp, async req => {
    const a = req.platformAuth!;
    const u = (await withSystem(db => db.query('SELECT id, name, email FROM users WHERE id = $1', [a.userId]))).rows[0];
    return { user: u, totpEnabled: a.totpEnabled };
  });

  // 2FA (TOTP): gera segredo → usuário escaneia → confirma com um código.
  app.post('/api/platform/auth/totp/setup', noTotp, async req => {
    const a = req.platformAuth!;
    if (a.totpEnabled) throw badRequest('A verificação em duas etapas já está ativa.');
    const u = (await withSystem(db => db.query('SELECT email FROM users WHERE id = $1', [a.userId]))).rows[0];
    const secret = authenticator.generateSecret();
    await withSystem(db => db.query('UPDATE platform_admins SET totp_secret_enc = $2 WHERE user_id = $1', [a.userId, encryptSecret(secret, `totp:${a.userId}`)]));
    const uri = authenticator.keyuri(u.email, 'Plataforma (SaaS)', secret);
    return { secret, qr: await QRCode.toDataURL(uri, { margin: 1, width: 220 }) };
  });

  app.post('/api/platform/auth/totp/enable', noTotp, async req => {
    const a = req.platformAuth!;
    const { code } = parse(z.object({ code: z.string().regex(/^\d{6}$/) }), req.body);
    await withSystem(async db => {
      const row = (await db.query('SELECT totp_secret_enc FROM platform_admins WHERE user_id = $1 FOR UPDATE', [a.userId])).rows[0];
      if (!row?.totp_secret_enc) throw badRequest('Gere o QR Code primeiro.');
      const delta = authenticator.checkDelta(code, decryptSecret(row.totp_secret_enc, `totp:${a.userId}`));
      if (delta === null) {
        throw new AppError(400, 'invalid_totp', 'Código incorreto. Confira o horário do celular e tente de novo.');
      }
      // F-08: o código usado para ativar não pode ser reaproveitado no login.
      const step = Math.floor(Date.now() / 1000 / (authenticator.options.step ?? 30)) + delta;
      await db.query('UPDATE platform_admins SET totp_enabled = true, totp_last_step = $2 WHERE user_id = $1', [a.userId, step]);
      await audit(db, { tenantId: null, actorUserId: a.userId, actorKind: 'platform', action: 'platform.totp_enabled', ...clientInfo(req) });
    });
    invalidateAuthCache();
    return { ok: true };
  });

  // ============================================================= visão geral
  app.get('/api/platform/metrics', guard, async () => withSystem(async db => {
    const tenants = (await db.query(`SELECT status, count(*)::int AS n FROM tenants WHERE deleted_at IS NULL GROUP BY status`)).rows;
    const subs = (await db.query(`SELECT status, count(*)::int AS n FROM subscriptions GROUP BY status`)).rows;
    const users = (await db.query(`SELECT count(DISTINCT user_id)::int AS n FROM memberships WHERE status = 'active'`)).rows[0].n;
    const online = (await db.query(
      `SELECT count(DISTINCT tenant_id)::int AS tenants, count(DISTINCT user_id)::int AS users
         FROM sessions WHERE kind = 'tenant' AND revoked_at IS NULL AND last_used_at > now() - interval '20 minutes'`,
    )).rows[0];
    const newTenants = (await db.query(`SELECT count(*)::int AS n FROM tenants WHERE created_at > now() - interval '30 days'`)).rows[0].n;
    // Receita recorrente estimada: assinaturas ativas, valor mensal (anual / 12).
    const mrr = (await db.query(
      `SELECT COALESCE(sum(CASE WHEN p.billing_interval = 'year' THEN COALESCE(s.price_cents_override, p.price_cents) / 12
                                ELSE COALESCE(s.price_cents_override, p.price_cents) END), 0)::int AS cents
         FROM subscriptions s JOIN plans p ON p.id = s.plan_id WHERE s.status = 'active'`,
    )).rows[0].cents;
    const paid30 = (await db.query(
      `SELECT COALESCE(sum(amount_cents), 0)::int AS cents FROM payments WHERE status = 'paid' AND paid_at > now() - interval '30 days'`,
    )).rows[0].cents;
    return { tenants, subscriptions: subs, users, online, newTenants30d: newTenants, mrrCents: mrr, paidLast30dCents: paid30 };
  }));

  // ============================================================= empresas
  app.get('/api/platform/tenants', guard, async req => {
    const q = parse(z.object({
      q: z.string().trim().max(100).optional(),
      status: z.enum(['active', 'suspended', 'cancelled']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }), req.query);
    return withSystem(async db => {
      const rows = (await db.query(
        `SELECT t.id, t.name, t.slug, t.status, t.created_at, t.deleted_at, t.retention_until,
                p.name AS plan_name, p.key AS plan_key, s.status AS sub_status, s.current_period_end,
                (SELECT count(*)::int FROM memberships m WHERE m.tenant_id = t.id AND m.status = 'active') AS users,
                (SELECT max(se.last_used_at) FROM sessions se WHERE se.tenant_id = t.id) AS last_activity_at,
                count(*) OVER()::int AS total
           FROM tenants t LEFT JOIN subscriptions s ON s.tenant_id = t.id LEFT JOIN plans p ON p.id = s.plan_id
          WHERE ($1::text IS NULL OR t.name ILIKE '%' || $1 || '%' OR t.slug ILIKE '%' || $1 || '%')
            AND ($2::text IS NULL OR t.status = $2)
          ORDER BY t.created_at DESC LIMIT $3 OFFSET $4`,
        [q.q || null, q.status ?? null, q.limit, q.offset],
      )).rows;
      return { tenants: rows, total: rows[0]?.total ?? 0 };
    });
  });

  app.post('/api/platform/tenants', guard, async (req, reply) => {
    const body = parse(z.object({
      companyName: z.string().trim().min(2).max(120),
      adminName: z.string().trim().min(2).max(120),
      adminEmail: emailSchema,
      adminPassword: passwordSchema.optional(),
      planKey: z.string().min(1),
    }), req.body);
    const a = actor(req);
    const password = body.adminPassword ?? temporaryPassword();
    const r = await withSystem(db => createTenant(db, {
      companyName: body.companyName, adminName: body.adminName, adminEmail: body.adminEmail, adminPassword: password,
      mustChangePassword: !body.adminPassword, planKey: body.planKey, publicSignup: false,
      actor: { userId: a.userId, kind: 'platform', ip: a.ip, userAgent: a.userAgent },
    }));
    return reply.code(201).send({ id: r.tenant.id, temporaryPassword: body.adminPassword ? undefined : password });
  });

  app.get('/api/platform/tenants/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    return withSystem(async db => {
      const t = (await db.query('SELECT * FROM tenants WHERE id = $1', [id])).rows[0];
      if (!t) throw notFound('Empresa não encontrada.');
      const members = (await db.query(
        `SELECT m.id, m.status, m.is_owner, u.name, u.email, u.last_login_at, r.name AS role_name
           FROM memberships m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id
          WHERE m.tenant_id = $1 ORDER BY m.is_owner DESC, u.name`, [id],
      )).rows;
      const payments = (await db.query('SELECT * FROM payments WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50', [id])).rows;
      const events = (await db.query('SELECT * FROM subscription_events WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50', [id])).rows;
      const auditRows = (await db.query(
        `SELECT a.id, a.action, a.actor_kind, a.created_at, a.ip, u.email AS actor_email FROM audit_logs a
           LEFT JOIN users u ON u.id = a.actor_user_id WHERE a.tenant_id = $1 ORDER BY a.id DESC LIMIT 30`, [id],
      )).rows;
      return {
        tenant: { id: t.id, name: t.name, slug: t.slug, status: t.status, createdAt: t.created_at, suspendedAt: t.suspended_at, suspendedReason: t.suspended_reason, deletedAt: t.deleted_at, retentionUntil: t.retention_until },
        plan: await effectivePlan(db, id), usage: await usage(db, id), members, payments, events, audit: auditRows,
      };
    });
  });

  app.patch('/api/platform/tenants/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ name: z.string().trim().min(2).max(120) }), req.body);
    const a = actor(req);
    await withSystem(async db => {
      const r = await db.query('UPDATE tenants SET name = $2 WHERE id = $1', [id, body.name]);
      if (!r.rowCount) throw notFound('Empresa não encontrada.');
      await audit(db, { tenantId: id, actorUserId: a.userId, actorKind: 'platform', action: 'platform.tenant_updated', targetType: 'tenant', targetId: id, ip: a.ip, userAgent: a.userAgent, metadata: body });
    });
    return { ok: true };
  });

  app.post('/api/platform/tenants/:id/suspend', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(300) }), req.body);
    const a = actor(req);
    await withSystem(async db => {
      const r = await db.query(
        `UPDATE tenants SET status = 'suspended', suspended_at = now(), suspended_reason = $2 WHERE id = $1 AND status = 'active'`, [id, reason],
      );
      if (!r.rowCount) throw badRequest('A empresa não está ativa.');
      await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'tenant_suspended' WHERE tenant_id = $1 AND revoked_at IS NULL`, [id]);
      await audit(db, { tenantId: id, actorUserId: a.userId, actorKind: 'platform', action: 'platform.tenant_suspended', targetType: 'tenant', targetId: id, ip: a.ip, userAgent: a.userAgent, metadata: { reason } });
    });
    invalidateAuthCache();
    return { ok: true };
  });

  app.post('/api/platform/tenants/:id/reactivate', guard, async req => {
    const { id } = parse(idParam, req.params);
    const a = actor(req);
    await withSystem(async db => {
      const r = await db.query(
        `UPDATE tenants SET status = 'active', suspended_at = NULL, suspended_reason = NULL, deleted_at = NULL, retention_until = NULL
          WHERE id = $1 AND status <> 'active' AND (retention_until IS NULL OR retention_until > now())`, [id],
      );
      if (!r.rowCount) throw badRequest('A empresa já está ativa ou o prazo de retenção acabou.');
      await audit(db, { tenantId: id, actorUserId: a.userId, actorKind: 'platform', action: 'platform.tenant_reactivated', targetType: 'tenant', targetId: id, ip: a.ip, userAgent: a.userAgent });
    });
    invalidateAuthCache();
    return { ok: true };
  });

  // Exclusão: bloqueia na hora e mantém os dados pelo prazo de retenção (restaurável).
  // A remoção definitiva é feita pela manutenção (services/maintenance.ts) quando o prazo acaba.
  app.delete('/api/platform/tenants/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { confirmSlug } = parse(z.object({ confirmSlug: z.string() }), req.body ?? {});
    const a = actor(req);
    const out = await withSystem(async db => {
      const t = (await db.query('SELECT slug FROM tenants WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!t) throw notFound('Empresa não encontrada.');
      if (t.slug !== confirmSlug) throw badRequest('Digite o identificador da empresa para confirmar.');
      const r = (await db.query(
        `UPDATE tenants SET status = 'cancelled', deleted_at = now(), retention_until = now() + make_interval(days => 30)
          WHERE id = $1 RETURNING retention_until`, [id],
      )).rows[0];
      await db.query(`UPDATE subscriptions SET status = 'cancelled', cancelled_at = now() WHERE tenant_id = $1`, [id]);
      await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'tenant_deleted' WHERE tenant_id = $1 AND revoked_at IS NULL`, [id]);
      await audit(db, { tenantId: id, actorUserId: a.userId, actorKind: 'platform', action: 'platform.tenant_deleted', targetType: 'tenant', targetId: id, ip: a.ip, userAgent: a.userAgent });
      return { retentionUntil: r.retention_until };
    });
    invalidateAuthCache();
    return out;
  });

  app.post('/api/platform/tenants/:id/revoke-sessions', guard, async req => {
    const { id } = parse(idParam, req.params);
    const a = actor(req);
    const n = await withSystem(async db => {
      const r = await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'platform_disconnect' WHERE tenant_id = $1 AND revoked_at IS NULL`, [id]);
      await audit(db, { tenantId: id, actorUserId: a.userId, actorKind: 'platform', action: 'platform.sessions_revoked', targetType: 'tenant', targetId: id, ip: a.ip, userAgent: a.userAgent, metadata: { count: r.rowCount } });
      return r.rowCount;
    });
    invalidateAuthCache();
    return { revoked: n };
  });

  // ============================================================= assinatura e pagamentos
  app.post('/api/platform/tenants/:id/subscription', guard, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      planKey: z.string().min(1).optional(),
      status: z.enum(SUBSCRIPTION_STATUS).optional(),
      trialEndsAt: z.string().datetime().nullable().optional(),
      currentPeriodEnd: z.string().datetime().nullable().optional(),
      cancelAtPeriodEnd: z.boolean().optional(),
      customLimits: limitsSchema.optional(),
      customFeatures: featuresSchema.optional(),
      priceCentsOverride: z.number().int().min(0).nullable().optional(),
    }), req.body);
    await withSystem(db => changeSubscription(db, id, body, actor(req)));
    return { ok: true };
  });

  app.post('/api/platform/tenants/:id/payments', guard, async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      amountCents: z.number().int().min(0),
      status: z.enum(['pending', 'paid', 'failed', 'refunded', 'cancelled']),
      method: z.enum(['manual', 'pix', 'boleto', 'cartao', 'transferencia']).default('manual'),
      reference: z.string().trim().max(120).optional(),
      dueDate: z.string().date().optional(),
      paidAt: z.string().datetime().optional(),
      notes: z.string().trim().max(500).optional(),
      renew: z.boolean().default(true),
    }), req.body);
    const paymentId = await withSystem(db => recordPayment(db, id, body, actor(req)));
    return reply.code(201).send({ id: paymentId });
  });

  // ============================================================= planos
  app.get('/api/platform/plans', guard, async () => withSystem(async db => ({
    plans: (await db.query(
      `SELECT p.*, (SELECT count(*)::int FROM subscriptions s WHERE s.plan_id = p.id AND s.status <> 'cancelled') AS subscribers
         FROM plans p ORDER BY sort_order, price_cents`,
    )).rows,
  })));

  const planBody = z.object({
    key: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/, 'Use letras minúsculas, números, - ou _'),
    name: z.string().trim().min(2).max(60),
    description: z.string().trim().max(500).default(''),
    priceCents: z.number().int().min(0),
    billingInterval: z.enum(['month', 'year']).default('month'),
    trialDays: z.number().int().min(0).max(365).default(0),
    limits: limitsSchema.default({}),
    features: featuresSchema.default({}),
    isPublic: z.boolean().default(true),
    active: z.boolean().default(true),
    sortOrder: z.number().int().default(0),
  });

  app.post('/api/platform/plans', guard, async (req, reply) => {
    const b = parse(planBody, req.body);
    const a = actor(req);
    const r = await withSystem(async db => {
      const exists = (await db.query('SELECT 1 FROM plans WHERE key = $1', [b.key])).rowCount;
      if (exists) throw badRequest('Já existe um plano com este identificador.');
      const row = (await db.query(
        `INSERT INTO plans (key, name, description, price_cents, billing_interval, trial_days, limits, features, is_public, active, sort_order)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [b.key, b.name, b.description, b.priceCents, b.billingInterval, b.trialDays, JSON.stringify(b.limits), JSON.stringify(b.features), b.isPublic, b.active, b.sortOrder],
      )).rows[0];
      await audit(db, { tenantId: null, actorUserId: a.userId, actorKind: 'platform', action: 'platform.plan_created', targetType: 'plan', targetId: row.id, ip: a.ip, userAgent: a.userAgent, metadata: b });
      return row;
    });
    return reply.code(201).send({ id: r.id });
  });

  app.patch('/api/platform/plans/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(patchSchema(planBody.omit({ key: true })), req.body);
    const a = actor(req);
    await withSystem(async db => {
      const r = await db.query(
        `UPDATE plans SET name = COALESCE($2, name), description = COALESCE($3, description), price_cents = COALESCE($4, price_cents),
                billing_interval = COALESCE($5, billing_interval), trial_days = COALESCE($6, trial_days),
                limits = COALESCE($7, limits), features = COALESCE($8, features), is_public = COALESCE($9, is_public),
                active = COALESCE($10, active), sort_order = COALESCE($11, sort_order)
          WHERE id = $1`,
        [id, b.name ?? null, b.description ?? null, b.priceCents ?? null, b.billingInterval ?? null, b.trialDays ?? null,
          b.limits ? JSON.stringify(b.limits) : null, b.features ? JSON.stringify(b.features) : null, b.isPublic ?? null, b.active ?? null, b.sortOrder ?? null],
      );
      if (!r.rowCount) throw notFound('Plano não encontrado.');
      await audit(db, { tenantId: null, actorUserId: a.userId, actorKind: 'platform', action: 'platform.plan_updated', targetType: 'plan', targetId: id, ip: a.ip, userAgent: a.userAgent, metadata: b });
    });
    invalidateAuthCache();
    return { ok: true };
  });

  // ============================================================= auditoria global
  app.get('/api/platform/audit', guard, async req => {
    const q = parse(z.object({
      before: z.coerce.number().int().positive().optional(),
      tenantId: z.string().uuid().optional(),
      action: z.string().max(80).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    }), req.query);
    return withSystem(async db => {
      const rows = (await db.query(
        `SELECT a.id, a.tenant_id, t.name AS tenant_name, a.action, a.actor_kind, a.target_type, a.target_id, a.ip, a.metadata, a.created_at,
                u.email AS actor_email
           FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id LEFT JOIN tenants t ON t.id = a.tenant_id
          WHERE ($1::bigint IS NULL OR a.id < $1) AND ($2::uuid IS NULL OR a.tenant_id = $2) AND ($3::text IS NULL OR a.action LIKE $3 || '%')
          ORDER BY a.id DESC LIMIT $4`,
        [q.before ?? null, q.tenantId ?? null, q.action ?? null, q.limit],
      )).rows;
      return { entries: rows, nextBefore: rows.length === q.limit ? rows[rows.length - 1].id : null };
    });
  });
}
