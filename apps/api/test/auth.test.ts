import { devOutbox } from '../src/lib/email.js';
import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { sha256 } from '../src/lib/crypto.js';
import { PASSWORD, addMember, auth, cookieFrom, getApp, login, signup, uniq } from './helpers.js';

describe('cadastro e login', () => {
  it('cadastro cria empresa, administrador, papéis padrão e teste grátis', async () => {
    const c = await signup('basico');
    const app = await getApp();
    const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(c.token) })).json();
    expect(me.tenant.id).toBe(c.tenantId);
    expect(me.role.key).toBe('admin');
    expect(me.isOwner).toBe(true);
    expect(me.permissions).toContain('team.manage');
    expect(me.plan.status).toBe('trialing');
    const roles = (await app.inject({ method: 'GET', url: '/api/team/roles', headers: auth(c.token) })).json().roles;
    expect(roles.map((r: { key: string }) => r.key).sort()).toEqual(['admin', 'attendant', 'campaign_operator', 'manager', 'seller', 'supervisor']);
  });

  it('cadastro recusa e-mail já usado e senha fraca', async () => {
    const c = await signup();
    const app = await getApp();
    await withSystem(db => db.query(`UPDATE email_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1`, [c.email]));
    const dup = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { companyName: 'Outra', name: 'Xavier', email: c.email, password: PASSWORD, planKey: 'basico' } });
    // F-11: resposta neutra (não revela que o e-mail tem conta); o dono do e-mail recebe um aviso.
    expect(dup.statusCode).toBe(202);
    expect(Object.keys(dup.json()).sort()).toEqual(['challengeId', 'email', 'expiresInSec', 'resendInSec', 'verificationRequired']);
    expect(devOutbox()[0]).toMatchObject({ to: c.email, kind: 'signup_existing' });
    const hijack = await app.inject({ method: 'POST', url: '/api/auth/signup/verify', payload: { challengeId: dup.json().challengeId, code: '000000' } });
    expect(hijack.statusCode).toBe(400);
    const weak = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { companyName: 'Outra', name: 'Xavier', email: `a-${uniq()}@t.dev`, password: '123', planKey: 'basico' } });
    expect(weak.statusCode).toBe(400);
    const hiddenPlan = await app.inject({ method: 'POST', url: '/api/auth/signup', payload: { companyName: 'Outra', name: 'Xavier', email: `b-${uniq()}@t.dev`, password: PASSWORD, planKey: 'personalizado' } });
    expect(hiddenPlan.statusCode).toBe(400);
  });

  it('senha errada dá 401 e bloqueia após várias tentativas', async () => {
    const c = await signup();
    for (let i = 0; i < 7; i++) expect((await login(c.email, 'errada')).statusCode).toBe(401);
    expect((await login(c.email, 'errada')).statusCode).toBe(401);  // 8ª: bloqueia
    const locked = await login(c.email, PASSWORD);
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe('account_locked');
  });

  it('e-mail inexistente responde igual a senha errada', async () => {
    const r = await login(`ninguem-${uniq()}@t.dev`, 'qualquer');
    expect(r.statusCode).toBe(401);
    expect(r.json().error).toBe('invalid_credentials');
  });

  it('refresh exige cabeçalho anti-CSRF, gira o token e detecta reuso', async () => {
    const c = await signup();
    const app = await getApp();
    const noHeader = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { rt: c.refresh } });
    expect(noHeader.statusCode).toBe(403);

    const r1 = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { rt: c.refresh }, headers: { 'x-requested-with': 'plataforma' } });
    expect(r1.statusCode).toBe(200);
    const newRefresh = cookieFrom(r1, 'rt')!;
    expect(newRefresh).toBeTruthy();
    expect(newRefresh).not.toBe(c.refresh);

    // Outra aba, logo em seguida, com o token antigo: aceito sem regravar o cookie.
    const r2 = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { rt: c.refresh }, headers: { 'x-requested-with': 'plataforma' } });
    expect(r2.statusCode).toBe(200);
    expect(cookieFrom(r2, 'rt')).toBeUndefined();

    // Fora da janela de tolerância, o token antigo derruba a sessão inteira.
    await withSystem(db => db.query(`UPDATE sessions SET rotated_at = now() - interval '5 minutes' WHERE refresh_hash = $1`, [sha256(newRefresh)]));
    const reuse = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { rt: c.refresh }, headers: { 'x-requested-with': 'plataforma' } });
    expect(reuse.statusCode).toBe(401);
    const after = await app.inject({ method: 'POST', url: '/api/auth/refresh', cookies: { rt: newRefresh }, headers: { 'x-requested-with': 'plataforma' } });
    expect(after.statusCode).toBe(401);
  });

  it('logout revoga a sessão (o access token para de valer)', async () => {
    const c = await signup();
    const app = await getApp();
    await app.inject({ method: 'POST', url: '/api/auth/logout', cookies: { rt: c.refresh }, headers: { 'x-requested-with': 'plataforma' } });
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(c.token) });
    expect(me.statusCode).toBe(401);
  });

  it('troca de senha exige a atual e derruba as outras sessões', async () => {
    const c = await signup();
    const app = await getApp();
    const other = (await login(c.email)).json().accessToken;
    const wrong = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: auth(c.token), payload: { currentPassword: 'x', newPassword: 'NovaSenha12345' } });
    expect(wrong.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: auth(c.token), payload: { currentPassword: PASSWORD, newPassword: 'NovaSenha12345' } });
    expect(ok.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(other) })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(c.token) })).statusCode).toBe(200);
    expect((await login(c.email, 'NovaSenha12345')).statusCode).toBe(200);
  });

  it('pessoa em duas empresas escolhe a empresa no login e troca entre elas', async () => {
    const a = await signup();
    const b = await signup();
    const email = `duas-${uniq()}@teste.dev`;
    await addMember(a, 'attendant', email);
    const app = await getApp();
    const rid = (await app.inject({ method: 'GET', url: '/api/team/roles', headers: auth(b.token) })).json().roles.find((r: { key: string }) => r.key === 'seller').id;
    const add = await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(b.token), payload: { name: 'Xavier', email, roleId: rid } });
    expect(add.json().existingAccount).toBe(true);
    expect(add.json().temporaryPassword).toBeUndefined();

    const choose = (await login(email)).json();
    expect(choose.chooseTenant).toBe(true);
    expect(choose.tenants).toHaveLength(2);
    const inA = (await login(email, PASSWORD, a.tenantId)).json().accessToken;
    const sw = await app.inject({ method: 'POST', url: '/api/auth/switch-tenant', headers: auth(inA), payload: { tenantId: b.tenantId } });
    expect(sw.statusCode).toBe(200);
    const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(sw.json().accessToken) })).json();
    expect(me.tenant.id).toBe(b.tenantId);
    expect(me.role.key).toBe('seller');
    // Sessão antiga (empresa A) foi encerrada na troca.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(inA) })).statusCode).toBe(401);
  });

  it('access token de empresa não vale no painel do SaaS', async () => {
    const c = await signup();
    const app = await getApp();
    const r = await app.inject({ method: 'GET', url: '/api/platform/metrics', headers: auth(c.token) });
    expect(r.statusCode).toBe(401);
  });
});
