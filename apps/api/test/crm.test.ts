import { describe, expect, it } from 'vitest';
import { systemPool } from '../src/db/pool.js';
import { parseCsv } from '../src/lib/csv.js';
import { addMember, auth, getApp, signup, type Company } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

const wa = useWaManager();

async function req(c: Company, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: auth(c.token), payload });
}

function multipart(fields: Record<string, string>, file: { name: string; mime: string; data: string }) {
  const boundary = '----crm' + Math.random().toString(16).slice(2);
  const parts = Object.entries(fields).map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  const body = `${parts}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n${file.data}\r\n--${boundary}--\r\n`;
  return { payload: Buffer.from(body, 'utf8'), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function tag(c: Company, name: string) {
  const r = await req(c, 'POST', '/api/tags', { name, color: '#10b981' });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

describe('contatos', () => {
  it('cadastro com etiquetas e campos personalizados validados; telefone duplicado é recusado', async () => {
    const c = await signup('profissional');
    const vip = await tag(c, 'Cliente VIP');
    expect((await req(c, 'POST', '/api/custom-fields', { entity: 'contact', key: 'produto', label: 'Produto de interesse', type: 'select', options: ['Notebook', 'Celular'] })).statusCode).toBe(201);
    expect((await req(c, 'POST', '/api/custom-fields', { entity: 'contact', key: 'ultima_compra', label: 'Última compra', type: 'date' })).statusCode).toBe(201);
    const bad = await req(c, 'POST', '/api/contacts', { name: 'X', phone: '11 98888-7777', customFields: { produto: 'Geladeira' } });
    expect(bad.statusCode).toBe(400);
    const r = await req(c, 'POST', '/api/contacts', {
      name: 'Joana', lastName: 'Lima', phone: '(11) 98888-7777', email: 'joana@exemplo.com', city: 'Campinas', state: 'SP',
      customFields: { produto: 'Notebook', ultima_compra: '05/10/2026' }, tagIds: [vip],
    });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ phone: '5511988887777', customFields: { produto: 'Notebook', ultima_compra: '2026-10-05' } });
    expect(r.json().tags.map((t: any) => t.name)).toEqual(['Cliente VIP']);
    expect((await req(c, 'POST', '/api/contacts', { name: 'Outra', phone: '11988887777' })).statusCode).toBe(409);
    const detail = (await req(c, 'GET', `/api/contacts/${r.json().id}`)).json();
    expect(detail.events.map((e: any) => e.type)).toEqual(expect.arrayContaining(['created', 'tag_added']));
  });

  it('filtros: etiqueta, responsável, campo personalizado, sem interação há N dias', async () => {
    const c = await signup('profissional');
    const t1 = await tag(c, 'Interessado');
    await req(c, 'POST', '/api/custom-fields', { entity: 'contact', key: 'tipo', label: 'Tipo', type: 'text' });
    const a = (await req(c, 'POST', '/api/contacts', { name: 'Ana', phone: '11911110001', tagIds: [t1], customFields: { tipo: 'lojista' } })).json();
    const b = (await req(c, 'POST', '/api/contacts', { name: 'Bruno', phone: '11911110002' })).json();
    await systemPool.query(`UPDATE contacts SET last_interaction_at = now() - interval '40 days' WHERE id = $1`, [b.id]);
    await systemPool.query(`UPDATE contacts SET last_interaction_at = now() WHERE id = $1`, [a.id]);
    const byTag = (await req(c, 'GET', `/api/contacts?tagIds=${t1}`)).json();
    expect(byTag.contacts.map((x: any) => x.name)).toEqual(['Ana']);
    const byCf = (await req(c, 'GET', '/api/contacts?cf=tipo:lojista')).json();
    expect(byCf.total).toBe(1);
    const inactive = (await req(c, 'GET', '/api/contacts?inactiveDays=30')).json();
    expect(inactive.contacts.map((x: any) => x.name)).toEqual(['Bruno']);
    const search = (await req(c, 'GET', '/api/contacts?q=911110002')).json();
    expect(search.contacts.map((x: any) => x.name)).toEqual(['Bruno']);
  });

  it('atendente comum não gerencia contatos, mas etiqueta pelo atendimento', async () => {
    const c = await signup('profissional');
    const at = await addMember(c, 'attendant');
    const vip = await tag(c, 'VIP');
    const ct = (await req(c, 'POST', '/api/contacts', { name: 'Carla', phone: '11922223333' })).json();
    const app = await getApp();
    expect((await app.inject({ method: 'GET', url: '/api/contacts', headers: auth(at.token) })).statusCode).toBe(403);
    const r = await app.inject({ method: 'PUT', url: `/api/contacts/${ct.id}/tags`, headers: auth(at.token), payload: { add: [vip] } });
    expect(r.statusCode).toBe(200);
    expect(r.json().tags[0].name).toBe('VIP');
  });

  it('importa CSV (cria, atualiza, aponta erros) e exporta CSV seguro para o Excel', async () => {
    const c = await signup('profissional');
    await tag(c, 'Feira 2026');
    await req(c, 'POST', '/api/custom-fields', { entity: 'contact', key: 'cpf', label: 'CPF', type: 'text' });
    await req(c, 'POST', '/api/contacts', { name: 'Existente', phone: '11933334444' });
    const csv = 'Nome;Telefone;E-mail;Cidade;Etiquetas;cpf\n'
      + 'Paulo Souza;(11) 93333-4444;paulo@x.com;Santos;Feira 2026;123\n'
      + 'Rita;21 97777-0000;rita@x.com;"Rio; Centro";Feira 2026;456\n'
      + 'Sem telefone válido;123;;;;\n'
      + '=CMD|calc;11 95555-0000;;;;\n';
    const mp = multipart({ overwrite: '0' }, { name: 'contatos.csv', mime: 'text/csv', data: csv });
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: '/api/contacts/import', headers: { ...auth(c.token), ...mp.headers }, payload: mp.payload });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ created: 2, updated: 1, skipped: 1 });
    expect(r.json().errors[0].error).toContain('Telefone inválido');
    const list = (await req(c, 'GET', '/api/contacts?sort=name')).json().contacts;
    const existing = list.find((x: any) => x.phone === '5511933334444');
    expect(existing.firstName).toBe('Existente');           // sem sobrescrever: nome antigo fica
    expect(existing.email).toBe('paulo@x.com');            // campos vazios são completados
    expect(existing.customFields.cpf).toBe('123');
    expect(list.find((x: any) => x.firstName === 'Rita').city).toBe('Rio; Centro');
    expect(list.filter((x: any) => x.tags.some((t: any) => t.name === 'Feira 2026'))).toHaveLength(2);

    const exp = await app.inject({ method: 'GET', url: '/api/contacts/export.csv', headers: auth(c.token) });
    expect(exp.headers['content-type']).toContain('text/csv');
    expect(exp.body.charCodeAt(0)).toBe(0xfeff);
    const rows = parseCsv(exp.body);
    expect(rows[0]).toContain('cpf');
    expect(rows.some(row => row[0] === "'=CMD|calc")).toBe(true);   // fórmula neutralizada
  });

  it('mescla duplicados: junta etiquetas, oportunidades e completa campos', async () => {
    const c = await signup('profissional');
    const t = await tag(c, 'Lead quente');
    const a = (await req(c, 'POST', '/api/contacts', { name: 'Marcos Dias', phone: '11944445555' })).json();
    const b = (await req(c, 'POST', '/api/contacts', { name: 'Marcos Dias', email: 'marcos@x.com', company: 'Dias Ltda', tagIds: [t] })).json();
    const pipe = (await req(c, 'GET', '/api/pipelines')).json().pipelines[0];
    await req(c, 'POST', '/api/deals', { pipelineId: pipe.id, contactId: b.id, title: 'Venda Marcos', valueCents: 50000 });
    const dups = (await req(c, 'GET', '/api/contacts/duplicates')).json().groups;
    expect(dups.some((g: any) => g.contacts.length === 2)).toBe(true);
    const m = await req(c, 'POST', '/api/contacts/merge', { keepId: a.id, mergeId: b.id });
    expect(m.statusCode).toBe(200);
    expect(m.json()).toMatchObject({ phone: '5511944445555', email: 'marcos@x.com', company: 'Dias Ltda', openDeals: 1 });
    expect(m.json().tags.map((x: any) => x.name)).toEqual(['Lead quente']);
    expect((await req(c, 'GET', `/api/contacts/${b.id}`)).statusCode).toBe(404);
    const other = (await req(c, 'POST', '/api/contacts', { name: 'Marcos Dias', phone: '11955556666' })).json();
    expect((await req(c, 'POST', '/api/contacts/merge', { keepId: a.id, mergeId: other.id })).statusCode).toBe(400);
  });

  it('exclusão (LGPD) apaga conversas e mensagens; exportação traz os dados', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    await sim(connId, { type: 'inbound', phone: '5511966667777', pushName: 'Titular', text: 'meus dados' });
    const conv = await waitFor(async () => (await req(c, 'GET', '/api/conversations')).json().conversations[0]);
    const contactId = conv.contact.id;
    const exp = (await req(c, 'GET', `/api/contacts/${contactId}/export`)).json();
    expect(exp.messages.map((m: any) => m.body)).toContain('meus dados');
    expect((await req(c, 'DELETE', `/api/contacts/${contactId}`)).statusCode).toBe(409);   // conversa aberta
    await req(c, 'POST', `/api/conversations/${conv.id}/close`, { sendClosingMessage: false });
    expect((await req(c, 'DELETE', `/api/contacts/${contactId}`)).statusCode).toBe(200);
    const left = (await systemPool.query('SELECT (SELECT count(*) FROM messages WHERE conversation_id = $1)::int AS m, (SELECT count(*) FROM conversations WHERE id = $1)::int AS c', [conv.id])).rows[0];
    expect(left).toEqual({ m: 0, c: 0 });
  });

  it('transfere a carteira de um vendedor para outro', async () => {
    const c = await signup('profissional');
    const s1 = await addMember(c, 'seller');
    const s2 = await addMember(c, 'seller');
    const members = (await req(c, 'GET', '/api/team/members')).json().members;
    const id1 = members.find((m: any) => m.email === s1.email).user_id;
    const id2 = members.find((m: any) => m.email === s2.email).user_id;
    await req(c, 'POST', '/api/contacts', { name: 'Um', phone: '11977770001', ownerUserId: id1 });
    await req(c, 'POST', '/api/contacts', { name: 'Dois', phone: '11977770002', ownerUserId: id1 });
    const r = (await req(c, 'POST', '/api/contacts/transfer-portfolio', { fromUserId: id1, toUserId: id2 })).json();
    expect(r.contacts).toBe(2);
    expect((await req(c, 'GET', `/api/contacts?ownerId=${id2}`)).json().total).toBe(2);
  });
});

describe('pipelines e oportunidades', () => {
  it('pipeline padrão, mover para ganho fecha a oportunidade e entra nos indicadores', async () => {
    const c = await signup('profissional');
    const { pipelines } = (await req(c, 'GET', '/api/pipelines')).json();
    expect(pipelines).toHaveLength(1);
    expect(pipelines[0].stages.map((s: any) => s.name)).toEqual(['Novo lead', 'Primeiro contato', 'Interessado', 'Negociação', 'Aguardando pagamento', 'Venda realizada', 'Pós-venda', 'Perdido']);
    const p = pipelines[0];
    const won = p.stages.find((s: any) => s.kind === 'won');
    const lost = p.stages.find((s: any) => s.kind === 'lost');
    const ct = (await req(c, 'POST', '/api/contacts', { name: 'Cliente', phone: '11988880000' })).json();
    const d1 = (await req(c, 'POST', '/api/deals', { pipelineId: p.id, contactId: ct.id, title: 'Notebook', valueCents: 350000, product: 'Notebook' })).json();
    expect(d1).toMatchObject({ stageName: 'Novo lead', status: 'open' });
    const d2 = (await req(c, 'POST', '/api/deals', { pipelineId: p.id, contactId: ct.id, title: 'Mouse', valueCents: 5000 })).json();
    const moved = (await req(c, 'PATCH', `/api/deals/${d1.id}`, { stageId: won.id })).json();
    expect(moved.status).toBe('won');
    expect(moved.closedAt).toBeTruthy();
    await req(c, 'PATCH', `/api/deals/${d2.id}`, { stageId: lost.id, lostReason: 'Preço' });
    const stats = (await req(c, 'GET', `/api/pipelines/${p.id}/stats`)).json();
    expect(stats).toMatchObject({ wonCount: 1, wonValueCents: 350000, lostCount: 1, conversionRate: 0.5, openCount: 0 });
    // Compra aparece no histórico do contato.
    expect((await req(c, 'GET', `/api/contacts/${ct.id}`)).json().purchases[0]).toMatchObject({ title: 'Notebook', valueCents: 350000 });
    const ev = (await req(c, 'GET', `/api/deals/${d2.id}`)).json().events;
    expect(ev[0]).toMatchObject({ type: 'stage_changed' });
    expect(ev[0].data.lostReason).toBe('Preço');
  });

  it('automação da etapa: etiqueta o contato e envia mensagem pelo WhatsApp', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    await sim(connId, { type: 'inbound', phone: '5511910101010', pushName: 'Lucas Prado', text: 'Quero orçamento' });
    const conv = await waitFor(async () => (await req(c, 'GET', '/api/conversations')).json().conversations[0]);
    const pago = await tag(c, 'Aguardando pagamento');
    const p = (await req(c, 'GET', '/api/pipelines')).json().pipelines[0];
    const stages = p.stages.map((s: any) => (s.name === 'Aguardando pagamento'
      ? { ...s, automation: { addTagIds: [pago], removeTagIds: [], message: 'Oi {{primeiro_nome}}, seu pedido está aguardando pagamento.' } }
      : s));
    expect((await req(c, 'PUT', `/api/pipelines/${p.id}`, { name: p.name, stages })).statusCode).toBe(200);
    const d = (await req(c, 'POST', '/api/deals', { pipelineId: p.id, contactId: conv.contact.id, title: 'Orçamento Lucas' })).json();
    const target = p.stages.find((s: any) => s.name === 'Aguardando pagamento');
    await req(c, 'PATCH', `/api/deals/${d.id}`, { stageId: target.id });
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.text === 'Oi Lucas, seu pedido está aguardando pagamento.'));
    const contact = (await req(c, 'GET', `/api/contacts/${conv.contact.id}`)).json().contact;
    expect(contact.tags.map((t: any) => t.name)).toContain('Aguardando pagamento');
  });

  it('não remove etapa com oportunidades; outra empresa não vê nada; plano sem CRM é bloqueado', async () => {
    const c = await signup('profissional');
    const other = await signup('profissional');
    const p = (await req(c, 'GET', '/api/pipelines')).json().pipelines[0];
    const ct = (await req(c, 'POST', '/api/contacts', { name: 'Z', phone: '11900001234' })).json();
    const d = (await req(c, 'POST', '/api/deals', { pipelineId: p.id, contactId: ct.id, title: 'Teste' })).json();
    const without = p.stages.filter((s: any) => s.id !== d.stageId);
    expect((await req(c, 'PUT', `/api/pipelines/${p.id}`, { name: p.name, stages: without })).statusCode).toBe(409);
    expect((await req(other, 'GET', `/api/deals/${d.id}`)).statusCode).toBe(404);
    expect((await req(other, 'GET', `/api/contacts/${ct.id}`)).statusCode).toBe(404);
    expect((await req(other, 'PATCH', `/api/deals/${d.id}`, { title: 'invadido' })).statusCode).toBe(404);
    expect((await req(other, 'POST', '/api/deals', { pipelineId: p.id, contactId: ct.id, title: 'x' })).statusCode).toBe(400);
    expect((await req(other, 'GET', '/api/contacts')).json().total).toBe(0);
    // Desliga o recurso CRM no plano da empresa: rotas do pipeline respondem "não incluído".
    await systemPool.query(`UPDATE subscriptions SET custom_features = '{"crm": false}' WHERE tenant_id = $1`, [c.tenantId]);
    const blocked = await req(c, 'GET', '/api/pipelines');
    expect(blocked.statusCode).toBe(402);
  });
});
