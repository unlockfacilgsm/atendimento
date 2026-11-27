import { describe, expect, it } from 'vitest';
import type { BotGraph } from '@plataforma/shared';
import { systemPool } from '../src/db/pool.js';
import { matchMenu, runBot, startState, validateAnswer, type BotIO } from '../src/services/bot/engine.js';
import { runBotTimers } from '../src/services/attendance-jobs.js';
import { auth, getApp, signup, type Company } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

// ================================================================= motor (sem banco)
function fakeIO(now = new Date('2026-11-25T15:00:00Z')) {
  const out: string[] = [];
  const io: BotIO = {
    timezone: 'America/Sao_Paulo', now: () => now,
    baseValues: async () => ({ nome: 'Ana Souza', primeiro_nome: 'Ana' }),
    sendText: async t => { out.push(t); }, sendMedia: async () => { out.push('[mídia]'); },
    addTag: async id => { out.push(`+tag:${id}`); }, removeTag: async id => { out.push(`-tag:${id}`); }, addNote: async () => {},
    setPriority: async () => {}, rate: async s => { out.push(`nota:${s}`); },
    transferDepartment: async id => { out.push(`dept:${id}`); }, transferAgent: async () => { out.push('agente'); }, transferAi: async id => { out.push(`ia:${id}`); }, close: async () => { out.push('fim'); },
    contact: async () => ({ name: 'Ana', phone: '', email: '', company: '', city: '', state: '', customFields: { tipo: 'lojista' }, tagIds: ['vip'], hasPurchase: true, isRegistered: true }),
    departmentHours: async () => null, loadFlow: async () => null, log: async () => {},
  };
  return { io, out };
}

const g = (nodes: BotGraph['nodes'], edges: [string, string, string][]): BotGraph =>
  ({ nodes: [{ id: 'start', type: 'start', position: { x: 0, y: 0 }, data: {} }, ...nodes], edges: edges.map(([source, sourceHandle, target], i) => ({ id: `e${i}`, source, sourceHandle, target })) });
const n = (id: string, type: any, data: any = {}) => ({ id, type, position: { x: 0, y: 0 }, data });

describe('motor do chatbot', () => {
  it('menu entende número, texto da opção e palavra-chave', () => {
    const opts = [{ id: 'a', label: 'Comercial', keywords: 'comprar, orçamento' }, { id: 'b', label: 'Suporte técnico' }];
    expect(matchMenu(opts, '1')).toBe('a');
    expect(matchMenu(opts, 'opção 2')).toBe('b');
    expect(matchMenu(opts, 'suporte')).toBe('b');
    expect(matchMenu(opts, 'quero fazer um orcamento')).toBe('a');
    expect(matchMenu(opts, '9')).toBeNull();
    expect(matchMenu(opts, 'bom dia')).toBeNull();
  });

  it('valida respostas (e-mail, número, telefone, data)', () => {
    expect(validateAnswer('email', 'Ana@X.com')).toBe('ana@x.com');
    expect(validateAnswer('email', 'ana@')).toBeNull();
    expect(validateAnswer('number', '1.234,50')).toBe('1234.50');
    expect(validateAnswer('phone', '(11) 91234-5678')).toBe('11912345678');
    expect(validateAnswer('date', '5/3/2026')).toBe('05/03/2026');
  });

  it('menu: resposta inválida repete e depois segue pela saída "inválida"', async () => {
    const graph = g([n('m', 'menu', { text: 'Olá {{primeiro_nome}}', options: [{ id: 'o1', label: 'Vendas' }], maxRetries: 1, invalidText: 'Não entendi' }), n('x', 'send_text', { text: 'inválido!' }), n('v', 'send_text', { text: 'vendas!' })],
      [['start', 'next', 'm'], ['m', 'invalid', 'x'], ['m', 'o1', 'v']]);
    const { io, out } = fakeIO();
    let r = await runBot(graph, startState(graph, { chatbotId: null, versionId: null }), { type: 'start' }, io);
    expect(r.status).toBe('waiting_input');
    expect(out[0]).toBe('Olá Ana\n\n*1* - Vendas');
    r = await runBot(graph, r.state, { type: 'message', text: 'hã?' }, io);
    expect(r.status).toBe('waiting_input');
    expect(out.at(-1)).toBe('Não entendi');
    r = await runBot(graph, r.state, { type: 'message', text: 'de novo?' }, io);
    expect(r.status).toBe('finished');
    expect(out.at(-1)).toBe('inválido!');
  });

  it('pergunta guarda a resposta; condição e palavra-chave desviam; variáveis no texto', async () => {
    const graph = g([
      n('ask', 'ask', { text: 'Seu e-mail?', saveAs: 'email', validate: 'email', maxRetries: 2, invalidText: 'E-mail inválido' }),
      n('cond', 'condition', { match: 'all', rules: [{ source: 'tag', op: 'has', value: 'vip' }, { source: 'contact', key: 'tipo', op: 'equals', value: 'LOJISTA' }] }),
      n('kw', 'keyword', { groups: [{ id: 'g1', label: 'preço', keywords: 'preço, valor' }] }),
      n('ok', 'send_text', { text: 'Obrigado {{primeiro_nome}}, enviamos para {{email}}.' }),
      n('no', 'send_text', { text: 'não vip' }),
    ], [['start', 'next', 'ask'], ['ask', 'next', 'cond'], ['cond', 'true', 'ok'], ['cond', 'false', 'no']]);
    const { io, out } = fakeIO();
    let r = await runBot(graph, startState(graph, { chatbotId: null, versionId: null }), { type: 'start' }, io);
    r = await runBot(graph, r.state, { type: 'message', text: 'errado' }, io);
    expect(out.at(-1)).toBe('E-mail inválido');
    r = await runBot(graph, r.state, { type: 'message', text: 'ana@loja.com' }, io);
    expect(r.status).toBe('finished');
    expect(out.at(-1)).toBe('Obrigado Ana, enviamos para ana@loja.com.');
  });

  it('pausa vira espera com prazo; sem resposta segue pela saída "sem resposta"', async () => {
    const graph = g([n('d', 'delay', { amount: 10, unit: 'minutes' }), n('w', 'wait_reply', { timeoutMinutes: 30 }), n('t', 'send_text', { text: 'Ainda está aí?' })],
      [['start', 'next', 'd'], ['d', 'next', 'w'], ['w', 'timeout', 't']]);
    const { io, out } = fakeIO();
    let r = await runBot(graph, startState(graph, { chatbotId: null, versionId: null }), { type: 'start' }, io);
    expect(r.status).toBe('waiting_timer');
    expect(new Date(r.state.waiting!.until!).toISOString()).toBe('2026-11-25T15:10:00.000Z');
    r = await runBot(graph, r.state, { type: 'message', text: 'oi' }, io);   // escreveu durante a pausa: continua pausado
    expect(r.status).toBe('waiting_timer');
    r = await runBot(graph, r.state, { type: 'timeout' }, io);
    expect(r.status).toBe('waiting_input');
    r = await runBot(graph, r.state, { type: 'timeout' }, io);
    expect(out.at(-1)).toBe('Ainda está aí?');
  });

  it('ciclo infinito é interrompido com erro claro', async () => {
    const graph = g([n('a', 'set_variable', { name: 'x', value: '1' }), n('b', 'set_variable', { name: 'y', value: '2' })], [['start', 'next', 'a'], ['a', 'next', 'b'], ['b', 'next', 'a']]);
    const r = await runBot(graph, startState(graph, { chatbotId: null, versionId: null }), { type: 'start' }, fakeIO().io);
    expect(r.status).toBe('error');
    expect(r.error).toContain('possível ciclo');
  });
});

// ================================================================= de ponta a ponta (WhatsApp simulado)
const wa = useWaManager();

async function req(c: Company, method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: auth(c.token), payload });
}

async function botWith(c: Company, graph: BotGraph, trigger: object = { type: 'new_conversation' }) {
  const id = (await req(c, 'POST', '/api/chatbots', { name: `Robô ${Math.random().toString(36).slice(2, 6)}`, template: 'blank' })).json().id;
  expect((await req(c, 'PUT', `/api/chatbots/${id}/draft`, { graph })).statusCode).toBe(200);
  const p = await req(c, 'POST', `/api/chatbots/${id}/publish`, {});
  expect(p.statusCode, p.body).toBe(200);
  expect((await req(c, 'PUT', `/api/chatbots/${id}`, { name: 'Robô', trigger })).statusCode).toBe(200);
  expect((await req(c, 'POST', `/api/chatbots/${id}/active`, { active: true })).statusCode).toBe(200);
  return id as string;
}

const sent = (connId: string, pred: (t: string) => boolean) => waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.text && pred(o.data.text)));
const conv = async (c: Company, phone: string) => waitFor(async () => (await req(c, 'GET', '/api/conversations?tab=all')).json().conversations.find((x: any) => x.contact.phone === phone));

describe('chatbot no atendimento', () => {
  it('publicação valida o fluxo e recusa referências de outra empresa', async () => {
    const c = await signup('profissional');
    const other = await signup('profissional');
    const foreignTag = (await req(other, 'POST', '/api/tags', { name: 'Alheia' })).json().id;
    const id = (await req(c, 'POST', '/api/chatbots', { name: 'Teste', template: 'blank' })).json().id;
    await req(c, 'PUT', `/api/chatbots/${id}/draft`, { graph: g([n('t', 'send_text', { text: '' }), n('tg', 'add_tag', { tagId: foreignTag })], [['start', 'next', 't'], ['t', 'next', 'tg']]) });
    const bad = await req(c, 'POST', `/api/chatbots/${id}/publish`, {});
    expect(bad.statusCode).toBe(400);
    const msgs = bad.json().details.errors.map((e: any) => e.message).join(' | ');
    expect(msgs).toContain('escreva a mensagem');
    expect(msgs).toContain('etiqueta');
    expect((await req(c, 'POST', `/api/chatbots/${id}/active`, { active: true })).statusCode).toBe(400);   // sem publicar não ativa
    expect((await req(other, 'GET', `/api/chatbots/${id}`)).statusCode).toBe(404);
  });

  it('conversa nova: menu → opção "atendente" → robô termina e passa para as pessoas', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    const id = (await req(c, 'POST', '/api/chatbots', { name: 'Boas-vindas', template: 'menu' })).json().id;
    expect((await req(c, 'POST', `/api/chatbots/${id}/publish`, {})).statusCode).toBe(200);
    await req(c, 'PUT', `/api/chatbots/${id}`, { name: 'Boas-vindas', trigger: { type: 'new_conversation' } });
    await req(c, 'POST', `/api/chatbots/${id}/active`, { active: true });

    await sim(connId, { type: 'inbound', phone: '5511970000001', pushName: 'Bruna Costa', text: 'Oi' });
    await sent(connId, t => t.includes('Bruna! Como podemos ajudar?') && t.includes('*4* - Falar com atendente'));
    expect((await conv(c, '5511970000001')).handler).toBe('bot');
    await sim(connId, { type: 'inbound', phone: '5511970000001', text: '4' });
    await sent(connId, t => t === 'Certo! Já vou chamar um atendente para você. 😊');
    const after = await waitFor(async () => { const x = await conv(c, '5511970000001'); return x.handler === 'waiting' ? x : null; });
    expect(after.assignedUser).toBeNull();
    // Mensagens do robô aparecem identificadas como "robô".
    const msgs = (await req(c, 'GET', `/api/conversations/${after.id}/messages`)).json().messages;
    expect(msgs.filter((m: any) => m.senderType === 'bot').length).toBe(2);
    // Ordem: a mensagem do cliente vem antes da resposta do robô (mesma transação).
    expect(msgs.map((m: any) => m.senderType)).toEqual(['contact', 'bot', 'contact', 'bot']);
    // Histórico de execução.
    const sessions = (await req(c, 'GET', `/api/chatbots/${id}/sessions`)).json().sessions;
    expect(sessions[0]).toMatchObject({ status: 'finished', contact_name: 'Bruna Costa' });
    const steps = (await req(c, 'GET', `/api/bot-sessions/${sessions[0].id}/steps`)).json().steps;
    expect(steps.map((s: any) => s.outcome)).toEqual(expect.arrayContaining(['waiting', 'o4']));
  });

  it('opção do menu transfere para departamento; robô e pessoa nunca respondem juntos', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    const dept = (await req(c, 'POST', '/api/departments', { name: 'Financeiro', distribution: 'manual' })).json().id;
    await botWith(c, g([
      n('m', 'menu', { text: 'Escolha', options: [{ id: 'f', label: 'Financeiro' }, { id: 'o', label: 'Outros' }], maxRetries: 1 }),
      n('t', 'transfer_department', { departmentId: dept, message: 'Transferindo para o financeiro…' }),
    ], [['start', 'next', 'm'], ['m', 'f', 't']]));
    await sim(connId, { type: 'inbound', phone: '5511970000002', text: 'bom dia' });
    await sent(connId, t => t.startsWith('Escolha'));
    await sim(connId, { type: 'inbound', phone: '5511970000002', text: 'financeiro' });
    await sent(connId, t => t === 'Transferindo para o financeiro…');
    const cv = await waitFor(async () => { const x = await conv(c, '5511970000002'); return x.department?.id === dept ? x : null; });
    expect(cv.handler).toBe('waiting');
    // Atendente assume: novas mensagens não reacendem o robô.
    await req(c, 'POST', `/api/conversations/${cv.id}/assign`);
    const before = wa.outbox.length;
    await sim(connId, { type: 'inbound', phone: '5511970000002', text: 'oi de novo' });
    await waitFor(async () => (await req(c, 'GET', `/api/conversations/${cv.id}/messages`)).json().messages.some((m: any) => m.body === 'oi de novo'));
    await new Promise(r => setTimeout(r, 400));
    expect(wa.outbox.slice(before).filter(o => o.channel === `wa:sim-out:${connId}` && o.data.text)).toHaveLength(0);
  });

  it('atendente assume no meio do fluxo e depois devolve: o robô continua de onde parou', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    await botWith(c, g([
      n('a', 'ask', { text: 'Qual seu nome?', saveAs: 'nome_cliente', validate: 'text' }),
      n('t', 'send_text', { text: 'Prazer, {{nome_cliente}}!' }),
    ], [['start', 'next', 'a'], ['a', 'next', 't']]));
    await sim(connId, { type: 'inbound', phone: '5511970000003', text: 'olá' });
    await sent(connId, t => t === 'Qual seu nome?');
    const cv = await conv(c, '5511970000003');
    await req(c, 'POST', `/api/conversations/${cv.id}/assign`);
    expect((await systemPool.query(`SELECT status FROM bot_sessions WHERE conversation_id = $1`, [cv.id])).rows[0].status).toBe('cancelled');
    const back = await req(c, 'POST', `/api/conversations/${cv.id}/bot`, {});
    expect(back.statusCode).toBe(200);
    expect((await conv(c, '5511970000003')).handler).toBe('bot');
    await sim(connId, { type: 'inbound', phone: '5511970000003', text: 'Carlos' });
    await sent(connId, t => t === 'Prazer, Carlos!');
  });

  it('resposta pelo celular pausa o robô', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    await botWith(c, g([n('w', 'wait_reply', { timeoutMinutes: null }), n('t', 'send_text', { text: 'robô respondeu' })], [['start', 'next', 'w'], ['w', 'next', 't']]));
    await sim(connId, { type: 'inbound', phone: '5511970000004', text: 'oi' });
    const cv = await waitFor(async () => { const x = await conv(c, '5511970000004'); return x.handler === 'bot' ? x : null; });
    await sim(connId, { type: 'inbound', phone: '5511970000004', fromMe: true, text: 'Oi! Aqui é o dono pelo celular' });
    await waitFor(async () => (await conv(c, '5511970000004')).handler === 'human');
    await sim(connId, { type: 'inbound', phone: '5511970000004', text: 'certo' });
    await waitFor(async () => (await req(c, 'GET', `/api/conversations/${cv.id}/messages`)).json().messages.some((m: any) => m.body === 'certo'));
    await new Promise(r => setTimeout(r, 300));
    expect(wa.outbox.find(o => o.data.text === 'robô respondeu')).toBeUndefined();
  });

  it('pausa e pergunta sem resposta continuam pela tarefa de tempo; avaliação é registrada', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    await botWith(c, g([
      n('d', 'delay', { amount: 1, unit: 'hours' }), n('r', 'rating', { text: 'Nota de 1 a 5?', thanksText: 'Valeu!', timeoutMinutes: 60 }),
      n('t', 'send_text', { text: 'Sem resposta, encerrando' }),
    ], [['start', 'next', 'd'], ['d', 'next', 'r'], ['r', 'timeout', 't']]));
    await sim(connId, { type: 'inbound', phone: '5511970000005', text: 'oi' });
    const cv = await waitFor(async () => { const x = await conv(c, '5511970000005'); return x.handler === 'bot' ? x : null; });
    await waitFor(async () => (await systemPool.query(`SELECT 1 FROM bot_sessions WHERE conversation_id = $1 AND status = 'waiting_timer'`, [cv.id])).rowCount);
    await systemPool.query(`UPDATE bot_sessions SET wait_until = now() - interval '1 second' WHERE conversation_id = $1`, [cv.id]);
    await runBotTimers();
    await sent(connId, t => t === 'Nota de 1 a 5?');
    await sim(connId, { type: 'inbound', phone: '5511970000005', text: 'nota 5, adorei' });
    await sent(connId, t => t === 'Valeu!');
    const rating = (await systemPool.query('SELECT score FROM conversation_ratings WHERE conversation_id = $1', [cv.id])).rows[0];
    expect(rating.score).toBe(5);
  });

  it('erro no fluxo não perde a mensagem do cliente: conversa vai para as pessoas', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    // Imagem publicada e depois apagada do armazenamento da empresa.
    const media = (await systemPool.query(`INSERT INTO media_files (tenant_id, storage_key, mime, size_bytes) VALUES ($1, 'x/y.png', 'image/png', 1) RETURNING id`, [c.tenantId])).rows[0].id;
    await botWith(c, g([n('img', 'send_image', { mediaId: media })], [['start', 'next', 'img']]));
    await systemPool.query('DELETE FROM media_files WHERE id = $1', [media]);
    await sim(connId, { type: 'inbound', phone: '5511970000006', text: 'quero ver o catálogo' });
    const cv = await waitFor(async () => { const x = await conv(c, '5511970000006'); return x.handler === 'waiting' ? x : null; });
    const msgs = (await req(c, 'GET', `/api/conversations/${cv.id}/messages`)).json().messages;
    expect(msgs.map((m: any) => m.body)).toContain('quero ver o catálogo');
    const s = (await systemPool.query('SELECT status, error FROM bot_sessions WHERE conversation_id = $1', [cv.id])).rows[0];
    expect(s.status).toBe('error');
    expect(s.error).toContain('Enviar imagem');
  });

  it('gatilho por palavra-chave e simulador do editor', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c);
    const graph = g([n('t', 'send_text', { text: 'Nosso horário é das 8h às 18h.' })], [['start', 'next', 't']]);
    await botWith(c, graph, { type: 'keyword', keywords: 'horário, horario de funcionamento', match: 'contains' });
    await sim(connId, { type: 'inbound', phone: '5511970000007', text: 'Bom dia' });
    await conv(c, '5511970000007');
    expect(wa.outbox.find(o => o.data.text === 'Nosso horário é das 8h às 18h.' && o.data.to?.phone === '5511970000007')).toBeUndefined();
    await sim(connId, { type: 'inbound', phone: '5511970000007', text: 'qual o horario?' });
    await sent(connId, t => t === 'Nosso horário é das 8h às 18h.');

    const s1 = (await req(c, 'POST', '/api/chatbots/simulate', { graph: g([n('m', 'menu', { text: 'Oi {{primeiro_nome}}', options: [{ id: 'a', label: 'A' }] })], [['start', 'next', 'm']]), event: { type: 'start' }, contact: { name: 'Zé Teste' } })).json();
    expect(s1.status).toBe('waiting_input');
    expect(s1.outputs[0].text).toBe('Oi Zé\n\n*1* - A');
    const s2 = (await req(c, 'POST', '/api/chatbots/simulate', { graph: g([n('m', 'menu', { text: 'Oi', options: [{ id: 'a', label: 'A' }] })], [['start', 'next', 'm']]), state: s1.state, event: { type: 'message', text: '1' } })).json();
    expect(s2.status).toBe('finished');
  });

  it('plano sem chatbots é bloqueado no servidor', async () => {
    const c = await signup('profissional');
    await systemPool.query(`UPDATE subscriptions SET custom_features = '{"chatbots": false}' WHERE tenant_id = $1`, [c.tenantId]);
    expect((await req(c, 'POST', '/api/chatbots', { name: 'X' })).statusCode).toBe(402);
  });
});
