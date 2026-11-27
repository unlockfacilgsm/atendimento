import { describe, expect, it, beforeAll } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { addMember, auth, getApp, PASSWORD, roleId, signup, uniq, type Company } from './helpers.js';

// F-01 (auditoria): escalonamento de privilégio dentro da empresa.
// Todas as tentativas são feitas DIRETO pela API, como um atacante faria.
describe('regras de concessão de acesso (F-01)', () => {
  let owner: Company;
  let gestor: Awaited<ReturnType<typeof addMember>>;
  let atendente: Awaited<ReturnType<typeof addMember>>;
  let admin2: Awaited<ReturnType<typeof addMember>>;
  let ownerMembership: string;
  const call = async (token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    (await getApp()).inject({ method, url, headers: auth(token), payload: payload as any });

  beforeAll(async () => {
    owner = await signup('profissional');
    gestor = await addMember(owner, 'manager');
    atendente = await addMember(owner, 'attendant');
    admin2 = await addMember(owner, 'admin');
    const members = (await call(owner.token, 'GET', '/api/team/members')).json().members;
    ownerMembership = members.find((m: any) => m.is_owner).id;
  });

  it('Gestor não se promove a Administrador (PRIV-01)', async () => {
    const r = await call(gestor.token, 'PATCH', `/api/team/members/${gestor.membershipId}`, { roleId: await roleId(owner.token, 'admin') });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('access_change_denied');
  });

  it('Gestor não se dá permissões extras (PRIV-07)', async () => {
    const r = await call(gestor.token, 'PATCH', `/api/team/members/${gestor.membershipId}`, { extraPermissions: ['billing.view', 'integrations.manage'] });
    expect(r.statusCode).toBe(403);
  });

  it('Gestor não edita o próprio papel nem cria papel com acessos que não tem (PRIV-02)', async () => {
    const own = await call(gestor.token, 'PATCH', `/api/team/roles/${await roleId(owner.token, 'manager')}`, { permissions: ['billing.view', 'integrations.manage', 'team.manage'] });
    expect(own.statusCode).toBe(403);
    const created = await call(gestor.token, 'POST', '/api/team/roles', { name: `Super ${uniq()}`, permissions: ['team.manage', 'billing.view'] });
    expect(created.statusCode).toBe(403);
    const okRole = await call(gestor.token, 'POST', '/api/team/roles', { name: `Ok ${uniq()}`, permissions: ['team.manage', 'contacts.manage'] });
    expect(okRole.statusCode).toBe(201);
    // Nem consegue dar o papel de admin "por tabela": editar papel alheio adicionando permissão que não tem.
    const widen = await call(gestor.token, 'PATCH', `/api/team/roles/${okRole.json().id}`, { permissions: ['team.manage', 'billing.view'] });
    expect(widen.statusCode).toBe(403);
  });

  it('Gestor não redefine a senha do proprietário nem de um Administrador (PRIV-03)', async () => {
    expect((await call(gestor.token, 'POST', `/api/team/members/${ownerMembership}/reset-password`)).statusCode).toBe(403);
    expect((await call(gestor.token, 'POST', `/api/team/members/${admin2.membershipId}/reset-password`)).statusCode).toBe(403);
    expect((await call(gestor.token, 'POST', `/api/team/members/${admin2.membershipId}/revoke-sessions`)).statusCode).toBe(403);
    // O dono continua conseguindo entrar.
    const lr = await (await getApp()).inject({ method: 'POST', url: '/api/auth/login', payload: { email: owner.email, password: PASSWORD, tenantId: owner.tenantId } });
    expect(lr.statusCode).toBe(200);
  });

  it('Gestor não cria Administrador nem promove/amplia um atendente além do próprio acesso', async () => {
    const add = await call(gestor.token, 'POST', '/api/team/members', { name: 'Novo Admin', email: `x-${uniq()}@teste.dev`, roleId: await roleId(owner.token, 'admin'), password: PASSWORD });
    expect(add.statusCode).toBe(403);
    expect((await call(gestor.token, 'PATCH', `/api/team/members/${atendente.membershipId}`, { roleId: await roleId(owner.token, 'admin') })).statusCode).toBe(403);
    expect((await call(gestor.token, 'PATCH', `/api/team/members/${atendente.membershipId}`, { extraPermissions: ['billing.view'] })).statusCode).toBe(403);
    expect((await call(gestor.token, 'PATCH', `/api/team/members/${admin2.membershipId}`, { status: 'disabled' })).statusCode).toBe(403);
  });

  it('Gestor continua gerenciando quem tem menos acesso (sem quebrar o uso normal)', async () => {
    expect((await call(gestor.token, 'PATCH', `/api/team/members/${atendente.membershipId}`, { roleId: await roleId(owner.token, 'supervisor') })).statusCode).toBe(200);
    expect((await call(gestor.token, 'PATCH', `/api/team/members/${atendente.membershipId}`, { extraPermissions: ['contacts.manage'] })).statusCode).toBe(200);
    expect((await call(gestor.token, 'POST', `/api/team/members/${atendente.membershipId}/reset-password`)).statusCode).toBe(200);
  });

  it('Administrador continua podendo promover e o dono continua protegido contra outros admins', async () => {
    expect((await call(owner.token, 'PATCH', `/api/team/members/${atendente.membershipId}`, { roleId: await roleId(owner.token, 'admin') })).statusCode).toBe(200);
    expect((await call(admin2.token, 'POST', `/api/team/members/${ownerMembership}/reset-password`)).statusCode).toBe(403);
    expect((await call(admin2.token, 'PATCH', `/api/team/members/${ownerMembership}`, { status: 'disabled' })).statusCode).toBe(403);
    // Ninguém altera o próprio acesso, nem um admin.
    expect((await call(admin2.token, 'PATCH', `/api/team/members/${admin2.membershipId}`, { extraPermissions: ['billing.view'] })).statusCode).toBe(403);
  });

  it('tentativas negadas ficam no log de auditoria', async () => {
    const n = await withSystem(async db => (await db.query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'team.access_denied'`, [owner.tenantId],
    )).rows[0].n);
    expect(n).toBeGreaterThanOrEqual(8);
  });
});
