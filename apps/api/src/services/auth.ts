import { authenticator } from 'otplib';
import { isPermission, type Permission } from '@plataforma/shared';
import { authFlags, config } from '../config.js';
import { templates, type EmailMessage } from '../lib/email.js';
import { checkCode, deliver, issueCode, notify, type Challenge } from './email-codes.js';
import { withSystem, type Db } from '../db/pool.js';
import { AppError, unauthorized } from '../lib/errors.js';
import { burnPasswordCheck, decryptSecret, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { signAccessToken, type AccessClaims } from '../lib/tokens.js';
import { audit } from '../lib/audit.js';

export interface ClientInfo { ip: string | null; userAgent: string | null }

const BLOCKED_SUB = new Set(['suspended', 'cancelled']);
const REFRESH_GRACE_MS = 20_000;

export interface TenantChoice { id: string; name: string; slug: string; status: string }

export type LoginResult =
  | { kind: 'ok'; accessToken: string; refreshToken: string; tenantId: string | null; mustChangePassword: boolean; trustToken?: string }
  | { kind: 'choose_tenant'; tenants: TenantChoice[] }
  | { kind: 'code_required'; challenge: Challenge }
  | { kind: 'totp_required' };

function invalidCredentials() {
  return new AppError(401, 'invalid_credentials', 'E-mail ou senha incorretos.');
}
const tooManyAttempts = () => new AppError(429, 'account_locked', 'Muitas tentativas. Tente novamente em alguns minutos.');

/**
 * Registra uma tentativa errada (senha ou código 2FA). F-11: o bloqueio rápido vale para
 * e-mail + IP (um atacante não tranca a conta da vítima de outra rede); um limite bem mais
 * alto por conta inteira segura ataques distribuídos e avisa a pessoa por e-mail.
 */
async function recordFailure(db: Db, email: string, userId: string | null, info: ClientInfo, notes: EmailMessage[]) {
  await db.query('INSERT INTO auth_failures (email, ip) VALUES ($1, $2)', [email, info.ip]);
  if (!userId) return;
  const total = (await db.query(
    `SELECT count(*)::int AS n FROM auth_failures WHERE email = $1 AND created_at > now() - make_interval(mins => $2)`, [email, config.lockMinutes],
  )).rows[0].n;
  const lock = total >= config.lockAccountFails;
  await db.query(
    `UPDATE users SET failed_logins = failed_logins + 1 ${lock ? `, locked_until = now() + make_interval(mins => ${config.lockMinutes})` : ''} WHERE id = $1`, [userId],
  );
  await audit(db, { tenantId: null, actorUserId: userId, actorKind: 'user', action: lock ? 'auth.locked' : 'auth.failed', ip: info.ip, userAgent: info.userAgent });
  if (lock) notes.push({ to: email, ...templates.accountLocked(config.lockMinutes) });
}

async function ipLocked(db: Db, email: string, ip: string | null): Promise<boolean> {
  const n = (await db.query(
    `SELECT count(*)::int AS n FROM auth_failures WHERE email = $1 AND ip IS NOT DISTINCT FROM $2 AND created_at > now() - make_interval(mins => $3)`,
    [email, ip, config.lockMinutes],
  )).rows[0].n;
  return n >= config.lockPerIpFails;
}

/** Confere senha e bloqueio. Registra a tentativa errada mesmo quando a resposta é erro. */
async function checkPassword(db: Db, email: string, password: string, info: ClientInfo, notes: EmailMessage[]) {
  email = email.toLowerCase();
  if (await ipLocked(db, email, info.ip)) { await burnPasswordCheck(password); return { error: tooManyAttempts() }; }
  const user = (await db.query('SELECT * FROM users WHERE email = $1 FOR UPDATE', [email])).rows[0];
  if (!user) { await burnPasswordCheck(password); await recordFailure(db, email, null, info, notes); return { error: invalidCredentials() }; }
  if (user.locked_until && new Date(user.locked_until) > new Date()) {
    await burnPasswordCheck(password);
    return { error: tooManyAttempts() };
  }
  if (!(await verifyPassword(user.password_hash, password))) {
    await recordFailure(db, email, user.id, info, notes);
    return { error: invalidCredentials() };
  }
  if (user.disabled) return { error: new AppError(403, 'user_disabled', 'Este acesso foi desativado.') };
  return { user };
}

async function clearFailures(db: Db, userId: string, email: string, ip: string | null) {
  await db.query('UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = now() WHERE id = $1', [userId]);
  await db.query('DELETE FROM auth_failures WHERE email = $1 AND ip IS NOT DISTINCT FROM $2', [email.toLowerCase(), ip]);
}

export async function createSession(db: Db, userId: string, tenantId: string | null, info: ClientInfo) {
  const refreshToken = randomToken();
  const kind = tenantId ? 'tenant' : 'platform';
  const s = (await db.query(
    `INSERT INTO sessions (user_id, tenant_id, kind, refresh_hash, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, now() + make_interval(days => $7)) RETURNING id`,
    [userId, tenantId, kind, sha256(refreshToken), info.ip, info.userAgent?.slice(0, 300) ?? null, config.refreshTtlDays],
  )).rows[0];
  const accessToken = await signAccessToken({ sub: userId, sid: s.id, kind, tid: tenantId ?? undefined });
  return { accessToken, refreshToken, sessionId: s.id as string };
}

async function activeMemberships(db: Db, userId: string) {
  return (await db.query(
    `SELECT m.tenant_id, t.name, t.slug, t.status, s.status AS sub_status
       FROM memberships m
       JOIN tenants t ON t.id = m.tenant_id
       LEFT JOIN subscriptions s ON s.tenant_id = t.id
      WHERE m.user_id = $1 AND m.status = 'active' AND t.deleted_at IS NULL
      ORDER BY t.name`, [userId],
  )).rows;
}

export function assertTenantUsable(t: { status: string; sub_status: string | null }) {
  if (t.status === 'suspended') throw new AppError(403, 'tenant_suspended', 'O acesso desta empresa está suspenso. Fale com o suporte.');
  if (t.status !== 'active') throw new AppError(403, 'tenant_inactive', 'Esta empresa não está mais ativa.');
  if (!t.sub_status || BLOCKED_SUB.has(t.sub_status)) {
    throw new AppError(403, 'subscription_blocked', 'A assinatura desta empresa está bloqueada. Regularize o pagamento para continuar.');
  }
}

// ------------------------------------------------------------------ dispositivo confiável
async function isTrustedDevice(db: Db, userId: string, token: string | undefined): Promise<boolean> {
  if (!token || config.trustedDeviceDays === 0) return false;
  const r = await db.query(
    `UPDATE trusted_devices SET last_used_at = now() WHERE token_hash = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
    [sha256(token), userId],
  );
  return !!r.rowCount;
}

async function createTrustedDevice(db: Db, userId: string, info: ClientInfo): Promise<string> {
  const token = randomToken();
  await db.query(
    `INSERT INTO trusted_devices (user_id, token_hash, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`,
    [userId, sha256(token), info.ip, info.userAgent?.slice(0, 300) ?? null, config.trustedDeviceDays],
  );
  return token;
}

export async function revokeTrustedDevices(db: Db, userId: string): Promise<void> {
  await db.query('UPDATE trusted_devices SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
}

function sendNotes(notes: EmailMessage[]) { for (const n of notes) notify(n); }

export async function loginTenant(email: string, password: string, tenantId: string | undefined, info: ClientInfo, trustToken?: string): Promise<LoginResult> {
  const notes: EmailMessage[] = [];
  const mail: { id: string; msg: EmailMessage }[] = [];
  const outcome = await withSystem(async db => {
    const { user, error } = await checkPassword(db, email, password, info, notes);
    if (error) return { error };
    const list = await activeMemberships(db, user.id);
    if (!list.length) return { error: new AppError(403, 'no_membership', 'Seu acesso não está ativo em nenhuma empresa.') };
    const chosen = tenantId ? list.find(t => t.tenant_id === tenantId) : list.length === 1 ? list[0] : null;
    if (tenantId && !chosen) return { error: new AppError(403, 'no_membership', 'Você não tem acesso a esta empresa.') };
    if (!chosen) {
      return { result: { kind: 'choose_tenant', tenants: list.map(t => ({ id: t.tenant_id, name: t.name, slug: t.slug, status: t.status })) } as LoginResult };
    }
    try { assertTenantUsable(chosen); } catch (err) { return { error: err as AppError }; }
    await clearFailures(db, user.id, user.email, info.ip);
    // Senha certa: em dispositivo novo, pede o código enviado por e-mail.
    if (authFlags.loginEmailCode && !(await isTrustedDevice(db, user.id, trustToken))) {
      const r = await issueCode(db, { purpose: 'login', email: user.email, userId: user.id, payload: { tenantId: chosen.tenant_id }, info });
      if ('error' in r) return { error: r.error };
      mail.push({ id: r.challenge.challengeId, msg: { to: user.email, ...templates.loginCode(r.code, config.codes.ttlMin, chosen.name, info.ip) } });
      await audit(db, { tenantId: chosen.tenant_id, actorUserId: user.id, actorKind: 'user', action: 'auth.login_code_sent', ip: info.ip, userAgent: info.userAgent });
      return { result: { kind: 'code_required', challenge: r.challenge } as LoginResult };
    }
    const s = await createSession(db, user.id, chosen.tenant_id, info);
    await audit(db, { tenantId: chosen.tenant_id, actorUserId: user.id, actorKind: 'user', action: 'auth.login', targetType: 'session', targetId: s.sessionId, ip: info.ip, userAgent: info.userAgent, metadata: { trustedDevice: authFlags.loginEmailCode } });
    return { result: { kind: 'ok', accessToken: s.accessToken, refreshToken: s.refreshToken, tenantId: chosen.tenant_id, mustChangePassword: user.must_change_password } as LoginResult };
  });
  sendNotes(notes);
  if ('error' in outcome && outcome.error) throw outcome.error;
  for (const m of mail) await deliver(m.id, m.msg);
  return outcome.result!;
}

/** 2ª etapa do login: código do e-mail. Opcionalmente marca o dispositivo como confiável. */
export async function completeLoginCode(challengeId: string, code: string, trust: boolean, info: ClientInfo): Promise<LoginResult> {
  const outcome = await withSystem(async db => {
    const c = await checkCode(db, challengeId, 'login', code);
    if ('error' in c) return { error: c.error };
    const userId = c.row.user_id!;
    const tenantId = c.row.payload.tenantId as string;
    const user = (await db.query('SELECT * FROM users WHERE id = $1', [userId])).rows[0];
    if (!user || user.disabled) return { error: new AppError(403, 'user_disabled', 'Este acesso foi desativado.') };
    const chosen = (await activeMemberships(db, userId)).find(t => t.tenant_id === tenantId);
    if (!chosen) return { error: new AppError(403, 'no_membership', 'Seu acesso não está ativo nesta empresa.') };
    try { assertTenantUsable(chosen); } catch (err) { return { error: err as AppError }; }
    await db.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [userId]);
    const s = await createSession(db, userId, tenantId, info);
    const trustToken = trust && config.trustedDeviceDays > 0 ? await createTrustedDevice(db, userId, info) : undefined;
    await audit(db, { tenantId, actorUserId: userId, actorKind: 'user', action: 'auth.login', targetType: 'session', targetId: s.sessionId, ip: info.ip, userAgent: info.userAgent, metadata: { emailCode: true, trustedDevice: !!trustToken } });
    return { result: { kind: 'ok', accessToken: s.accessToken, refreshToken: s.refreshToken, tenantId, mustChangePassword: user.must_change_password, trustToken } as LoginResult };
  });
  if ('error' in outcome && outcome.error) throw outcome.error;
  return outcome.result!;
}

export async function loginPlatform(email: string, password: string, totp: string | undefined, info: ClientInfo): Promise<LoginResult> {
  const notes: EmailMessage[] = [];
  const outcome = await withSystem(async db => {
    const { user, error } = await checkPassword(db, email, password, info, notes);
    if (error) return { error };
    const admin = (await db.query('SELECT * FROM platform_admins WHERE user_id = $1 FOR UPDATE', [user.id])).rows[0];
    if (!admin) {
      await audit(db, { tenantId: null, actorUserId: user.id, actorKind: 'platform', action: 'platform.auth.denied', ip: info.ip, userAgent: info.userAgent });
      return { error: invalidCredentials() };
    }
    if (admin.totp_enabled) {
      if (!totp) return { result: { kind: 'totp_required' } as LoginResult };
      const secret = decryptSecret(admin.totp_secret_enc, `totp:${user.id}`);
      // F-08: código errado conta como tentativa falha; o mesmo código não vale duas vezes.
      const delta = /^\d{6}$/.test(totp) ? authenticator.checkDelta(totp, secret) : null;
      const step = delta === null ? null : Math.floor(Date.now() / 1000 / (authenticator.options.step ?? 30)) + delta;
      if (step === null || (admin.totp_last_step !== null && step <= Number(admin.totp_last_step))) {
        await recordFailure(db, user.email, user.id, info, notes);
        await audit(db, { tenantId: null, actorUserId: user.id, actorKind: 'platform', action: step === null ? 'platform.auth.totp_failed' : 'platform.auth.totp_replay', ip: info.ip, userAgent: info.userAgent });
        return { error: new AppError(401, 'invalid_totp', 'Código de verificação incorreto.') };
      }
      await db.query('UPDATE platform_admins SET totp_last_step = $2 WHERE user_id = $1', [user.id, step]);
    }
    await clearFailures(db, user.id, user.email, info.ip);
    const s = await createSession(db, user.id, null, info);
    await audit(db, { tenantId: null, actorUserId: user.id, actorKind: 'platform', action: 'platform.auth.login', targetType: 'session', targetId: s.sessionId, ip: info.ip, userAgent: info.userAgent });
    return { result: { kind: 'ok', accessToken: s.accessToken, refreshToken: s.refreshToken, tenantId: null, mustChangePassword: user.must_change_password } as LoginResult };
  });
  sendNotes(notes);
  if ('error' in outcome && outcome.error) throw outcome.error;
  return outcome.result!;
}

/** Troca o refresh token por um novo (rotação) e emite novo access token. */
export async function refreshSession(refreshToken: string, kind: 'tenant' | 'platform') {
  const h = sha256(refreshToken);
  const out = await withSystem(async db => {
    const s = (await db.query(
      `SELECT s.*, u.disabled FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE (s.refresh_hash = $1 OR s.prev_refresh_hash = $1) AND s.kind = $2 FOR UPDATE OF s`, [h, kind],
    )).rows[0];
    if (!s || s.revoked_at || new Date(s.expires_at) < new Date() || s.disabled) throw unauthorized();
    const viaPrevious = s.prev_refresh_hash === h && s.refresh_hash !== h;
    if (viaPrevious && (!s.rotated_at || Date.now() - new Date(s.rotated_at).getTime() > REFRESH_GRACE_MS)) {
      // Token antigo reapresentado depois da janela: possível roubo. Derruba a sessão.
      // Não lançar erro aqui: o ROLLBACK desfaria a revogação. Retorna e lança fora.
      await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'refresh_reuse' WHERE id = $1`, [s.id]);
      await audit(db, { tenantId: s.tenant_id, actorUserId: s.user_id, actorKind: 'system', action: 'auth.refresh_reuse_detected', targetType: 'session', targetId: s.id });
      return null;
    }
    if (kind === 'tenant') {
      const m = (await db.query(
        `SELECT t.status, sub.status AS sub_status FROM memberships m JOIN tenants t ON t.id = m.tenant_id
           LEFT JOIN subscriptions sub ON sub.tenant_id = t.id
          WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' AND t.deleted_at IS NULL`, [s.user_id, s.tenant_id],
      )).rows[0];
      if (!m) throw unauthorized();
      assertTenantUsable(m);
    } else {
      const a = (await db.query('SELECT 1 FROM platform_admins WHERE user_id = $1', [s.user_id])).rowCount;
      if (!a) throw unauthorized();
    }
    // Dentro da janela de tolerância (outra aba acabou de renovar), não devolvemos
    // refresh novo: o navegador já tem o cookie atualizado e não pode ser sobrescrito.
    let newRefresh: string | null = null;
    if (!viaPrevious) {
      newRefresh = randomToken();
      await db.query(
        `UPDATE sessions SET prev_refresh_hash = refresh_hash, refresh_hash = $2, rotated_at = now(), last_used_at = now() WHERE id = $1`,
        [s.id, sha256(newRefresh)],
      );
    }
    const accessToken = await signAccessToken({ sub: s.user_id, sid: s.id, kind, tid: s.tenant_id ?? undefined });
    return { accessToken, refreshToken: newRefresh, tenantId: s.tenant_id as string | null };
  });
  if (!out) { invalidateAuthCache(); throw unauthorized(); }
  return out;
}

export async function revokeByRefresh(refreshToken: string, reason = 'logout'): Promise<void> {
  await withSystem(db => db.query(
    `UPDATE sessions SET revoked_at = now(), revoked_reason = $2 WHERE (refresh_hash = $1 OR prev_refresh_hash = $1) AND revoked_at IS NULL`,
    [sha256(refreshToken), reason],
  ));
}

// ------------------------------------------------------------------ contexto da requisição
export interface TenantAuth {
  kind: 'tenant';
  userId: string;
  tenantId: string;
  sessionId: string;
  roleKey: string;
  isOwner: boolean;
  permissions: Set<Permission>;
  /** Senha temporária ainda não trocada: só pode trocar a senha (F-10). */
  mustChangePassword: boolean;
}
export interface PlatformAuth { kind: 'platform'; userId: string; sessionId: string; totpEnabled: boolean }

// Cache curto: mudanças de papel/permissão/sessão valem em até CACHE_MS.
// invalidateAuthCache() limpa na hora quando a mudança acontece neste processo.
const CACHE_MS = 10_000;
const cache = new Map<string, { at: number; value: TenantAuth | PlatformAuth | null }>();
export function invalidateAuthCache(): void { cache.clear(); }

export function effectivePermissions(rolePerms: string[], extra: string[], revoked: string[], roleKey: string): Set<Permission> {
  const set = new Set<Permission>();
  for (const p of [...rolePerms, ...extra]) if (isPermission(p)) set.add(p);
  // O papel Administrador nunca perde permissões (evita a empresa se trancar para fora).
  if (roleKey !== 'admin') for (const p of revoked) set.delete(p as Permission);
  return set;
}

export async function resolveAuth(claims: AccessClaims): Promise<TenantAuth | PlatformAuth | null> {
  const key = `${claims.kind}:${claims.sid}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await withSystem(async db => {
    const s = (await db.query(
      `SELECT s.user_id, s.tenant_id, u.disabled, u.must_change_password FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND s.kind = $2 AND s.revoked_at IS NULL AND s.expires_at > now()`, [claims.sid, claims.kind],
    )).rows[0];
    if (!s || s.disabled || s.user_id !== claims.sub) return null;
    if (claims.kind === 'platform') {
      const a = (await db.query('SELECT totp_enabled FROM platform_admins WHERE user_id = $1', [s.user_id])).rows[0];
      return a ? { kind: 'platform', userId: s.user_id, sessionId: claims.sid, totpEnabled: a.totp_enabled } as PlatformAuth : null;
    }
    if (s.tenant_id !== claims.tid) return null;
    const m = (await db.query(
      `SELECT m.extra_permissions, m.revoked_permissions, m.is_owner, r.key, r.permissions, t.status, sub.status AS sub_status
         FROM memberships m JOIN roles r ON r.id = m.role_id JOIN tenants t ON t.id = m.tenant_id
         LEFT JOIN subscriptions sub ON sub.tenant_id = t.id
        WHERE m.user_id = $1 AND m.tenant_id = $2 AND m.status = 'active' AND t.deleted_at IS NULL`, [s.user_id, s.tenant_id],
    )).rows[0];
    if (!m || m.status !== 'active' || !m.sub_status || BLOCKED_SUB.has(m.sub_status)) return null;
    return {
      kind: 'tenant', userId: s.user_id, tenantId: s.tenant_id, sessionId: claims.sid, roleKey: m.key, isOwner: m.is_owner, mustChangePassword: !!s.must_change_password,
      permissions: effectivePermissions(m.permissions, m.extra_permissions, m.revoked_permissions, m.key),
    } as TenantAuth;
  });
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 5000) cache.clear();
  return value;
}
