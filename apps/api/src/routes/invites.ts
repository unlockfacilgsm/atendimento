import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ALL_PERMISSIONS, emailSchema, passwordSchema, type Permission } from '@jarvis/shared';
import { config } from '../config.js';
import { withSystem } from '../db/pool.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { sendEmail, templates } from '../lib/email.js';
import { assertLimit } from '../services/limits.js';
import { assertTenantUsable, createSession, invalidateAuthCache } from '../services/auth.js';
import { checkCode, deliver, invalidCode, issueCode } from '../services/email-codes.js';
import { assertCanGrantRole } from '../services/team-guard.js';
import { clientInfo, parse, requireTenant, setRefreshCookie, tdb } from '../http/guards.js';

// Convites de funcionários: o administrador convida por e-mail; a pessoa abre o link,
// cria a própria senha, confirma o código enviado ao e-mail e entra. Papel e permissões ficam no convite (servidor) — quem
// aceita não escolhe nada além de nome e senha (sem auto-escalonamento).

const permList = z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).max(ALL_PERMISSIONS.length);
const idParam = z.object({ id: z.string().uuid() });
const tokenParam = z.object({ token: z.string().min(20).max(100) });
const inviteUrl = (token: string) => `${config.appUrl}/convite/${token}`;

async function sendInvite(to: string, company: string, inviter: string, role: string, token: string): Promise<boolean> {
  try {
    await sendEmail({ to, ...templates.invite(company, inviter, role, inviteUrl(token), config.inviteTtlDays) });
    return true;
  } catch (err) {
    console.error(`[e-mail] convite não enviado: ${(err as Error).message}`);
    return false;
  }
}

export async function inviteRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireTenant('team.manage') };

  app.get('/api/team/invites', guard, async req => tdb(req, async db => {
    const rows = (await db.query(
      `SELECT i.id, i.email, i.name, i.created_at, i.expires_at, i.accepted_at, i.revoked_at, i.last_sent_at, i.send_count,
              r.name AS role_name, u.name AS invited_by_name,
              CASE WHEN i.accepted_at IS NOT NULL THEN 'accepted' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                   WHEN i.expires_at < now() THEN 'expired' ELSE 'pending' END AS status
         FROM invites i JOIN roles r ON r.id = i.role_id LEFT JOIN users u ON u.id = i.invited_by
        WHERE i.created_at > now() - interval '30 days'
        ORDER BY i.created_at DESC LIMIT 100`,
    )).rows;
    return { invites: rows };
  }));

  app.post('/api/team/invites', guard, async (req, reply) => {
    const body = parse(z.object({
      email: emailSchema, name: z.string().trim().min(2).max(120).optional(), roleId: z.string().uuid(), extraPermissions: permList.default([]),
    }), req.body);
    const info = clientInfo(req);
    const token = randomToken();
    const out = await tdb(req, async (db, auth) => {
      const role = (await db.query('SELECT id, key, name, permissions FROM roles WHERE id = $1', [body.roleId])).rows[0];
      if (!role) throw badRequest('Papel inválido.');
      await assertCanGrantRole(db, auth, info, role, body.extraPermissions, null, 'invite_create');
      const member = (await db.query(
        `SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [body.email],
      )).rowCount;
      if (member) throw conflict('Esta pessoa já faz parte da equipe.');
      // Convite aberto para o mesmo e-mail é substituído (o link antigo deixa de valer).
      await db.query(`UPDATE invites SET revoked_at = now() WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL`, [body.email]);
      const open = (await db.query(`SELECT count(*)::int AS n FROM invites WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()`)).rows[0].n;
      await assertLimit(db, auth.tenantId, 'users', 1 + open);
      const inv = (await db.query(
        `INSERT INTO invites (tenant_id, email, name, role_id, extra_permissions, token_hash, invited_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(days => $8)) RETURNING id`,
        [auth.tenantId, body.email, body.name ?? null, role.id, body.extraPermissions, sha256(token), auth.userId, config.inviteTtlDays],
      )).rows[0];
      const ctx = (await db.query(
        `SELECT t.name AS company, u.name AS inviter FROM tenants t, users u WHERE t.id = $1 AND u.id = $2`, [auth.tenantId, auth.userId],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.invite_created', targetType: 'invite', targetId: inv.id, ...info, metadata: { email: body.email, role: role.key } });
      return { id: inv.id as string, company: ctx.company as string, inviter: ctx.inviter as string, roleName: role.name as string };
    });
    const emailSent = await sendInvite(body.email, out.company, out.inviter, out.roleName, token);
    // O link também volta para quem convidou (pode enviar por outro canal se o e-mail falhar).
    return reply.code(201).send({ id: out.id, emailSent, inviteUrl: inviteUrl(token), expiresInDays: config.inviteTtlDays });
  });

  app.post('/api/team/invites/:id/resend', guard, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    const token = randomToken();
    const out = await tdb(req, async (db, auth) => {
      const inv = (await db.query(
        `SELECT i.*, r.name AS role_name, r.key AS role_key, r.permissions, extract(epoch FROM now() - i.last_sent_at)::int AS age
           FROM invites i JOIN roles r ON r.id = i.role_id WHERE i.id = $1 FOR UPDATE OF i`, [id],
      )).rows[0];
      if (!inv || inv.accepted_at || inv.revoked_at) throw notFound('Convite não encontrado.');
      await assertCanGrantRole(db, auth, info, { id: inv.role_id, key: inv.role_key, permissions: inv.permissions }, inv.extra_permissions, id, 'invite_resend');
      if (inv.age < config.codes.resendCooldownSec) throw new AppError(429, 'invite_cooldown', `Aguarde ${config.codes.resendCooldownSec - inv.age} s para reenviar.`);
      if (inv.send_count >= 5) throw new AppError(429, 'invite_limit', 'Este convite já foi reenviado muitas vezes. Cancele e crie outro.');
      await db.query(
        `UPDATE invites SET token_hash = $2, send_count = send_count + 1, last_sent_at = now(), expires_at = now() + make_interval(days => $3) WHERE id = $1`,
        [id, sha256(token), config.inviteTtlDays],
      );
      const ctx = (await db.query(`SELECT t.name AS company, u.name AS inviter FROM tenants t, users u WHERE t.id = $1 AND u.id = $2`, [auth.tenantId, auth.userId])).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.invite_resent', targetType: 'invite', targetId: id, ...info });
      return { email: inv.email as string, company: ctx.company as string, inviter: ctx.inviter as string, roleName: inv.role_name as string };
    });
    const emailSent = await sendInvite(out.email, out.company, out.inviter, out.roleName, token);
    return { ok: true, emailSent, inviteUrl: inviteUrl(token) };
  });

  app.delete('/api/team/invites/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      const r = await db.query(`UPDATE invites SET revoked_at = now() WHERE id = $1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id`, [id]);
      if (!r.rowCount) throw notFound('Convite não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.invite_revoked', targetType: 'invite', targetId: id, ...info });
      return { ok: true };
    });
  });

  // ------------------------------------------------------------------ lado de quem foi convidado (público)
  const loadOpen = async (db: Parameters<Parameters<typeof withSystem>[0]>[0], tokenHash: string, lock = false) => (await db.query(
    `SELECT i.*, t.name AS company, t.status AS tenant_status, s.status AS sub_status, r.name AS role_name,
            (SELECT u.id FROM users u WHERE u.email = i.email) AS existing_user_id
       FROM invites i JOIN tenants t ON t.id = i.tenant_id JOIN roles r ON r.id = i.role_id
       LEFT JOIN subscriptions s ON s.tenant_id = i.tenant_id
      WHERE i.token_hash = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > now() AND t.deleted_at IS NULL
      ${lock ? 'FOR UPDATE OF i' : ''}`, [tokenHash],
  )).rows[0];
  const invalidInvite = () => new AppError(404, 'invite_invalid', 'Este convite não é válido. Ele pode ter expirado, sido cancelado ou já usado. Peça um novo convite.');

  app.get('/api/auth/invites/:token', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async req => {
    const { token } = parse(tokenParam, req.params);
    const inv = await withSystem(db => loadOpen(db, sha256(token)));
    if (!inv) throw invalidInvite();
    return { company: inv.company, role: inv.role_name, email: inv.email, name: inv.name, accountExists: !!inv.existing_user_id, expiresAt: inv.expires_at };
  });

  // 1ª etapa: valida o convite e a senha e envia o código. Nada é criado ainda: o link pode ter
  // sido copiado ou encaminhado, então só ele não prova que a pessoa é dona do e-mail.
  app.post('/api/auth/invites/accept', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const body = parse(z.object({ token: z.string().min(20).max(100), name: z.string().trim().min(2).max(120).optional(), password: z.string().min(1).max(200) }), req.body);
    const info = clientInfo(req);
    const out = await withSystem(async db => {
      const inv = await loadOpen(db, sha256(body.token), true);
      if (!inv) return { error: invalidInvite() };
      try { assertTenantUsable({ status: inv.tenant_status, sub_status: inv.sub_status }); } catch (err) { return { error: err as AppError }; }
      const payload: Record<string, unknown> = { tokenHash: inv.token_hash, company: inv.company };
      if (inv.existing_user_id) {
        // Conta já existe (outra empresa): prova que é a dona dela com a senha atual.
        const u = (await db.query('SELECT password_hash, disabled FROM users WHERE id = $1', [inv.existing_user_id])).rows[0];
        if (u.disabled || !(await verifyPassword(u.password_hash, body.password))) {
          return { error: new AppError(401, 'invalid_credentials', 'Senha incorreta. Use a senha que você já usa para entrar.') };
        }
        if ((await db.query('SELECT 1 FROM memberships WHERE user_id = $1 AND tenant_id = $2', [inv.existing_user_id, inv.tenant_id])).rowCount) {
          return { error: conflict('Você já faz parte desta equipe. Entre normalmente.') };
        }
      } else {
        const pw = passwordSchema.safeParse(body.password);
        if (!pw.success) return { error: badRequest(pw.error.issues[0]?.message ?? 'Senha inválida.') };
        payload.name = body.name ?? inv.name;
        if (!payload.name) return { error: badRequest('Informe seu nome.') };
        payload.passwordHash = await hashPassword(body.password);
      }
      const r = await issueCode(db, { purpose: 'invite', email: inv.email, userId: inv.existing_user_id, payload, info });
      if ('error' in r) return { error: r.error };
      return { challenge: r.challenge, msg: { to: inv.email as string, ...templates.inviteCode(r.code, config.codes.ttlMin, inv.company) } };
    });
    if ('error' in out) throw out.error;
    const c = out.challenge;
    await deliver(c.challengeId, out.msg);
    return reply.code(202).send({ verificationRequired: true, challengeId: c.challengeId, email: c.emailMasked, expiresInSec: c.expiresInSec, resendInSec: c.resendInSec });
  });

  // 2ª etapa: código certo → cria o acesso com o papel do convite.
  app.post('/api/auth/invites/accept/verify', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const body = parse(z.object({ challengeId: z.string().uuid(), code: z.string().trim().regex(/^\d{6}$/, 'Digite os 6 números do código.') }), req.body);
    const info = clientInfo(req);
    const out = await withSystem(async db => {
      const c = await checkCode(db, body.challengeId, 'invite', body.code);
      if ('error' in c) return { error: c.error };
      const p = c.row.payload;
      // O convite pode ter sido cancelado, reenviado ou usado depois do pedido do código.
      const inv = await loadOpen(db, p.tokenHash, true);
      if (!inv) return { error: invalidInvite() };
      try { assertTenantUsable({ status: inv.tenant_status, sub_status: inv.sub_status }); } catch (err) { return { error: err as AppError }; }
      let userId = c.row.user_id;
      if (userId) {
        const u = (await db.query('SELECT disabled FROM users WHERE id = $1', [userId])).rows[0];
        if (!u || u.disabled) return { error: invalidCode() };
        if ((await db.query('SELECT 1 FROM memberships WHERE user_id = $1 AND tenant_id = $2', [userId, inv.tenant_id])).rowCount) {
          return { error: conflict('Você já faz parte desta equipe. Entre normalmente.') };
        }
      } else if (inv.existing_user_id) {
        return { error: conflict('Este e-mail já tem conta. Abra o convite de novo e use a senha dela.') };
      }
      await assertLimit(db, inv.tenant_id, 'users');
      userId ??= (await db.query(
        `INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id`, [inv.email, p.name, p.passwordHash],
      )).rows[0].id as string;
      await db.query(
        `INSERT INTO memberships (tenant_id, user_id, role_id, extra_permissions) VALUES ($1,$2,$3,$4)`,
        [inv.tenant_id, userId, inv.role_id, inv.extra_permissions],
      );
      await db.query(`UPDATE invites SET accepted_at = now(), accepted_user_id = $2 WHERE id = $1`, [inv.id, userId]);
      await db.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), last_login_at = now() WHERE id = $1', [userId]);
      const s = await createSession(db, userId, inv.tenant_id, info);
      await audit(db, { tenantId: inv.tenant_id, actorUserId: userId, actorKind: 'user', action: 'team.invite_accepted', targetType: 'invite', targetId: inv.id, ...info, metadata: { existingAccount: !!inv.existing_user_id } });
      return { s, tenantId: inv.tenant_id as string };
    });
    if ('error' in out) throw out.error;
    invalidateAuthCache();
    setRefreshCookie(reply, 'tenant', out.s.refreshToken);
    return reply.code(201).send({ accessToken: out.s.accessToken, tenantId: out.tenantId });
  });
}
