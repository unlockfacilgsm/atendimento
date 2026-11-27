import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { auth, getApp, PASSWORD, roleId, signup, uniq } from './helpers.js';

// F-02 (auditoria): requisições simultâneas ultrapassavam o limite do plano
// (12 funcionários num plano de 5; 4 agentes de IA num plano de 1).
describe('limites do plano sob concorrência (F-02)', () => {
  it('10 cadastros simultâneos de funcionário não passam do limite (Básico = 5)', async () => {
    const c = await signup('basico');
    const app = await getApp();
    const rid = await roleId(c.token, 'attendant');
    const results = await Promise.all(Array.from({ length: 10 }, () => app.inject({
      method: 'POST', url: '/api/team/members', headers: auth(c.token),
      payload: { name: 'Corrida', email: `corrida-${uniq()}@teste.dev`, roleId: rid, password: PASSWORD },
    })));
    const codes = results.map(r => r.statusCode);
    const total = await withSystem(async db => (await db.query('SELECT count(*)::int AS n FROM memberships WHERE tenant_id = $1', [c.tenantId])).rows[0].n);
    expect(total).toBe(5);                                   // dono + 4
    expect(codes.filter(s => s === 201).length).toBe(4);
    expect(codes.every(s => s === 201 || s === 402 || s === 403)).toBe(true);
  });

  it('chatbots simultâneos respeitam o limite (Básico = 3)', async () => {
    const c = await signup('basico');
    const app = await getApp();
    await Promise.all(Array.from({ length: 8 }, (_, i) => app.inject({
      method: 'POST', url: '/api/chatbots', headers: auth(c.token), payload: { name: `Robô ${i} ${uniq()}`, template: 'blank' },
    })));
    const total = await withSystem(async db => (await db.query('SELECT count(*)::int AS n FROM chatbots WHERE tenant_id = $1', [c.tenantId])).rows[0].n);
    expect(total).toBe(3);
  });

  it('números de WhatsApp simultâneos respeitam o limite (Básico = 1)', async () => {
    const c = await signup('basico');
    const app = await getApp();
    await Promise.all(Array.from({ length: 6 }, (_, i) => app.inject({
      method: 'POST', url: '/api/whatsapp/connections', headers: auth(c.token), payload: { name: `Número ${i}` },
    })));
    const total = await withSystem(async db => (await db.query('SELECT count(*)::int AS n FROM wa_connections WHERE tenant_id = $1', [c.tenantId])).rows[0].n);
    expect(total).toBe(1);
  });

  it('a trava de uma empresa não segura outra empresa', async () => {
    const [a, b] = await Promise.all([signup('basico'), signup('basico')]);
    const app = await getApp();
    const [ra, rb] = await Promise.all([a, b].map(c => app.inject({
      method: 'POST', url: '/api/chatbots', headers: auth(c.token), payload: { name: `Robô ${uniq()}`, template: 'blank' },
    })));
    expect([ra.statusCode, rb.statusCode]).toEqual([201, 201]);
  });
});
