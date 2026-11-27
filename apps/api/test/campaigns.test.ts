import { describe, expect, it } from 'vitest';
import { isOpenAt } from '@plataforma/shared';
import { systemPool } from '../src/db/pool.js';
import { inWindow, tickCampaigns, tickFollowups, tickScheduled } from '../src/services/campaigns.js';
import { auth, getApp, signup, type Company } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

describe('horários e feriados', () => {
  it('feriado fecha o horário de funcionamento; janela de envio atravessa a meia-noite', () => {
    const hours = { 4: [['09:00', '18:00']] as [string, string][] };
    const quintaMeioDia = new Date('2026-12-24T15:00:00Z');   // quinta, 12h em São Paulo
    expect(isOpenAt(hours, 'America/Sao_Paulo', quintaMeioDia)).toBe(true);
    expect(isOpenAt(hours, 'America/Sao_Paulo', quintaMeioDia, ['2026-12-24'])).toBe(false);
    expect(isOpenAt(null, 'America/Sao_Paulo', quintaMeioDia, ['2026-12-24'])).toBe(true);   // sem horário = sempre aberto
    expect(inWindow('08:00', '20:00', 'America/Sao_Paulo', quintaMeioDia)).toBe(true);
    expect(inWindow('22:00', '06:00', 'America/Sao_Paulo', new Date('2026-12-25T02:00:00Z'))).toBe(true);   // 23h
    expect(inWindow('22:00', '06:00', 'America/Sao_Paulo', quintaMeioDia)).toBe(false);
  });
});

const wa = useWaManager();

async function req(c: Company, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: auth(c.token), payload });
}
async function contact(c: Company, phone: string, extra: object = {}) {
  const r = await req(c, 'POST', '/api/contacts', { name: `Cliente ${phone.slice(-4)}`, phone, ...extra });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}
const outTo = (connId: string, phone: string) => wa.outbox.filter(o => o.channel === `wa:sim-out:${connId}` && o.data.to?.phone === phone && o.data.text);
async function runCampaignUntilDone(c: Company, id: string) {
  return waitFor(async () => {
    await systemPool.query(`UPDATE campaigns SET next_send_at = now() WHERE id = $1 AND status = 'running'`, [id]);   // pula o intervalo
    await tickCampaigns();
    const d = (await req(c, 'GET', `/api/campaigns/${id}`)).json();
    return d.status === 'completed' ? d : null;
  }, 15000);
}
const allDay = { windowStart: '00:00', windowEnd: '23:59' };

describe('campanhas', () => {
  it('só nos planos com campanhas', async () => {
    const free = await signup('gratuito');
    expect((await req(free, 'GET', '/api/campaigns')).statusCode).toBe(402);
  });

  it('público: etiquetas (qualquer/todas), exclusão e descadastrados ficam de fora; isolado por empresa', async () => {
    const c = await signup('profissional');
    const other = await signup('profissional');
    const vip = (await req(c, 'POST', '/api/tags', { name: 'VIP' })).json().id;
    const sp = (await req(c, 'POST', '/api/tags', { name: 'SP' })).json().id;
    const ex = (await req(c, 'POST', '/api/tags', { name: 'Não enviar' })).json().id;
    await contact(c, '11 91000-0001', { tagIds: [vip, sp] });
    await contact(c, '11 91000-0002', { tagIds: [vip] });
    await contact(c, '11 91000-0003', { tagIds: [vip, ex] });
    await contact(c, '11 91000-0004', { tagIds: [vip], optOut: true });
    await contact(c, '11 91000-0005');
    await contact(other, '11 91000-0006', { tagIds: [] });
    const prev = async (a: object) => (await req(c, 'POST', '/api/campaigns/audience-preview', a)).json();
    expect((await prev({ tagIds: [vip] })).total).toBe(3);
    expect((await prev({ tagIds: [vip] })).optedOut).toBe(1);
    expect((await prev({ tagIds: [vip, sp], tagMatch: 'all' })).total).toBe(1);
    expect((await prev({ tagIds: [vip], excludeTagIds: [ex] })).total).toBe(2);
    expect((await prev({})).total).toBe(4);   // todos com telefone, menos o descadastrado
    expect((await req(other, 'POST', '/api/campaigns/audience-preview', { tagIds: [vip] })).json().total).toBe(0);
  });

  it('dispara com fila, variáveis, pula quem se descadastrou depois e conclui com métricas', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988880001');
    const tag = (await req(c, 'POST', '/api/tags', { name: 'Promo' })).json().id;
    await contact(c, '11 92000-0001', { name: 'Ana Lima', tagIds: [tag] });
    const second = await contact(c, '11 92000-0002', { name: 'Bruno', tagIds: [tag] });
    await contact(c, '11 92000-0003', { name: 'Caio', tagIds: [tag] });
    const r = await req(c, 'POST', '/api/campaigns', { name: 'Black Friday', connectionId: connId, body: 'Olá {{primeiro_nome}}! Ofertas da semana.', audience: { tagIds: [tag] }, ...allDay });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().id;
    const l = await req(c, 'POST', `/api/campaigns/${id}/launch`, {});
    expect(l.statusCode, l.body).toBe(200);
    expect(l.json().total).toBe(3);
    // Descadastrou depois do disparo: não recebe.
    expect((await req(c, 'PATCH', `/api/contacts/${second}`, { optOut: true })).statusCode).toBe(200);
    const done = await runCampaignUntilDone(c, id);
    expect(done.stats).toMatchObject({ total: 3, sent: 2, skipped: 1, pending: 0 });
    await waitFor(async () => outTo(connId, '5511920000001').length === 1);
    expect(outTo(connId, '5511920000001')[0].data.text).toBe('Olá Ana! Ofertas da semana.');
    expect(outTo(connId, '5511920000002')).toHaveLength(0);
    // Mensagem de campanha não abre conversa na fila do atendimento.
    expect((await req(c, 'GET', '/api/conversations?tab=all')).json().conversations.filter((x: any) => x.status === 'open')).toHaveLength(0);
    // Cliente respondeu → conta como resposta.
    await sim(connId, { type: 'inbound', phone: '5511920000003', text: 'Quero saber mais' });
    await waitFor(async () => (await req(c, 'GET', `/api/campaigns/${id}`)).json().stats.replied === 1);
    const replied = (await req(c, 'GET', `/api/campaigns/${id}/recipients?status=replied`)).json().recipients;
    expect(replied.map((x: any) => x.phone)).toEqual(['5511920000003']);
    // Depois de disparada, o público e o texto não mudam mais.
    expect((await req(c, 'DELETE', `/api/campaigns/${id}`)).statusCode).toBe(200);
  });

  it('respeita a janela de horário, pausa/retoma/cancela e o limite mensal de campanhas', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988880002');
    await contact(c, '11 93000-0001');
    const mk = async (extra: object) => (await req(c, 'POST', '/api/campaigns', { name: 'Teste', connectionId: connId, body: 'Oi', ...extra })).json().id;
    // Janela fechada agora (1 minuto que já passou).
    const now = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(Date.now() - 3 * 3600_000));
    const closed = await mk({ windowStart: now, windowEnd: now === '00:00' ? '00:01' : now });
    expect((await req(c, 'POST', `/api/campaigns/${closed}/launch`, {})).statusCode).toBe(200);
    await tickCampaigns();
    const d = (await req(c, 'GET', `/api/campaigns/${closed}`)).json();
    expect(d.status).toBe('running');
    expect(d.pauseReason).toContain('Fora da janela');
    expect(d.stats.sent).toBe(0);
    expect((await req(c, 'POST', `/api/campaigns/${closed}/pause`, {})).statusCode).toBe(200);
    expect((await req(c, 'POST', `/api/campaigns/${closed}/resume`, {})).statusCode).toBe(200);
    expect((await req(c, 'POST', `/api/campaigns/${closed}/cancel`, {})).statusCode).toBe(200);
    expect((await req(c, 'POST', `/api/campaigns/${closed}/resume`, {})).statusCode).toBe(400);
    // Limite do plano: 1 campanha por mês (já usada acima).
    await systemPool.query(`UPDATE subscriptions SET custom_limits = '{"campaigns_month": 1}' WHERE tenant_id = $1`, [c.tenantId]);
    const second = await mk(allDay);
    expect((await req(c, 'POST', `/api/campaigns/${second}/launch`, {})).statusCode).toBe(402);
    // Agendada para o futuro não envia antes da hora.
    await systemPool.query(`UPDATE subscriptions SET custom_limits = '{}' WHERE tenant_id = $1`, [c.tenantId]);
    const later = await mk(allDay);
    expect((await req(c, 'POST', `/api/campaigns/${later}/launch`, { scheduledAt: new Date(Date.now() + 3600_000).toISOString() })).json().total).toBe(1);
    await tickCampaigns();
    expect((await req(c, 'GET', `/api/campaigns/${later}`)).json().status).toBe('scheduled');
  });

  it('cliente responde SAIR: descadastra, confirma e não recebe mais; VOLTAR recadastra', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988880003');
    const id = await contact(c, '11 94000-0001');
    const camp = (await req(c, 'POST', '/api/campaigns', { name: 'Aviso', connectionId: connId, body: 'Novidades!', ...allDay })).json().id;
    await req(c, 'POST', `/api/campaigns/${camp}/launch`, {});
    await runCampaignUntilDone(c, camp);
    await sim(connId, { type: 'inbound', phone: '5511940000001', text: 'SAIR' });
    await waitFor(async () => outTo(connId, '5511940000001').some(o => o.data.text.includes('não vai mais receber')));
    expect((await systemPool.query('SELECT opt_out FROM contacts WHERE id = $1', [id])).rows[0].opt_out).toBe(true);
    expect((await req(c, 'POST', '/api/campaigns/audience-preview', {})).json().total).toBe(0);
    // Não abriu atendimento por causa do "SAIR".
    expect((await req(c, 'GET', '/api/conversations?tab=all')).json().conversations.filter((x: any) => x.status === 'open')).toHaveLength(0);
    await sim(connId, { type: 'inbound', phone: '5511940000001', text: 'voltar' });
    await waitFor(async () => !(await systemPool.query('SELECT opt_out FROM contacts WHERE id = $1', [id])).rows[0].opt_out);
  });
});

describe('mensagens agendadas e acompanhamento', () => {
  it('agendada sai na hora; recorrente continua pendente para a próxima; cada um vê os seus', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988880004');
    const id = await contact(c, '11 95000-0001', { name: 'Dora' });
    const once = await req(c, 'POST', '/api/scheduled-messages', { contactId: id, connectionId: connId, body: 'Lembrete, {{primeiro_nome}}: sua consulta é amanhã.', sendAt: new Date().toISOString() });
    expect(once.statusCode, once.body).toBe(201);
    const weekly = (await req(c, 'POST', '/api/scheduled-messages', { contactId: id, connectionId: connId, body: 'Resumo semanal', sendAt: new Date().toISOString(), recurrence: 'weekly' })).json().id;
    const future = (await req(c, 'POST', '/api/scheduled-messages', { contactId: id, connectionId: connId, body: 'Futuro', sendAt: new Date(Date.now() + 86400_000).toISOString() })).json().id;
    expect((await req(c, 'POST', '/api/scheduled-messages', { contactId: id, body: 'x', sendAt: '2020-01-01T00:00:00Z' })).statusCode).toBe(400);
    await tickScheduled();
    await waitFor(async () => outTo(connId, '5511950000001').length === 2);
    expect(outTo(connId, '5511950000001').map(o => o.data.text)).toContain('Lembrete, Dora: sua consulta é amanhã.');
    const list = (await req(c, 'GET', '/api/scheduled-messages')).json().scheduled;
    expect(list.find((s: any) => s.id === once.json().id).status).toBe('sent');
    const w = list.find((s: any) => s.id === weekly);
    expect(w.status).toBe('pending');
    expect(new Date(w.sendAt).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    expect(list.find((s: any) => s.id === future).status).toBe('pending');
    // Atendente sem "ver todas" não enxerga agendamentos dos outros.
    const { addMember } = await import('./helpers.js');
    const att = await addMember(c, 'attendant');
    expect((await req({ ...c, token: att.token }, 'GET', '/api/scheduled-messages')).json().scheduled).toHaveLength(0);
    expect((await req({ ...c, token: att.token }, 'POST', `/api/scheduled-messages/${future}/cancel`, {})).statusCode).toBe(404);
    expect((await req(c, 'POST', `/api/scheduled-messages/${future}/cancel`, {})).statusCode).toBe(200);
  });

  it('acompanhamento "cliente não respondeu": envia uma vez por silêncio, e de novo só depois de nova resposta', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988880005');
    const rule = await req(c, 'POST', '/api/followup-rules', { name: 'Cutucar', trigger: 'no_reply', delayMinutes: 30, body: 'Oi {{primeiro_nome}}, ainda posso ajudar?' });
    expect(rule.statusCode, rule.body).toBe(201);
    const phone = '5511960000001';
    await sim(connId, { type: 'inbound', phone, pushName: 'Eva', text: 'qual o preço?' });
    const conv = await waitFor(async () => (await req(c, 'GET', '/api/conversations?tab=all')).json().conversations.find((x: any) => x.contact.phone === phone));
    await req(c, 'POST', `/api/conversations/${conv.id}/assign`, {});
    expect((await req(c, 'POST', `/api/conversations/${conv.id}/messages`, { text: 'R$ 100' })).statusCode).toBe(201);
    await waitFor(async () => outTo(connId, phone).length === 1);
    // Ainda não passou o tempo.
    await tickFollowups();
    expect(outTo(connId, phone)).toHaveLength(1);
    const age = () => systemPool.query(`UPDATE conversations SET last_message_at = now() - interval '40 minutes' WHERE id = $1`, [conv.id]);
    await age();
    await tickFollowups();
    await waitFor(async () => outTo(connId, phone).some(o => o.data.text === 'Oi Eva, ainda posso ajudar?'));
    await age();
    await tickFollowups();
    await new Promise(r => setTimeout(r, 300));
    expect(outTo(connId, phone).filter(o => o.data.text.startsWith('Oi Eva'))).toHaveLength(1);
    // Cliente respondeu e depois sumiu de novo → pode cutucar outra vez.
    await sim(connId, { type: 'inbound', phone, text: 'vou pensar' });
    await waitFor(async () => (await systemPool.query('SELECT last_inbound_at FROM conversations WHERE id = $1', [conv.id])).rows[0].last_inbound_at);
    await req(c, 'POST', `/api/conversations/${conv.id}/messages`, { text: 'Fico no aguardo' });
    await waitFor(async () => outTo(connId, phone).some(o => o.data.text.includes('Fico no aguardo')));
    await age();
    await tickFollowups();
    await waitFor(async () => outTo(connId, phone).filter(o => o.data.text.startsWith('Oi Eva')).length === 2);
  });

  it('feriados nas configurações de atendimento', async () => {
    const c = await signup('profissional');
    const cur = (await req(c, 'GET', '/api/settings/attendance')).json();
    expect(cur.holidays).toEqual([]);
    const r = await req(c, 'PUT', '/api/settings/attendance', { ...cur, holidays: [{ date: '2026-12-25', name: 'Natal' }] });
    expect(r.statusCode, r.body).toBe(200);
    expect((await req(c, 'GET', '/api/settings/attendance')).json().holidays).toEqual([{ date: '2026-12-25', name: 'Natal' }]);
    expect((await req(c, 'PUT', '/api/settings/attendance', { ...cur, holidays: [{ date: '25/12', name: 'x' }] })).statusCode).toBe(400);
  });
});
