import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { emailSchema, passwordSchema, signupSchema } from '@jarvis/shared';
import { config } from '../config.js';
import { withSystem } from '../db/pool.js';
import { AppError, badRequest } from '../lib/errors.js';
import { hashPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { devOutbox, maskEmail, templates, type EmailMessage } from '../lib/email.js';
import { createTenant } from '../services/tenants.js';
import { completeLoginCode, createSession, invalidateAuthCache, revokeTrustedDevices } from '../services/auth.js';
import {
  checkCode, deliver, invalidCode, issueCode, notify, reissueCode, type Challenge,
} from '../services/email-codes.js';
import { clientInfo, parse, setRefreshCookie } from '../http/guards.js';

// Fluxos de autenticação com código por e-mail:
//  cadastro → código → (só então) cria a empresa e o teste grátis começa (F-05/F-12)
//  login → senha → código (dispositivo novo) → sessão; "confiar neste dispositivo" opcional
//  esqueci a senha → código → nova senha (derruba todas as sessões)
// Respostas neutras: nenhuma rota revela se um e-mail tem conta (F-11).

export const TRUST_COOKIE = { name: 'td', path: '/api/auth' } as const;

export function setTrustCookie(reply: FastifyReply, token: string) {
  reply.setCookie(TRUST_COOKIE.name, token, {
    httpOnly: true, sameSite: 'strict', secure: config.isProd, path: TRUST_COOKIE.path, maxAge: config.trustedDeviceDays * 86400,
  });
}

const codeSchema = z.string().trim().regex(/^\d{6}$/, 'O código tem 6 dígitos.');
const challengeBody = z.object({ challengeId: z.string().uuid(), code: codeSchema });

const publicChallenge = (c: Challenge) => ({
  challengeId: c.challengeId, email: c.emailMasked, expiresInSec: c.expiresInSec, resendInSec: c.resendInSec,
});

const loginUrl = () => `${config.appUrl}/login`;

export async function authEmailRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------------ cadastro
  app.post('/api/auth/signup', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async (req: FastifyRequest, reply) => {
    const input = parse(signupSchema, req.body);
    const info = clientInfo(req);
    const passwordHash = await hashPassword(input.password);
    const mail: { id: string; msg: EmailMessage }[] = [];
    const out = await withSystem(async db => {
      const plan = (await db.query('SELECT 1 FROM plans WHERE key = $1 AND active AND is_public', [input.planKey])).rowCount;
      if (!plan) return { error: badRequest('Plano indisponível.') };
      const existing = (await db.query('SELECT id FROM users WHERE email = $1', [input.email])).rows[0];
      // E-mail já cadastrado: a resposta é igual (neutra); o dono do e-mail recebe um aviso.
      const r = await issueCode(db, {
        purpose: 'signup', email: input.email, decoy: !!existing, info,
        payload: existing ? { existing: true } : { companyName: input.companyName, name: input.name, passwordHash, planKey: input.planKey },
      });
      if ('error' in r) return { error: r.error };
      mail.push({ id: r.challenge.challengeId, msg: { to: input.email, ...(existing ? templates.signupExisting(loginUrl()) : templates.signupCode(r.code, config.codes.ttlMin)) } });
      return { challenge: r.challenge };
    });
    if ('error' in out) throw out.error;
    for (const m of mail) await deliver(m.id, m.msg);
    return reply.code(202).send({ verificationRequired: true, ...publicChallenge(out.challenge) });
  });

  app.post('/api/auth/signup/verify', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const body = parse(challengeBody, req.body);
    const info = clientInfo(req);
    const out = await withSystem(async db => {
      const c = await checkCode(db, body.challengeId, 'signup', body.code);
      if ('error' in c) return { error: c.error };
      const p = c.row.payload;
      if (p.existing || !p.passwordHash) return { error: invalidCode() };
      // Corrida: alguém concluiu outro cadastro com o mesmo e-mail nesse meio-tempo.
      if ((await db.query('SELECT 1 FROM users WHERE email = $1', [c.row.email])).rowCount) {
        return { error: new AppError(409, 'email_taken', 'Este e-mail já tem conta. Entre com ele.') };
      }
      const created = await createTenant(db, {
        companyName: p.companyName, adminName: p.name, adminEmail: c.row.email, adminPassword: '', adminPasswordHash: p.passwordHash,
        emailVerified: true, planKey: p.planKey, publicSignup: true, actor: { userId: null, kind: 'user', ...info },
      });
      const s = await createSession(db, created.userId, created.tenant.id, info);
      await audit(db, { tenantId: created.tenant.id, actorUserId: created.userId, actorKind: 'user', action: 'auth.signup_verified', targetType: 'session', targetId: s.sessionId, ...info });
      return { s, tenantId: created.tenant.id as string, userId: created.userId };
    });
    if ('error' in out) throw out.error;
    setRefreshCookie(reply, 'tenant', out.s.refreshToken);
    return reply.code(201).send({ accessToken: out.s.accessToken, tenantId: out.tenantId, userId: out.userId });
  });

  // ------------------------------------------------------------------ login: 2ª etapa
  app.post('/api/auth/login/verify', { config: { rateLimit: { max: 30, timeWindow: '15 minutes' } } }, async (req, reply) => {
    const body = parse(challengeBody.extend({ trustDevice: z.boolean().default(false) }), req.body);
    const r = await completeLoginCode(body.challengeId, body.code, body.trustDevice, clientInfo(req));
    if (r.kind !== 'ok') throw invalidCode();
    setRefreshCookie(reply, 'tenant', r.refreshToken);
    if (r.trustToken) setTrustCookie(reply, r.trustToken);
    return { accessToken: r.accessToken, tenantId: r.tenantId, mustChangePassword: r.mustChangePassword };
  });

  // ------------------------------------------------------------------ reenviar código
  app.post('/api/auth/code/resend', { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } }, async req => {
    const { challengeId } = parse(z.object({ challengeId: z.string().uuid() }), req.body);
    const info = clientInfo(req);
    const mail: { id: string; msg: EmailMessage }[] = [];
    const out = await withSystem(async db => {
      const r = await reissueCode(db, challengeId, info);
      if (!r) return { error: invalidCode() };
      if ('error' in r) return { error: r.error };
      const p = r.row.payload ?? {};
      let msg: EmailMessage | null = null;
      if (r.row.purpose === 'signup') msg = { to: r.row.email, ...(p.existing ? templates.signupExisting(loginUrl()) : templates.signupCode(r.code, config.codes.ttlMin)) };
      else if (r.row.purpose === 'invite') msg = { to: r.row.email, ...templates.inviteCode(r.code, config.codes.ttlMin, p.company) };
      else if (r.row.purpose === 'reset') msg = p.decoy ? null : { to: r.row.email, ...templates.resetCode(r.code, config.codes.ttlMin) };
      else {
        const t = (await db.query('SELECT name FROM tenants WHERE id = $1', [p.tenantId])).rows[0];
        msg = { to: r.row.email, ...templates.loginCode(r.code, config.codes.ttlMin, t?.name ?? config.appName, info.ip) };
      }
      if (msg) mail.push({ id: r.challenge.challengeId, msg });
      return { challenge: r.challenge };
    });
    if ('error' in out) throw out.error;
    for (const m of mail) await deliver(m.id, m.msg);
    return publicChallenge(out.challenge);
  });

  // ------------------------------------------------------------------ recuperação de senha
  app.post('/api/auth/password/forgot', { config: { rateLimit: { max: 10, timeWindow: '1 hour' } } }, async req => {
    const { email } = parse(z.object({ email: emailSchema }), req.body);
    const info = clientInfo(req);
    const mail: { id: string; msg: EmailMessage }[] = [];
    const out = await withSystem(async db => {
      const user = (await db.query('SELECT id, disabled FROM users WHERE email = $1', [email])).rows[0];
      const real = !!user && !user.disabled;
      const r = await issueCode(db, { purpose: 'reset', email, userId: real ? user.id : null, decoy: !real, info });
      if ('error' in r) return { error: r.error };
      if (real) {
        mail.push({ id: r.challenge.challengeId, msg: { to: email, ...templates.resetCode(r.code, config.codes.ttlMin) } });
        await audit(db, { tenantId: null, actorUserId: user.id, actorKind: 'user', action: 'auth.password_reset_requested', ...info });
      }
      return { challenge: r.challenge };
    });
    if ('error' in out) throw out.error;
    // Falha de envio aqui não muda a resposta (seria um jeito de descobrir quais e-mails existem).
    for (const m of mail) await deliver(m.id, m.msg, { silent: true });
    return { ok: true, ...publicChallenge(out.challenge) };
  });

  app.post('/api/auth/password/reset', { config: { rateLimit: { max: 20, timeWindow: '15 minutes' } } }, async req => {
    const body = parse(challengeBody.extend({ newPassword: passwordSchema }), req.body);
    const info = clientInfo(req);
    const newHash = await hashPassword(body.newPassword);
    const out = await withSystem(async db => {
      const c = await checkCode(db, body.challengeId, 'reset', body.code);
      if ('error' in c) return { error: c.error };
      if (!c.row.user_id) return { error: invalidCode() };
      const u = (await db.query('SELECT id, email, disabled FROM users WHERE id = $1 FOR UPDATE', [c.row.user_id])).rows[0];
      if (!u || u.disabled) return { error: invalidCode() };
      await db.query(
        `UPDATE users SET password_hash = $2, must_change_password = false, failed_logins = 0, locked_until = NULL,
                email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1`, [u.id, newHash],
      );
      await db.query('DELETE FROM auth_failures WHERE email = $1', [u.email]);
      // Senha nova: todas as sessões abertas e dispositivos confiáveis deixam de valer.
      const revoked = await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'password_reset' WHERE user_id = $1 AND revoked_at IS NULL`, [u.id]);
      await revokeTrustedDevices(db, u.id);
      await db.query(`UPDATE email_codes SET consumed_at = now(), consumed_reason = 'password_reset' WHERE user_id = $1 AND consumed_at IS NULL`, [u.id]);
      await audit(db, { tenantId: null, actorUserId: u.id, actorKind: 'user', action: 'auth.password_reset', ...info, metadata: { sessionsRevoked: revoked.rowCount } });
      return { email: u.email as string };
    });
    if ('error' in out) throw out.error;
    invalidateAuthCache();
    notify({ to: out.email, ...templates.passwordChanged(new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }), info.ip) });
    return { ok: true };
  });

  // ------------------------------------------------------------------ caixa de saída (só dev/testes)
  if (!config.isProd) {
    app.get('/api/dev/emails', async (req, reply) => {
      const ip = req.ip ?? '';
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) return reply.code(404).send({ error: 'not_found', message: 'Não encontrado.' });
      const { to } = parse(z.object({ to: z.string().optional() }), req.query);
      const list = devOutbox().filter(m => !to || m.to.toLowerCase() === to.toLowerCase()).slice(0, 50);
      return { driver: config.email.driver, emails: list.map(m => ({ ...m, toMasked: maskEmail(m.to) })) };
    });
  }
}
