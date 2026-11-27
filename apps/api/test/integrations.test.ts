import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { systemPool } from '../src/db/pool.js';
import { tickWebhooks } from '../src/services/webhooks.js';
import { auth, getApp, signup, type Company } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

const wa = useWaManager();

async function req(c: Company, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: auth(c.token), payload });
}
async function api(token: string | null, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: token ? { authorization: `Bearer ${token}` } : {}, payload });
}
async function newToken(c: Company, scopes: string[], extra: object = {}) {
  const r = await req(c, 'POST', '/api/integrations/tokens', { name: 'ERP', scopes, ...extra });
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; token: string };
}

// Destino de webhook de verdade (HTTP local).
const received: { headers: Record<string, string>; body: string }[] = [];
let respondWith = 200;
let server: Server;
let hookUrl = '';
beforeAll(async () => {
  server = createServer((r, res) => {
    let body = '';
    r.on('data', c => { body += c; });
    r.on('end', () => { received.push({ headers: r.headers as Record<string, string>, body }); res.statusCode = respondWith; res.end('ok'); });
  });
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok));
  hookUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(() => new Promise<void>(ok => server.close(() => ok())));

describe('tokens da API', () => {
  it('só nos planos com API; token aparece uma vez e só o hash fica guardado', async () => {
    const basic = await signup('basico');
    expect((await req(basic, 'GET', '/api/integrations/tokens')).statusCode).toBe(402);
    const c = await signup('profissional');
    const t = await newToken(c, ['contacts:read']);
    expect(t.token).toMatch(/^pk_/);
    const list = (await req(c, 'GET', '/api/integrations/tokens')).json().tokens;
    expect(JSON.stringify(list)).not.toContain(t.token);
    expect(list[0].prefix).toBe(t.token.slice(0, 10));
    const row = (await systemPool.query('SELECT token_hash FROM api_tokens WHERE id = $1', [t.id])).rows[0];
    expect(row.token_hash).not.toContain(t.token);
  });

  it('autenticação, escopos, revogação, expiração e isolamento entre empresas', async () => {
    const c = await signup('profissional');
    const other = await signup('profissional');
    const t = await newToken(c, ['contacts:read', 'contacts:write']);
    expect((await api(null, 'GET', '/api/v1/me')).statusCode).toBe(401);
    expect((await api('pk_inventado', 'GET', '/api/v1/me')).statusCode).toBe(401);
    const me = await api(t.token, 'GET', '/api/v1/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().company.id).toBe(c.tenantId);
    expect((await api(t.token, 'POST', '/api/v1/messages', { to: '11999990000', text: 'oi' })).statusCode).toBe(403);   // sem messages:send
    // Contato de outra empresa não aparece.
    const foreign = (await req(other, 'POST', '/api/contacts', { name: 'Alheio', phone: '11 97777-0001' })).json().id;
    expect((await api(t.token, 'GET', `/api/v1/contacts/${foreign}`)).statusCode).toBe(404);
    expect((await api(t.token, 'GET', '/api/v1/contacts?phone=11977770001')).json().total).toBe(0);
    // Revogado.
    expect((await req(c, 'POST', `/api/integrations/tokens/${t.id}/revoke`, {})).statusCode).toBe(200);
    expect((await api(t.token, 'GET', '/api/v1/me')).statusCode).toBe(401);
    // Expirado.
    const e = await newToken(c, ['contacts:read'], { expiresInDays: 1 });
    await systemPool.query(`UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1`, [e.id]);
    expect((await api(e.token, 'GET', '/api/v1/me')).statusCode).toBe(401);
    // Plano rebaixado (sem API): o token para de funcionar.
    const f = await newToken(c, ['contacts:read']);
    await systemPool.query(`UPDATE subscriptions SET custom_features = '{"api": false}' WHERE tenant_id = $1`, [c.tenantId]);
    expect((await api(f.token, 'GET', '/api/v1/me')).statusCode).toBe(402);
  });
});

describe('API pública', () => {
  it('contatos: cria/atualiza pelo telefone, etiquetas por nome, filtros', async () => {
    const c = await signup('profissional');
    const { token } = await newToken(c, ['contacts:read', 'contacts:write']);
    const r1 = await api(token, 'POST', '/api/v1/contacts', { phone: '(11) 96666-0001', name: 'Lia', tags: ['Cliente', 'Loja'], customFields: {} });
    expect(r1.statusCode, r1.body).toBe(201);
    expect(r1.json()).toMatchObject({ phone: '5511966660001', name: 'Lia', tags: ['Cliente', 'Loja'], source: 'api' });
    const r2 = await api(token, 'POST', '/api/v1/contacts', { phone: '5511966660001', email: 'lia@x.com', removeTags: ['Loja'] });
    expect(r2.statusCode).toBe(200);
    expect(r2.json()).toMatchObject({ id: r1.json().id, email: 'lia@x.com', tags: ['Cliente'] });
    const list = (await api(token, 'GET', '/api/v1/contacts?tag=cliente')).json();
    expect(list.total).toBe(1);
    const p = await api(token, 'PATCH', `/api/v1/contacts/${r1.json().id}`, { optOut: true });
    expect(p.json().optOut).toBe(true);
    expect((await api(token, 'POST', '/api/v1/contacts', { phone: '123' })).statusCode).toBe(400);
  });

  it('mensagens: envia pelo WhatsApp, consulta situação, recusa promocional para descadastrado', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988870001');
    const { token } = await newToken(c, ['messages:send', 'conversations:read', 'contacts:write']);
    const r = await api(token, 'POST', '/api/v1/messages', { to: '11 95555-0001', text: 'Seu pedido #123 saiu para entrega.' });
    expect(r.statusCode, r.body).toBe(202);
    await waitFor(async () => wa.outbox.some(o => o.channel === `wa:sim-out:${connId}` && o.data.text === 'Seu pedido #123 saiu para entrega.'));
    const st = await waitFor(async () => { const s = (await api(token, 'GET', `/api/v1/messages/${r.json().id}`)).json(); return s.status === 'sent' ? s : null; });
    expect(st.direction).toBe('out');
    await api(token, 'POST', '/api/v1/contacts', { phone: '11 95555-0001', optOut: true });
    expect((await api(token, 'POST', '/api/v1/messages', { to: '11 95555-0001', text: 'Promoção!', marketing: true })).statusCode).toBe(409);
    expect((await api(token, 'POST', '/api/v1/messages', { to: '11 95555-0001', text: 'Aviso do pedido' })).statusCode).toBe(202);   // transacional passa
  });

  it('documentação OpenAPI disponível', async () => {
    const app = await getApp();
    const r = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(r.statusCode).toBe(200);
    expect(Object.keys(r.json().paths)).toContain('/api/v1/messages');
    expect((await app.inject({ method: 'GET', url: '/api/v1/docs/' })).statusCode).toBe(200);
  });
});

describe('webhooks', () => {
  it('entrega eventos assinados; falha → nova tentativa; reenviar manual', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988870002');
    const w = await req(c, 'POST', '/api/integrations/webhooks', { name: 'Meu sistema', url: hookUrl, events: ['message.received', 'contact.created', 'conversation.closed', 'deal.created'] });
    expect(w.statusCode, w.body).toBe(201);
    const { id, secret } = w.json();
    expect(secret).toMatch(/^whsec_/);
    expect(JSON.stringify((await req(c, 'GET', '/api/integrations/webhooks')).json())).not.toContain(secret);

    received.length = 0;
    await sim(connId, { type: 'inbound', phone: '5511944440001', pushName: 'Rita', text: 'Olá!' });
    await waitFor(async () => { await tickWebhooks(); return received.length >= 2; });
    const events = received.map(r => r.headers['x-webhook-event']).sort();
    expect(events).toEqual(['contact.created', 'message.received']);
    const msg = received.find(r => r.headers['x-webhook-event'] === 'message.received')!;
    const expected = `v1=${createHmac('sha256', secret).update(`${msg.headers['x-webhook-timestamp']}.${msg.body}`).digest('hex')}`;
    expect(msg.headers['x-webhook-signature']).toBe(expected);
    const body = JSON.parse(msg.body);
    expect(body).toMatchObject({ event: 'message.received', data: { message: { text: 'Olá!', direction: 'in' }, contact: { phone: '5511944440001' } } });
    expect(body.id).toBe(msg.headers['x-webhook-id']);

    // Fechar a conversa gera conversation.closed. Destino fora do ar → fica pendente para nova tentativa.
    respondWith = 500;
    received.length = 0;
    const conv = (await req(c, 'GET', '/api/conversations?tab=all')).json().conversations[0];
    await req(c, 'POST', `/api/conversations/${conv.id}/assign`, {});
    expect((await req(c, 'POST', `/api/conversations/${conv.id}/close`, {})).statusCode).toBe(200);
    await waitFor(async () => { await tickWebhooks(); return received.length >= 1; });
    const failed = await waitFor(async () => (await req(c, 'GET', `/api/integrations/webhooks/${id}/deliveries?status=pending`)).json().deliveries.find((d: any) => d.event === 'conversation.closed' && d.attempts === 1));
    expect(failed.responseStatus).toBe(500);
    expect(new Date(failed.nextAttemptAt).getTime()).toBeGreaterThan(Date.now() + 30_000);
    // Destino voltou: reenviar agora.
    respondWith = 200;
    await req(c, 'POST', `/api/integrations/deliveries/${failed.id}/retry`, {});
    await waitFor(async () => { await tickWebhooks(); return (await req(c, 'GET', `/api/integrations/webhooks/${id}/deliveries?status=success`)).json().deliveries.some((d: any) => d.id === failed.id); });

    // Teste manual ("ping") e evento de CRM via API pública.
    received.length = 0;
    await req(c, 'POST', `/api/integrations/webhooks/${id}/test`, {});
    const { token } = await newToken(c, ['crm:write']);
    expect((await api(token, 'POST', '/api/v1/deals', { title: 'Troca de tela', value: 350, phone: '5511944440001' })).statusCode).toBe(201);
    await waitFor(async () => { await tickWebhooks(); return received.length >= 2; });
    expect(received.map(r => r.headers['x-webhook-event']).sort()).toEqual(['deal.created', 'ping']);
    expect(JSON.parse(received.find(r => r.headers['x-webhook-event'] === 'deal.created')!.body).data.deal).toMatchObject({ title: 'Troca de tela', value: 350 });
  });

  it('webhook só recebe os eventos assinados e de outra empresa nada', async () => {
    const a = await signup('profissional');
    const b = await signup('profissional');
    await req(a, 'POST', '/api/integrations/webhooks', { name: 'A', url: hookUrl, events: ['deal.created'] });
    received.length = 0;
    await req(b, 'POST', '/api/contacts', { name: 'Só B', phone: '11 93333-0001' });
    await req(a, 'POST', '/api/contacts', { name: 'Só A', phone: '11 93333-0002' });   // contact.created não assinado
    await tickWebhooks();
    await new Promise(r => setTimeout(r, 200));
    expect(received).toHaveLength(0);
    expect((await req(b, 'GET', '/api/integrations/webhooks')).json().webhooks).toHaveLength(0);
  });
});

describe('relatórios', () => {
  it('visão geral, por atendente e departamento, exportação CSV; avançados só nos planos com relatórios', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988870003');
    await sim(connId, { type: 'inbound', phone: '5511922220001', text: 'Preciso de ajuda' });
    const conv = await waitFor(async () => (await req(c, 'GET', '/api/conversations?tab=all')).json().conversations[0]);
    await req(c, 'POST', `/api/conversations/${conv.id}/assign`, {});
    await req(c, 'POST', `/api/conversations/${conv.id}/messages`, { text: 'Claro!' });
    await req(c, 'POST', `/api/conversations/${conv.id}/close`, {});
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const weekAgo = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() - 6 * 86400_000));
    const qs = `from=${weekAgo}&to=${today}`;
    const o = (await req(c, 'GET', `/api/reports/overview?${qs}`)).json();
    expect(o.totals).toMatchObject({ created: 1, closed: 1, messages_in: 1, messages_out: 1 });
    expect(o.totals.avg_first_response_sec).toBeGreaterThanOrEqual(0);
    expect(o.daily).toHaveLength(7);
    expect(o.daily.at(-1)).toMatchObject({ day: today, created: 1 });
    expect(o.byHour.reduce((a: number, b: number) => a + b, 0)).toBe(1);
    const ag = (await req(c, 'GET', `/api/reports/agents?${qs}`)).json().agents;
    expect(ag[0]).toMatchObject({ name: 'Dono', closed: 1, messages: 1 });
    const csv = await req(c, 'GET', `/api/reports/export?${qs}&type=conversations`);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.body).toContain('Início;Fim;Situação');
    expect(csv.body).toContain('5511922220001');
    expect((await req(c, 'GET', `/api/reports/overview?from=${today}&to=${weekAgo}`)).statusCode).toBe(400);
    const free = await signup('gratuito');
    expect((await req(free, 'GET', `/api/reports/overview?${qs}`)).statusCode).toBe(200);
    expect((await req(free, 'GET', `/api/reports/agents?${qs}`)).statusCode).toBe(402);
  });
});
