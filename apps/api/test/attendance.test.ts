import { describe, expect, it } from 'vitest';
import { io as ioClient } from 'socket.io-client';
import { systemPool } from '../src/db/pool.js';
import { touchPresence, clearPresence } from '../src/services/presence.js';
import { runAutoClose, runDistribution } from '../src/services/attendance-jobs.js';
import { addMember, auth, getApp, signup, uniq, type Company } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

const wa = useWaManager();

async function userIdOf(c: Company, email: string): Promise<string> {
  const app = await getApp();
  const m = (await app.inject({ method: 'GET', url: '/api/team/members', headers: auth(c.token) })).json().members;
  return m.find((x: any) => x.email === email).user_id;
}

async function department(c: Company, name: string, memberIds: string[], extra: object = {}) {
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/departments', headers: auth(c.token), payload: { name, memberIds, ...extra } });
  expect(r.statusCode).toBe(201);
  return r.json().id as string;
}

async function agent(c: Company, roleKey = 'attendant') {
  const m = await addMember(c, roleKey);
  return { ...m, userId: await userIdOf(c, m.email) };
}

async function list(token: string, tab = 'all') {
  const app = await getApp();
  const r = await app.inject({ method: 'GET', url: `/api/conversations?tab=${tab}`, headers: auth(token) });
  expect(r.statusCode).toBe(200);
  return r.json().conversations as any[];
}

async function post(token: string, url: string, payload: object = {}) {
  const app = await getApp();
  return app.inject({ method: 'POST', url, headers: auth(token), payload });
}

/** Empresa com número conectado e uma conversa recebida de um cliente. */
async function scenario(phone = `55119${Math.floor(10000000 + Math.random() * 89999999)}`) {
  const c = await signup('empresarial');
  const connId = await connectedNumber(wa.manager, c);
  return { c, connId, phone };
}

async function inbound(c: Company, connId: string, phone: string, text = 'Olá') {
  await sim(connId, { type: 'inbound', phone, pushName: 'Cliente Silva', text });
  return waitFor(async () => (await list(c.token)).find(x => x.contact.phone === phone));
}

describe('visibilidade das conversas', () => {
  it('atendente vê só as do seu departamento e sem dono; não vê as de outros', async () => {
    const { c, connId, phone } = await scenario();
    const ana = await agent(c);
    const bia = await agent(c);
    const vendas = await department(c, 'Vendas', [ana.userId], { distribution: 'manual' });
    await department(c, 'Suporte', [bia.userId], { distribution: 'manual' });
    const conv = await inbound(c, connId, phone);
    await post(c.token, `/api/conversations/${conv.id}/transfer`, { departmentId: vendas });

    expect((await list(ana.token)).map(x => x.id)).toContain(conv.id);
    expect((await list(bia.token)).map(x => x.id)).not.toContain(conv.id);
    const app = await getApp();
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/messages`, headers: auth(bia.token) })).statusCode).toBe(404);

    // Ana assume: outra atendente do mesmo departamento deixa de ver.
    const ana2 = await agent(c);
    await app.inject({ method: 'PUT', url: `/api/departments/${vendas}`, headers: auth(c.token), payload: { name: 'Vendas', distribution: 'manual', memberIds: [ana.userId, ana2.userId] } });
    expect((await post(ana.token, `/api/conversations/${conv.id}/assign`)).statusCode).toBe(200);
    expect((await list(ana2.token)).map(x => x.id)).not.toContain(conv.id);

    // Supervisor (ver outros + outros departamentos) vê; conversa privada: só responsável e gestão.
    const sup = await agent(c, 'supervisor');
    expect((await list(sup.token)).map(x => x.id)).toContain(conv.id);
    const app2 = await getApp();
    expect((await app2.inject({ method: 'PATCH', url: `/api/conversations/${conv.id}`, headers: auth(ana.token), payload: { isPrivate: true } })).statusCode).toBe(200);
    expect((await list(sup.token)).map(x => x.id)).not.toContain(conv.id);
    expect((await list(c.token)).map(x => x.id)).toContain(conv.id);   // administrador
  });

  it('não responde conversa de outro atendente; responder sem dono assume', async () => {
    const { c, connId, phone } = await scenario();
    const ana = await agent(c, 'supervisor');
    const bia = await agent(c, 'supervisor');
    const conv = await inbound(c, connId, phone);
    const r = await post(ana.token, `/api/conversations/${conv.id}/messages`, { text: 'Olá, sou a Ana' });
    expect(r.statusCode).toBe(201);
    const after = (await list(c.token)).find(x => x.id === conv.id);
    expect(after.assignedUser.id).toBe(ana.userId);
    expect(after.handler).toBe('human');
    const blocked = await post(bia.token, `/api/conversations/${conv.id}/messages`, { text: 'Oi, sou a Bia' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toBe('assigned_to_other');
  });
});

describe('distribuição e transferência', () => {
  it('transferência para departamento distribui para quem está online, disponível e com menos conversas', async () => {
    const { c, connId } = await scenario();
    const a1 = await agent(c);
    const a2 = await agent(c);
    const a3 = await agent(c);
    const dept = await department(c, 'Financeiro', [a1.userId, a2.userId, a3.userId], { distribution: 'least_busy' });
    await touchPresence(c.tenantId, a1.userId);
    await touchPresence(c.tenantId, a2.userId);
    // a3 está offline; a2 entra em pausa.
    const app = await getApp();
    await app.inject({ method: 'PUT', url: '/api/me/availability', headers: auth(a2.token), payload: { availability: 'paused' } });
    const conv = await inbound(c, connId, '5511900002222', 'Preciso da segunda via do boleto');
    const t = await post(c.token, `/api/conversations/${conv.id}/transfer`, { departmentId: dept, note: 'Cliente quer boleto' });
    expect(t.statusCode).toBe(200);
    expect(t.json().assignedUser.id).toBe(a1.userId);
    expect(t.json().transferPending).toBe(true);
    // Mensagem de transferência (padrão) chega ao cliente com o nome do departamento.
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.text?.includes('Financeiro')));
    // Linha do tempo registra.
    const ev = (await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/events`, headers: auth(c.token) })).json().events;
    expect(ev.map((e: any) => e.type)).toEqual(expect.arrayContaining(['transferred', 'assigned']));
    // A nota da transferência fica nas notas internas.
    const notes = (await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/notes`, headers: auth(a1.token) })).json().notes;
    expect(notes[0].body).toContain('Cliente quer boleto');
    // Próxima conversa vai para o outro disponível? a2 em pausa, a3 offline: continua com a1.
    const conv2 = await inbound(c, connId, '5511900003333');
    expect((await post(c.token, `/api/conversations/${conv2.id}/transfer`, { departmentId: dept })).json().assignedUser.id).toBe(a1.userId);
    await clearPresence(c.tenantId, a1.userId);
  });

  it('sem ninguém disponível: aviso de fila uma vez; quando alguém entra, a fila distribui', async () => {
    const { c, connId } = await scenario();
    const a1 = await agent(c);
    const dept = await department(c, 'Suporte', [a1.userId], { waitingMessage: 'Olá {{primeiro_nome}}, você está na fila do {{departamento}}.' });
    const conv = await inbound(c, connId, '5511900004444');
    const t = await post(c.token, `/api/conversations/${conv.id}/transfer`, { departmentId: dept });
    expect(t.json().assignedUser).toBeNull();
    expect(t.json().handler).toBe('waiting');
    await waitFor(async () => wa.outbox.find(o => o.data.text === 'Olá Cliente, você está na fila do Suporte.'));
    await touchPresence(c.tenantId, a1.userId);
    await runDistribution();
    const now = (await list(c.token)).find(x => x.id === conv.id);
    expect(now.assignedUser?.id).toBe(a1.userId);
    expect(wa.outbox.filter(o => o.data.text?.includes('você está na fila')).length).toBe(1);
    await clearPresence(c.tenantId, a1.userId);
  });

  it('departamento padrão recebe as conversas novas automaticamente', async () => {
    const { c, connId } = await scenario();
    const a1 = await agent(c);
    const dept = await department(c, 'Atendimento', [a1.userId]);
    const app = await getApp();
    const cur = (await app.inject({ method: 'GET', url: '/api/settings/attendance', headers: auth(c.token) })).json();
    expect((await app.inject({ method: 'PUT', url: '/api/settings/attendance', headers: auth(c.token), payload: { ...cur, defaultDepartmentId: dept } })).statusCode).toBe(200);
    await touchPresence(c.tenantId, a1.userId);
    const conv = await inbound(c, connId, '5511900005555');
    const fresh = await waitFor(async () => (await list(c.token)).find(x => x.id === conv.id && x.assignedUser));
    expect(fresh.department.id).toBe(dept);
    expect(fresh.assignedUser.id).toBe(a1.userId);
    await clearPresence(c.tenantId, a1.userId);
  });
});

describe('ciclo da conversa', () => {
  it('finalizar envia mensagem de encerramento; reabrir volta para quem reabriu; abas contam certo', async () => {
    const { c, connId } = await scenario();
    const app = await getApp();
    const cur = (await app.inject({ method: 'GET', url: '/api/settings/attendance', headers: auth(c.token) })).json();
    await app.inject({ method: 'PUT', url: '/api/settings/attendance', headers: auth(c.token), payload: { ...cur, closingMessage: 'Obrigado, {{primeiro_nome}}! Atendimento encerrado.' } });
    const conv = await inbound(c, connId, '5511900006666');
    let counts = (await app.inject({ method: 'GET', url: '/api/conversations/counts', headers: auth(c.token) })).json();
    expect(counts.unassigned).toBe(1);
    await post(c.token, `/api/conversations/${conv.id}/assign`);
    await app.inject({ method: 'PATCH', url: `/api/conversations/${conv.id}`, headers: auth(c.token), payload: { priority: true, onHold: true } });
    counts = (await app.inject({ method: 'GET', url: '/api/conversations/counts', headers: auth(c.token) })).json();
    expect(counts).toMatchObject({ mine: 1, priority: 1, on_hold: 1, unassigned: 0 });
    const closed = await post(c.token, `/api/conversations/${conv.id}/close`);
    expect(closed.json().status).toBe('closed');
    await waitFor(async () => wa.outbox.find(o => o.data.text === 'Obrigado, Cliente! Atendimento encerrado.'));
    expect((await list(c.token, 'closed')).map(x => x.id)).toContain(conv.id);
    expect((await list(c.token)).map(x => x.id)).not.toContain(conv.id);
    const reopened = await post(c.token, `/api/conversations/${conv.id}/reopen`);
    expect(reopened.json()).toMatchObject({ status: 'open', handler: 'human' });
  });

  it('cliente que volta depois de finalizada abre conversa nova', async () => {
    const { c, connId } = await scenario();
    const conv = await inbound(c, connId, '5511900007777');
    await post(c.token, `/api/conversations/${conv.id}/close`);
    await sim(connId, { type: 'inbound', phone: '5511900007777', text: 'Voltei' });
    const fresh = await waitFor(async () => (await list(c.token)).find(x => x.contact.phone === '5511900007777'));
    expect(fresh.id).not.toBe(conv.id);
  });

  it('finaliza sozinha conversas paradas além do limite configurado', async () => {
    const { c, connId } = await scenario();
    const app = await getApp();
    const cur = (await app.inject({ method: 'GET', url: '/api/settings/attendance', headers: auth(c.token) })).json();
    await app.inject({ method: 'PUT', url: '/api/settings/attendance', headers: auth(c.token), payload: { ...cur, autoCloseHours: 2, autoCloseMessage: 'Encerramos por inatividade.' } });
    const conv = await inbound(c, connId, '5511900008888');
    await systemPool.query(`UPDATE conversations SET last_message_at = now() - interval '3 hours' WHERE id = $1`, [conv.id]);
    await runAutoClose();
    expect((await list(c.token, 'closed')).map(x => x.id)).toContain(conv.id);
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.text === 'Encerramos por inatividade.'));
  });

  it('abrir a conversa manda a confirmação de leitura ao cliente', async () => {
    const { c, connId } = await scenario();
    await sim(connId, { type: 'inbound', phone: '5511900009999', text: 'um', waMessageId: 'LER1' });
    await sim(connId, { type: 'inbound', phone: '5511900009999', text: 'dois', waMessageId: 'LER2' });
    const conv = await waitFor(async () => (await list(c.token)).find(x => x.contact.phone === '5511900009999' && x.unreadCount === 2));
    await post(c.token, `/api/conversations/${conv.id}/read`);
    const r = await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.read));
    expect([...r.data.read].sort()).toEqual(['LER1', 'LER2']);
  });
});

describe('notas e respostas rápidas', () => {
  it('notas acompanham o contato; só o autor (ou a gestão) apaga; outra empresa não vê', async () => {
    const { c, connId } = await scenario();
    const ana = await agent(c, 'supervisor');
    const other = await signup();
    const conv = await inbound(c, connId, '5511911110000');
    const app = await getApp();
    const n = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/notes`, headers: auth(c.token), payload: { body: 'Cliente VIP, prefere WhatsApp' } });
    expect(n.statusCode).toBe(201);
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${n.json().id}`, headers: auth(ana.token) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/notes`, headers: auth(other.token) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/notes/${n.json().id}`, headers: auth(other.token) })).statusCode).toBe(404);
    // Conversa nova do mesmo contato continua vendo a nota.
    await post(c.token, `/api/conversations/${conv.id}/close`);
    await sim(connId, { type: 'inbound', phone: '5511911110000', text: 'oi de novo' });
    const fresh = await waitFor(async () => (await list(c.token)).find(x => x.contact.phone === '5511911110000'));
    const notes = (await app.inject({ method: 'GET', url: `/api/conversations/${fresh.id}/notes`, headers: auth(c.token) })).json().notes;
    expect(notes.map((x: any) => x.body)).toContain('Cliente VIP, prefere WhatsApp');
  });

  it('respostas rápidas: escopos, variáveis e envio', async () => {
    const { c, connId } = await scenario();
    const att = await agent(c);
    const app = await getApp();
    // Atendente não cria resposta da equipe, só pessoal.
    expect((await app.inject({ method: 'POST', url: '/api/quick-replies', headers: auth(att.token), payload: { shortcut: 'oi', body: 'x', scope: 'team' } })).statusCode).toBe(403);
    const mine = await app.inject({ method: 'POST', url: '/api/quick-replies', headers: auth(att.token), payload: { shortcut: 'meu', body: 'Pessoal da atendente', scope: 'personal' } });
    expect(mine.statusCode).toBe(201);
    const team = await app.inject({ method: 'POST', url: '/api/quick-replies', headers: auth(c.token), payload: { shortcut: 'pagamento', body: '{{saudacao}}, {{primeiro_nome}}! Sou {{atendente}} da {{empresa}}.', scope: 'team', category: 'Financeiro' } });
    expect(team.statusCode).toBe(201);
    const dup = await app.inject({ method: 'POST', url: '/api/quick-replies', headers: auth(c.token), payload: { shortcut: 'pagamento', body: 'outra', scope: 'team' } });
    expect(dup.statusCode).toBe(409);
    // O administrador não vê a resposta pessoal da atendente.
    const adminList = (await app.inject({ method: 'GET', url: '/api/quick-replies', headers: auth(c.token) })).json().quickReplies;
    expect(adminList.map((q: any) => q.shortcut)).toEqual(['pagamento']);
    const attList = (await app.inject({ method: 'GET', url: '/api/quick-replies', headers: auth(att.token) })).json().quickReplies;
    expect(attList.map((q: any) => q.shortcut).sort()).toEqual(['meu', 'pagamento']);

    const conv = await inbound(c, connId, '5511922220000');
    const rendered = (await app.inject({ method: 'GET', url: `/api/quick-replies/${team.json().id}/render?conversationId=${conv.id}`, headers: auth(c.token) })).json().text;
    expect(rendered).toMatch(/^(Bom dia|Boa tarde|Boa noite), Cliente! Sou Dono da Empresa/);
    const sent = await post(c.token, `/api/conversations/${conv.id}/quick-reply/${team.json().id}`);
    expect(sent.statusCode).toBe(201);
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.text?.includes(', Cliente! Sou Dono da')));
  });
});

describe('tempo real com visibilidade', () => {
  it('mensagem de conversa de outro departamento não chega para quem não pode ver', async () => {
    const { c, connId } = await scenario();
    const ana = await agent(c);
    const bia = await agent(c);
    const vendas = await department(c, 'Vendas', [ana.userId], { distribution: 'manual' });
    await department(c, 'Suporte', [bia.userId], { distribution: 'manual' });
    const conv = await inbound(c, connId, '5511933330000');
    await post(c.token, `/api/conversations/${conv.id}/transfer`, { departmentId: vendas });

    const app = await getApp();
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const got = { ana: [] as any[], bia: [] as any[] };
    const connect = (token: string, bucket: any[]) => new Promise<ReturnType<typeof ioClient>>((resolve, reject) => {
      const s = ioClient(`http://127.0.0.1:${port}`, { path: '/api/socket.io', auth: { token }, transports: ['websocket'] });
      s.on('message.created', m => bucket.push(m));
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    const sa = await connect(ana.token, got.ana);
    const sb = await connect(bia.token, got.bia);
    await sim(connId, { type: 'inbound', phone: '5511933330000', text: 'segredo de vendas' });
    await waitFor(async () => got.ana.find(m => m.body === 'segredo de vendas'));
    await new Promise(r => setTimeout(r, 300));
    expect(got.bia.find(m => m.body === 'segredo de vendas')).toBeUndefined();
    sa.close(); sb.close();
  });
});

describe('departamentos', () => {
  it('não exclui departamento com conversas abertas; membros só da própria empresa', async () => {
    const { c, connId } = await scenario();
    const other = await signup();
    const otherUser = await userIdOf(other, other.email);
    const app = await getApp();
    const bad = await app.inject({ method: 'POST', url: '/api/departments', headers: auth(c.token), payload: { name: 'X', memberIds: [otherUser] } });
    expect(bad.statusCode).toBe(400);
    const dept = await department(c, `Pós-venda ${uniq()}`, []);
    const conv = await inbound(c, connId, '5511944440000');
    await post(c.token, `/api/conversations/${conv.id}/transfer`, { departmentId: dept });
    expect((await app.inject({ method: 'DELETE', url: `/api/departments/${dept}`, headers: auth(c.token) })).statusCode).toBe(409);
    // Atendente não gerencia departamentos.
    const att = await agent(c);
    expect((await app.inject({ method: 'POST', url: '/api/departments', headers: auth(att.token), payload: { name: 'Y' } })).statusCode).toBe(403);
  });
});

