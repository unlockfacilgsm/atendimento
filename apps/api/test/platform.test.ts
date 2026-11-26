import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { sweepSubscriptions } from '../src/services/billing.js';
import { PASSWORD, auth, createPlatformAdmin, getApp, login, signup, uniq } from './helpers.js';

describe('painel do SaaS', () => {
  it('quem não é administrador do SaaS não entra no painel', async () => {
    const c = await signup();
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: '/api/platform/auth/login', payload: { email: c.email, password: PASSWORD } });
    expect(r.statusCode).toBe(401);
  });

  it('token do painel não vale nas rotas de empresa', async () => {
    const p = await createPlatformAdmin();
    const app = await getApp();
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(p.token) })).statusCode).toBe(401);
  });

  it('cria empresa com senha temporária e lista com métricas', async () => {
    const p = await createPlatformAdmin();
    const app = await getApp();
    const email = `cli-${uniq()}@teste.dev`;
    const r = await app.inject({ method: 'POST', url: '/api/platform/tenants', headers: auth(p.token), payload: { companyName: 'Cliente Manual', adminName: 'Ana', adminEmail: email, planKey: 'personalizado' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().temporaryPassword).toBeTruthy();
    expect((await login(email, r.json().temporaryPassword)).json().mustChangePassword).toBe(true);
    const list = (await app.inject({ method: 'GET', url: '/api/platform/tenants?q=Cliente%20Manual', headers: auth(p.token) })).json();
    expect(list.tenants.some((t: { id: string }) => t.id === r.json().id)).toBe(true);
    const m = await app.inject({ method: 'GET', url: '/api/platform/metrics', headers: auth(p.token) });
    expect(m.statusCode).toBe(200);
  });

  it('suspender bloqueia login e sessões abertas; reativar libera', async () => {
    const p = await createPlatformAdmin();
    const c = await signup();
    const app = await getApp();
    const s = await app.inject({ method: 'POST', url: `/api/platform/tenants/${c.tenantId}/suspend`, headers: auth(p.token), payload: { reason: 'Teste de suspensão' } });
    expect(s.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/auth/me', headers: auth(c.token) })).statusCode).toBe(401);
    const l = await login(c.email);
    expect(l.statusCode).toBe(403);
    expect(l.json().error).toBe('tenant_suspended');
    await app.inject({ method: 'POST', url: `/api/platform/tenants/${c.tenantId}/reactivate`, headers: auth(p.token) });
    expect((await login(c.email)).statusCode).toBe(200);
  });

  it('excluir exige confirmação, bloqueia e mantém retenção restaurável', async () => {
    const p = await createPlatformAdmin();
    const c = await signup();
    const app = await getApp();
    const slug = (await app.inject({ method: 'GET', url: `/api/platform/tenants/${c.tenantId}`, headers: auth(p.token) })).json().tenant.slug;
    expect((await app.inject({ method: 'DELETE', url: `/api/platform/tenants/${c.tenantId}`, headers: auth(p.token), payload: { confirmSlug: 'errado' } })).statusCode).toBe(400);
    const d = await app.inject({ method: 'DELETE', url: `/api/platform/tenants/${c.tenantId}`, headers: auth(p.token), payload: { confirmSlug: slug } });
    expect(d.statusCode).toBe(200);
    expect(d.json().retentionUntil).toBeTruthy();
    expect((await login(c.email)).statusCode).toBe(403);
  });

  it('troca de plano (upgrade/personalizado) muda os limites aplicados', async () => {
    const p = await createPlatformAdmin();
    const c = await signup('gratuito');
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: `/api/platform/tenants/${c.tenantId}/subscription`, headers: auth(p.token), payload: { planKey: 'profissional', customLimits: { users: 3 } } });
    expect(r.statusCode).toBe(200);
    const billing = (await app.inject({ method: 'GET', url: '/api/billing', headers: auth(c.token) })).json();
    expect(billing.plan.planKey).toBe('profissional');
    expect(billing.plan.limits.users).toBe(3);
    expect(billing.events.some((e: { type: string }) => e.type === 'plan_changed')).toBe(true);
  });

  it('pagamento lançado renova a assinatura e reativa quem estava em atraso', async () => {
    const p = await createPlatformAdmin();
    const c = await signup('basico');
    const app = await getApp();
    await withSystem(db => db.query(`UPDATE subscriptions SET status = 'past_due', current_period_end = now() - interval '5 days' WHERE tenant_id = $1`, [c.tenantId]));
    const pay = await app.inject({ method: 'POST', url: `/api/platform/tenants/${c.tenantId}/payments`, headers: auth(p.token), payload: { amountCents: 9700, status: 'paid', method: 'pix', reference: 'PIX-TESTE' } });
    expect(pay.statusCode).toBe(201);
    const sub = (await withSystem(db => db.query('SELECT status, current_period_end FROM subscriptions WHERE tenant_id = $1', [c.tenantId]))).rows[0];
    expect(sub.status).toBe('active');
    expect(new Date(sub.current_period_end).getTime()).toBeGreaterThan(Date.now() + 25 * 86400_000);
  });

  it('regras de cobrança: fim do teste → em atraso → suspensão bloqueia o acesso', async () => {
    const c = await signup('basico');
    await withSystem(db => db.query(`UPDATE subscriptions SET trial_ends_at = now() - interval '1 hour' WHERE tenant_id = $1`, [c.tenantId]));
    await withSystem(db => sweepSubscriptions(db));
    let s = (await withSystem(db => db.query('SELECT status FROM subscriptions WHERE tenant_id = $1', [c.tenantId]))).rows[0];
    expect(s.status).toBe('past_due');
    expect((await login(c.email)).statusCode).toBe(200);   // em atraso ainda acessa

    await withSystem(db => db.query(`UPDATE subscriptions SET current_period_end = now() - interval '20 days' WHERE tenant_id = $1`, [c.tenantId]));
    await withSystem(db => sweepSubscriptions(db));
    s = (await withSystem(db => db.query('SELECT status FROM subscriptions WHERE tenant_id = $1', [c.tenantId]))).rows[0];
    expect(s.status).toBe('suspended');
    const l = await login(c.email);
    expect(l.statusCode).toBe(403);
    expect(l.json().error).toBe('subscription_blocked');
  });

  it('plano gratuito: fim de teste não existe e assinatura fica ativa sem vencimento', async () => {
    const c = await signup('gratuito');
    await withSystem(db => sweepSubscriptions(db));
    const s = (await withSystem(db => db.query('SELECT status, current_period_end FROM subscriptions WHERE tenant_id = $1', [c.tenantId]))).rows[0];
    expect(s.status).toBe('active');
    expect(s.current_period_end).toBeNull();
  });

  it('planos: cria e edita; identificador duplicado é recusado', async () => {
    const p = await createPlatformAdmin();
    const app = await getApp();
    const key = `teste-${uniq()}`;
    const r = await app.inject({ method: 'POST', url: '/api/platform/plans', headers: auth(p.token), payload: { key, name: 'Teste', priceCents: 1000, limits: { users: 1 } } });
    expect(r.statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/platform/plans', headers: auth(p.token), payload: { key, name: 'Teste', priceCents: 1000 } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PATCH', url: `/api/platform/plans/${r.json().id}`, headers: auth(p.token), payload: { active: false } })).statusCode).toBe(200);
    const bad = await app.inject({ method: 'POST', url: '/api/platform/plans', headers: auth(p.token), payload: { key: `x-${uniq()}`, name: 'Xavier', priceCents: 1, limits: { inventado: 3 } } });
    expect(bad.statusCode).toBe(400);
  });
});
