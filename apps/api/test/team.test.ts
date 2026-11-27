import { describe, expect, it } from 'vitest';
import { PASSWORD, addMember, auth, getApp, login, roleId, signup, uniq } from './helpers.js';

describe('equipe, papéis e permissões', () => {
  it('atendente não acessa gestão de equipe nem configurações', async () => {
    const c = await signup();
    const at = await addMember(c, 'attendant');
    const app = await getApp();
    expect((await app.inject({ method: 'GET', url: '/api/team/members', headers: auth(at.token) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/settings', headers: auth(at.token) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: auth(at.token) })).statusCode).toBe(403);
    const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(at.token) })).json();
    expect(me.permissions).toContain('conversations.reply');
    expect(me.permissions).not.toContain('team.manage');
  });

  it('funcionário novo recebe senha temporária e precisa trocar no 1º acesso', async () => {
    const c = await signup();
    const app = await getApp();
    const email = `temp-${uniq()}@teste.dev`;
    const res = await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(c.token), payload: { name: 'Novo', email, roleId: await roleId(c.token, 'attendant') } });
    expect(res.statusCode).toBe(201);
    const temp = res.json().temporaryPassword;
    expect(temp).toBeTruthy();
    const l = (await login(email, temp)).json();
    expect(l.mustChangePassword).toBe(true);
    // F-10: o servidor (não só a tela) bloqueia o uso antes de trocar a senha.
    const h = auth(l.accessToken);
    expect((await app.inject({ method: 'GET', url: '/api/conversations?tab=all', headers: h })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/contacts', headers: h })).json().error).toBe('password_change_required');
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: h })).statusCode).toBe(200);
    const ch = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: h, payload: { currentPassword: temp, newPassword: 'MinhaSenhaNova123' } });
    expect(ch.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/conversations?tab=all', headers: h })).statusCode).toBe(200);
  });

  it('permissão individual concedida e retirada vale na hora', async () => {
    const c = await signup();
    const at = await addMember(c, 'attendant');
    const app = await getApp();
    await app.inject({ method: 'PATCH', url: `/api/team/members/${at.membershipId}`, headers: auth(c.token), payload: { extraPermissions: ['audit.view'], revokedPermissions: ['conversations.close'] } });
    const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(at.token) })).json();
    expect(me.permissions).toContain('audit.view');
    expect(me.permissions).not.toContain('conversations.close');
    expect((await app.inject({ method: 'GET', url: '/api/audit', headers: auth(at.token) })).statusCode).toBe(200);
  });

  it('desativar funcionário derruba o acesso dele imediatamente', async () => {
    const c = await signup();
    const at = await addMember(c, 'attendant');
    const app = await getApp();
    const r = await app.inject({ method: 'PATCH', url: `/api/team/members/${at.membershipId}`, headers: auth(c.token), payload: { status: 'disabled' } });
    expect(r.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(at.token) })).statusCode).toBe(401);
    expect((await login(at.email, PASSWORD, c.tenantId)).statusCode).toBe(403);
  });

  it('desconexão administrativa encerra as sessões do operador', async () => {
    const c = await signup();
    const at = await addMember(c, 'attendant');
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: `/api/team/members/${at.membershipId}/revoke-sessions`, headers: auth(c.token) });
    expect(r.json().revoked).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(at.token) })).statusCode).toBe(401);
  });

  it('não deixa a empresa sem administrador nem o dono deixar de ser admin', async () => {
    const c = await signup();
    const app = await getApp();
    const members = (await app.inject({ method: 'GET', url: '/api/team/members', headers: auth(c.token) })).json().members;
    const ownerId = members[0].id;
    const demote = await app.inject({ method: 'PATCH', url: `/api/team/members/${ownerId}`, headers: auth(c.token), payload: { roleId: await roleId(c.token, 'attendant') } });
    // Desde a correção F-01 ninguém altera o próprio acesso (403), nem o dono.
    expect(demote.statusCode).toBe(403);
    const self = await app.inject({ method: 'PATCH', url: `/api/team/members/${ownerId}`, headers: auth(c.token), payload: { status: 'disabled' } });
    expect(self.statusCode).toBe(403);
  });

  it('admin não pode redefinir a senha de quem também acessa outra empresa', async () => {
    const a = await signup();
    const b = await signup();
    const email = `compart-${uniq()}@teste.dev`;
    const inA = await addMember(a, 'attendant', email);
    const app = await getApp();
    await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(b.token), payload: { name: 'Xavier', email, roleId: await roleId(b.token, 'attendant') } });
    const r = await app.inject({ method: 'POST', url: `/api/team/members/${inA.membershipId}/reset-password`, headers: auth(a.token) });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('shared_identity');
    expect((await login(email, PASSWORD, a.tenantId)).statusCode).toBe(200);
  });

  it('redefinição de senha pelo admin funciona para funcionário exclusivo', async () => {
    const c = await signup();
    const at = await addMember(c, 'attendant');
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: `/api/team/members/${at.membershipId}/reset-password`, headers: auth(c.token) });
    expect(r.statusCode).toBe(200);
    const temp = r.json().temporaryPassword;
    expect((await login(at.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(at.email, temp)).json().mustChangePassword).toBe(true);
  });

  it('papel personalizado: criar, usar, não excluir em uso, excluir livre', async () => {
    const c = await signup();
    const app = await getApp();
    const created = await app.inject({ method: 'POST', url: '/api/team/roles', headers: auth(c.token), payload: { name: 'Financeiro', permissions: ['billing.view', 'reports.view'] } });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const email = `fin-${uniq()}@teste.dev`;
    const add = await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(c.token), payload: { name: 'Fin', email, roleId: id, password: PASSWORD } });
    const token = (await login(email, PASSWORD, c.tenantId)).json().accessToken;
    // 1º acesso: troca a senha definida pelo administrador (F-10).
    await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: auth(token), payload: { currentPassword: PASSWORD, newPassword: 'SenhaPropria123' } });
    expect((await app.inject({ method: 'GET', url: '/api/billing', headers: auth(token) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'DELETE', url: `/api/team/roles/${id}`, headers: auth(c.token) })).statusCode).toBe(409);
    await app.inject({ method: 'PATCH', url: `/api/team/members/${add.json().id}`, headers: auth(c.token), payload: { roleId: await roleId(c.token, 'attendant') } });
    expect((await app.inject({ method: 'DELETE', url: `/api/team/roles/${id}`, headers: auth(c.token) })).statusCode).toBe(200);
    const adminRole = await roleId(c.token, 'admin');
    expect((await app.inject({ method: 'PATCH', url: `/api/team/roles/${adminRole}`, headers: auth(c.token), payload: { permissions: [] } })).statusCode).toBe(400);
  });

  it('limite de funcionários do plano é aplicado no backend', async () => {
    const c = await signup('gratuito');   // gratuito: 2 funcionários
    await addMember(c, 'attendant');
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(c.token), payload: { name: 'Terceiro', email: `t-${uniq()}@teste.dev`, roleId: await roleId(c.token, 'attendant') } });
    expect(r.statusCode).toBe(402);
    expect(r.json().error).toBe('plan_limit');
  });

  it('configurações gerais: valida e salva', async () => {
    const c = await signup();
    const app = await getApp();
    const settings = { platformName: 'Minha Central', primaryColor: '#0ea5e9', theme: 'dark', language: 'pt-BR', timezone: 'America/Manaus', dateFormat: 'dd/MM/yyyy', timeFormat: '24h' };
    const bad = await app.inject({ method: 'PUT', url: '/api/settings', headers: auth(c.token), payload: { name: 'Nova', settings: { ...settings, primaryColor: 'red' } } });
    expect(bad.statusCode).toBe(400);
    const badTz = await app.inject({ method: 'PUT', url: '/api/settings', headers: auth(c.token), payload: { name: 'Nova', settings: { ...settings, timezone: 'Marte/Base' } } });
    expect(badTz.statusCode).toBe(400);
    const ok = await app.inject({ method: 'PUT', url: '/api/settings', headers: auth(c.token), payload: { name: 'Nova Empresa', settings } });
    expect(ok.statusCode).toBe(200);
    const got = (await app.inject({ method: 'GET', url: '/api/settings', headers: auth(c.token) })).json();
    expect(got.name).toBe('Nova Empresa');
    expect(got.settings.timezone).toBe('America/Manaus');
  });

  it('logotipo: recusa arquivo que não é imagem e aceita PNG', async () => {
    const c = await signup();
    const app = await getApp();
    const fake = await app.inject({ method: 'PUT', url: '/api/settings/logo', headers: auth(c.token), payload: { dataUrl: 'data:image/png;base64,' + Buffer.from('<script>alert(1)</script>').toString('base64') } });
    expect(fake.statusCode).toBe(400);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const ok = await app.inject({ method: 'PUT', url: '/api/settings/logo', headers: auth(c.token), payload: { dataUrl: 'data:image/png;base64,' + png.toString('base64') } });
    expect(ok.statusCode).toBe(200);
    const pub = await app.inject({ method: 'GET', url: `/api/public/tenants/${c.tenantId}/logo` });
    expect(pub.statusCode).toBe(200);
    expect(pub.headers['content-type']).toBe('image/png');
  });
});
