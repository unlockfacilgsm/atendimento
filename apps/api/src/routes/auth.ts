import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { loginSchema, passwordSchema, signupSchema } from '@plataforma/shared';
import { withSystem } from '../db/pool.js';
import { AppError, unauthorized } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { createTenant } from '../services/tenants.js';
import { effectivePlan } from '../services/limits.js';
import { invalidateAuthCache, loginTenant, refreshSession, revokeByRefresh } from '../services/auth.js';
import { signAccessToken } from '../lib/tokens.js';
import { randomToken, sha256 } from '../lib/crypto.js';
import { config } from '../config.js';
import {
  COOKIE, clearRefreshCookie, clientInfo, parse, requireCsrfHeader, requireTenant, setRefreshCookie, tdb, tenantAuth,
} from '../http/guards.js';

export async function authRoutes(app: FastifyInstance) {
  // Planos que aparecem na tela de cadastro.
  app.get('/api/public/plans', async () => {
    const rows = (await withSystem(db => db.query(
      `SELECT key, name, description, price_cents, currency, billing_interval, trial_days, limits, features
         FROM plans WHERE active AND is_public ORDER BY sort_order, price_cents`,
    ))).rows;
    return { plans: rows.map(p => ({ ...p, priceCents: p.price_cents, billingInterval: p.billing_interval, trialDays: p.trial_days })) };
  });

  app.post('/api/auth/signup', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (req, reply) => {
    const input = parse(signupSchema, req.body);
    const info = clientInfo(req);
    const { tenant, userId } = await withSystem(async db => {
      const created = await createTenant(db, {
        companyName: input.companyName, adminName: input.name, adminEmail: input.email, adminPassword: input.password,
        planKey: input.planKey, publicSignup: true, actor: { userId: null, kind: 'user', ...info },
      });
      return created;
    });
    const result = await loginTenant(input.email, input.password, tenant.id, info);
    if (result.kind !== 'ok') throw new AppError(500, 'signup_login_failed', 'Conta criada, mas o login automático falhou. Entre manualmente.');
    setRefreshCookie(reply, 'tenant', result.refreshToken);
    return reply.code(201).send({ accessToken: result.accessToken, tenantId: tenant.id, userId });
  });

  app.post('/api/auth/login', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const input = parse(loginSchema, req.body);
    const result = await loginTenant(input.email, input.password, input.tenantId, clientInfo(req));
    if (result.kind === 'choose_tenant') return { chooseTenant: true, tenants: result.tenants };
    if (result.kind !== 'ok') throw unauthorized();
    setRefreshCookie(reply, 'tenant', result.refreshToken);
    return { accessToken: result.accessToken, tenantId: result.tenantId, mustChangePassword: result.mustChangePassword };
  });

  app.post('/api/auth/refresh', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    requireCsrfHeader(req);
    const token = req.cookies[COOKIE.tenant.name];
    if (!token) throw unauthorized();
    try {
      const r = await refreshSession(token, 'tenant');
      if (r.refreshToken) setRefreshCookie(reply, 'tenant', r.refreshToken);
      return { accessToken: r.accessToken, tenantId: r.tenantId };
    } catch (err) {
      clearRefreshCookie(reply, 'tenant');
      throw err;
    }
  });

  app.post('/api/auth/logout', async (req, reply) => {
    requireCsrfHeader(req);
    const token = req.cookies[COOKIE.tenant.name];
    if (token) await revokeByRefresh(token);
    invalidateAuthCache();
    clearRefreshCookie(reply, 'tenant');
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: requireTenant() }, async req => {
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const user = (await db.query('SELECT id, email, name, must_change_password FROM users WHERE id = $1', [auth.userId])).rows[0];
      const tenant = (await db.query('SELECT id, name, slug, settings, logo_path, status FROM tenants WHERE id = $1', [auth.tenantId])).rows[0];
      const role = (await db.query(
        'SELECT r.key, r.name FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.user_id = $1', [auth.userId],
      )).rows[0];
      const plan = await effectivePlan(db, auth.tenantId);
      const others = (await withSystem(d => d.query(
        `SELECT count(*)::int AS n FROM memberships m JOIN tenants t ON t.id = m.tenant_id
          WHERE m.user_id = $1 AND m.status = 'active' AND t.deleted_at IS NULL`, [auth.userId],
      ))).rows[0].n;
      return {
        user: { id: user.id, email: user.email, name: user.name, mustChangePassword: user.must_change_password },
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug, settings: tenant.settings, hasLogo: !!tenant.logo_path },
        role, isOwner: auth.isOwner,
        permissions: [...auth.permissions],
        plan: plan && { key: plan.planKey, name: plan.planName, status: plan.status, trialEndsAt: plan.trialEndsAt, currentPeriodEnd: plan.currentPeriodEnd, features: plan.features },
        tenantCount: others,
      };
    });
  });

  app.get('/api/auth/tenants', { preHandler: requireTenant() }, async req => {
    const auth = tenantAuth(req);
    const rows = (await withSystem(db => db.query(
      `SELECT t.id, t.name, t.slug, t.status FROM memberships m JOIN tenants t ON t.id = m.tenant_id
        WHERE m.user_id = $1 AND m.status = 'active' AND t.deleted_at IS NULL ORDER BY t.name`, [auth.userId],
    ))).rows;
    return { tenants: rows, current: auth.tenantId };
  });

  app.post('/api/auth/switch-tenant', { preHandler: requireTenant() }, async (req, reply) => {
    const auth = tenantAuth(req);
    const { tenantId } = parse(z.object({ tenantId: z.string().uuid() }), req.body);
    const info = clientInfo(req);
    const out = await withSystem(async db => {
      const m = (await db.query(
        `SELECT t.status, s.status AS sub_status FROM memberships m JOIN tenants t ON t.id = m.tenant_id
           LEFT JOIN subscriptions s ON s.tenant_id = t.id
          WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' AND t.deleted_at IS NULL`, [auth.userId, tenantId],
      )).rows[0];
      if (!m) throw new AppError(403, 'no_membership', 'Você não tem acesso a esta empresa.');
      if (m.status !== 'active' || !m.sub_status || ['suspended', 'cancelled'].includes(m.sub_status)) {
        throw new AppError(403, 'tenant_suspended', 'O acesso desta empresa está bloqueado.');
      }
      await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'switch_tenant' WHERE id = $1`, [auth.sessionId]);
      const refreshToken = randomToken();
      const s = (await db.query(
        `INSERT INTO sessions (user_id, tenant_id, kind, refresh_hash, ip, user_agent, expires_at)
         VALUES ($1,$2,'tenant',$3,$4,$5, now() + make_interval(days => $6)) RETURNING id`,
        [auth.userId, tenantId, sha256(refreshToken), info.ip, info.userAgent, config.refreshTtlDays],
      )).rows[0];
      await audit(db, { tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'auth.switch_tenant', targetType: 'session', targetId: s.id, ...info });
      return { refreshToken, accessToken: await signAccessToken({ sub: auth.userId, sid: s.id, kind: 'tenant', tid: tenantId }) };
    });
    invalidateAuthCache();
    setRefreshCookie(reply, 'tenant', out.refreshToken);
    return { accessToken: out.accessToken, tenantId };
  });

  // Só a própria pessoa muda o nome (a identidade pode ser compartilhada entre empresas).
  app.patch('/api/auth/profile', { preHandler: requireTenant() }, async req => {
    const auth = tenantAuth(req);
    const { name } = parse(z.object({ name: z.string().trim().min(2).max(120) }), req.body);
    await withSystem(async db => {
      await db.query('UPDATE users SET name = $2 WHERE id = $1', [auth.userId, name]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'auth.profile_updated', ...clientInfo(req) });
    });
    return { ok: true };
  });

  app.post('/api/auth/change-password', { preHandler: requireTenant(), config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async req => {
    const auth = tenantAuth(req);
    const body = parse(z.object({ currentPassword: z.string().min(1).max(200), newPassword: passwordSchema }), req.body);
    const info = clientInfo(req);
    await withSystem(async db => {
      const u = (await db.query('SELECT password_hash FROM users WHERE id = $1 FOR UPDATE', [auth.userId])).rows[0];
      if (!(await verifyPassword(u.password_hash, body.currentPassword))) {
        throw new AppError(400, 'wrong_password', 'A senha atual está incorreta.');
      }
      if (body.currentPassword === body.newPassword) throw new AppError(400, 'same_password', 'A nova senha precisa ser diferente da atual.');
      await db.query('UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1', [auth.userId, await hashPassword(body.newPassword)]);
      // Derruba as outras sessões da pessoa (em todas as empresas); mantém a atual.
      await db.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_changed' WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL`,
        [auth.userId, auth.sessionId],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'auth.password_changed', ...info });
    });
    invalidateAuthCache();
    return { ok: true };
  });
}
