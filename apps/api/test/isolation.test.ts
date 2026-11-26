import { describe, expect, it } from 'vitest';
import { appPool, withTenant } from '../src/db/pool.js';
import { addMember, auth, getApp, signup } from './helpers.js';

describe('isolamento entre empresas', () => {
  it('API nunca devolve funcionários, papéis ou auditoria de outra empresa', async () => {
    const a = await signup();
    const b = await signup();
    await addMember(b, 'attendant');
    const app = await getApp();
    const members = (await app.inject({ method: 'GET', url: '/api/team/members', headers: auth(a.token) })).json().members;
    expect(members).toHaveLength(1);
    expect(members[0].email).toBe(a.email);
    const roles = (await app.inject({ method: 'GET', url: '/api/team/roles', headers: auth(a.token) })).json().roles;
    expect(roles.every((r: { tenant_id: string }) => r.tenant_id === a.tenantId)).toBe(true);
    const auditRows = (await app.inject({ method: 'GET', url: '/api/audit', headers: auth(a.token) })).json().entries;
    expect(auditRows.length).toBeGreaterThan(0);
    const bMembers = (await app.inject({ method: 'GET', url: '/api/team/members', headers: auth(b.token) })).json().members;
    expect(auditRows.some((e: { target_id: string }) => bMembers.some((m: { id: string }) => m.id === e.target_id))).toBe(false);
  });

  it('não altera recurso de outra empresa pelo id', async () => {
    const a = await signup();
    const b = await signup();
    const bMember = await addMember(b, 'attendant');
    const app = await getApp();
    const bRoles = (await app.inject({ method: 'GET', url: '/api/team/roles', headers: auth(b.token) })).json().roles;
    const bAdminRole = bRoles.find((r: { key: string }) => r.key === 'admin').id;

    const patch = await app.inject({ method: 'PATCH', url: `/api/team/members/${bMember.membershipId}`, headers: auth(a.token), payload: { status: 'disabled' } });
    expect(patch.statusCode).toBe(404);
    const reset = await app.inject({ method: 'POST', url: `/api/team/members/${bMember.membershipId}/reset-password`, headers: auth(a.token) });
    expect(reset.statusCode).toBe(404);
    const revoke = await app.inject({ method: 'POST', url: `/api/team/members/${bMember.membershipId}/revoke-sessions`, headers: auth(a.token) });
    expect(revoke.statusCode).toBe(404);
    const role = await app.inject({ method: 'PATCH', url: `/api/team/roles/${bAdminRole}`, headers: auth(a.token), payload: { name: 'Hackeado' } });
    expect(role.statusCode).toBe(404);
    // Usar o papel da empresa B ao criar funcionário na empresa A.
    const add = await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(a.token), payload: { name: 'Xavier', email: 'x@y.dev', roleId: bAdminRole } });
    expect(add.statusCode).toBe(400);
    // Nada mudou em B.
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(bMember.token) })).statusCode).toBe(200);
  });

  it('RLS no banco: consulta sem filtro só vê a própria empresa', async () => {
    const a = await signup();
    const b = await signup();
    const rows = await withTenant(a.tenantId, null, async db => (await db.query('SELECT DISTINCT tenant_id FROM memberships')).rows);
    expect(rows).toEqual([{ tenant_id: a.tenantId }]);
    const tenants = await withTenant(a.tenantId, null, async db => (await db.query('SELECT id FROM tenants')).rows);
    expect(tenants).toEqual([{ id: a.tenantId }]);
    const subs = await withTenant(a.tenantId, null, async db => (await db.query('SELECT tenant_id FROM subscriptions')).rows);
    expect(subs).toEqual([{ tenant_id: a.tenantId }]);
    expect(b.tenantId).not.toBe(a.tenantId);
  });

  it('RLS no banco: sem empresa definida, o papel da aplicação não vê nada', async () => {
    await signup();
    for (const t of ['tenants', 'users', 'memberships', 'roles', 'sessions', 'subscriptions', 'payments', 'audit_logs']) {
      const r = await appPool.query(`SELECT count(*)::int AS n FROM ${t}`);
      expect(r.rows[0].n, t).toBe(0);
    }
  });

  it('RLS no banco: não grava linha com tenant_id de outra empresa', async () => {
    const a = await signup();
    const b = await signup();
    await expect(withTenant(a.tenantId, null, db => db.query(
      `INSERT INTO roles (tenant_id, key, name) VALUES ($1, 'invasor', 'Invasor')`, [b.tenantId],
    ))).rejects.toThrow(/row-level security/);
    await expect(withTenant(a.tenantId, null, db => db.query(
      `INSERT INTO audit_logs (tenant_id, actor_kind, action) VALUES ($1, 'user', 'forjado')`, [b.tenantId],
    ))).rejects.toThrow(/row-level security/);
  });

  it('papel da aplicação não lê hash de senha nem escreve na tabela de pessoas', async () => {
    const a = await signup();
    await expect(withTenant(a.tenantId, null, db => db.query('SELECT password_hash FROM users'))).rejects.toThrow(/permission denied/);
    await expect(withTenant(a.tenantId, null, db => db.query(`UPDATE users SET email = 'x@y.dev'`))).rejects.toThrow(/permission denied/);
    await expect(withTenant(a.tenantId, null, db => db.query('SELECT * FROM platform_admins'))).rejects.toThrow(/permission denied/);
  });
});
