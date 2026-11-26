import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { io as ioClient, type Socket } from 'socket.io-client';
import { appPool, systemPool, withTenant } from '../src/db/pool.js';
import { redis } from '../src/lib/redis.js';
import { WaManager } from '../src/wa/manager.js';
import { closeQueues } from '../src/wa/queue.js';
import { closeSimSubscriber, type SimCommand } from '../src/wa/sim-driver.js';
import { auth, getApp, signup, type Company } from './helpers.js';
import { isolateWaTestFile } from './wa-helpers.js';

// Gerenciador de sessões real (o mesmo do worker), com o driver simulador.
let manager: WaManager;
let outSub: Redis;
const outbox: { channel: string; data: any }[] = [];

beforeAll(async () => {
  await getApp();
  await isolateWaTestFile();
  manager = new WaManager('test-worker', { log: () => {} });
  await manager.start();
  outSub = new Redis('redis://localhost:6381/1');
  await outSub.psubscribe('wa:sim-out:*');
  outSub.on('pmessage', (_p, channel, raw) => outbox.push({ channel, data: JSON.parse(raw) }));
});

afterAll(async () => {
  await manager.stop();
  outSub.disconnect();
  await closeQueues();
  await closeSimSubscriber();
});

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('tempo esgotado esperando condição');
    await new Promise(r => setTimeout(r, 100));
  }
}

const sim = (connId: string, cmd: SimCommand) => redis.publish(`wa:sim:${connId}`, JSON.stringify(cmd));

async function connStatus(c: Company, id: string) {
  const app = await getApp();
  return (await app.inject({ method: 'GET', url: `/api/whatsapp/connections/${id}`, headers: auth(c.token) })).json();
}

/** Cria número, espera o QR, "escaneia" e espera conectar. */
async function connectedNumber(c: Company, phone = '5511988887777') {
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/whatsapp/connections', headers: auth(c.token), payload: { name: 'Comercial' } });
  expect(r.statusCode).toBe(201);
  const id = r.json().id as string;
  await manager.tick();
  await waitFor(async () => (await connStatus(c, id)).status === 'qr');
  await sim(id, { type: 'scan', phone });
  await waitFor(async () => (await connStatus(c, id)).status === 'connected');
  return id;
}

async function conversations(c: Company) {
  const app = await getApp();
  return (await app.inject({ method: 'GET', url: '/api/conversations', headers: auth(c.token) })).json().conversations as any[];
}

async function messages(c: Company, convId: string) {
  const app = await getApp();
  return (await app.inject({ method: 'GET', url: `/api/conversations/${convId}/messages`, headers: auth(c.token) })).json().messages as any[];
}

function multipart(fields: Record<string, string>, file: { name: string; mime: string; data: Buffer }) {
  const boundary = '----teste' + Math.random().toString(16).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: ${file.mime}\r\n\r\n`), file.data, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('WhatsApp: conexão', () => {
  it('QR → leitura → conectado, com histórico de eventos', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c, '5511912345678');
    const st = await connStatus(c, id);
    expect(st.phone).toBe('5511912345678');
    expect(st.qr).toBeNull();
    const app = await getApp();
    const ev = (await app.inject({ method: 'GET', url: `/api/whatsapp/connections/${id}/events`, headers: auth(c.token) })).json().events;
    expect(ev.map((e: any) => e.type)).toEqual(expect.arrayContaining(['qr', 'connected']));
  });

  it('sessão fica cifrada no banco e o papel da aplicação não a lê', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c, '5511955554444');
    const rows = (await systemPool.query('SELECT key, value_enc FROM wa_auth WHERE connection_id = $1', [id])).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.value_enc.startsWith('v1.')).toBe(true);
      expect(r.value_enc).not.toContain('5511955554444');
    }
    await expect(withTenant(c.tenantId, null, db => db.query('SELECT * FROM wa_auth'))).rejects.toThrow(/permission denied/);
  });

  it('limite de números do plano é aplicado', async () => {
    const c = await signup('gratuito');   // 1 número
    const app = await getApp();
    expect((await app.inject({ method: 'POST', url: '/api/whatsapp/connections', headers: auth(c.token), payload: { name: 'Um' } })).statusCode).toBe(201);
    const r = await app.inject({ method: 'POST', url: '/api/whatsapp/connections', headers: auth(c.token), payload: { name: 'Dois' } });
    expect(r.statusCode).toBe(402);
  });

  it('desvincular apaga a sessão; conectar de novo pede QR', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    const app = await getApp();
    await app.inject({ method: 'POST', url: `/api/whatsapp/connections/${id}/logout`, headers: auth(c.token) });
    await manager.tick();
    await waitFor(async () => (await connStatus(c, id)).status === 'logged_out');
    expect((await systemPool.query('SELECT count(*)::int AS n FROM wa_auth WHERE connection_id = $1', [id])).rows[0].n).toBe(0);
    await app.inject({ method: 'POST', url: `/api/whatsapp/connections/${id}/connect`, headers: auth(c.token) });
    await manager.tick();
    await waitFor(async () => (await connStatus(c, id)).status === 'qr');
  });

  it('desvinculado pelo celular: para e marca como desvinculado', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'logout_from_phone' });
    await waitFor(async () => (await connStatus(c, id)).status === 'logged_out');
    const row = (await systemPool.query('SELECT desired_state FROM wa_connections WHERE id = $1', [id])).rows[0];
    expect(row.desired_state).toBe('stopped');
  });
});

describe('WhatsApp: mensagens', () => {
  it('recebe mensagem: cria contato e conversa; a mesma mensagem duas vezes grava uma só', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5521977776666', pushName: 'Maria', text: 'Oi, quero saber o preço', waMessageId: 'DUP1' });
    await sim(id, { type: 'inbound', phone: '5521977776666', pushName: 'Maria', text: 'Oi, quero saber o preço', waMessageId: 'DUP1' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    expect(conv.contact.name).toBe('Maria');
    expect(conv.contact.phone).toBe('5521977776666');
    expect(conv.unreadCount).toBe(1);
    await new Promise(r => setTimeout(r, 300));
    const msgs = await messages(c, conv.id);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ direction: 'in', senderType: 'contact', body: 'Oi, quero saber o preço' });
  });

  it('contato que chega por LID e depois com telefone continua o mesmo', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', lid: '123456789012345', text: 'primeira' });
    await waitFor(async () => (await conversations(c)).length === 1);
    await sim(id, { type: 'inbound', lid: '123456789012345', phone: '5531966665555', text: 'segunda' });
    await waitFor(async () => (await messages(c, (await conversations(c))[0].id)).length === 2);
    const list = await conversations(c);
    expect(list).toHaveLength(1);
    expect(list[0].contact.phone).toBe('5531966665555');
  });

  it('envia texto: fila → enviada → entregue → lida; o eco não duplica', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5541955554444', text: 'Olá' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/messages`, headers: auth(c.token), payload: { text: 'Bom dia! Como posso ajudar?' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().status).toBe('queued');
    const msgId = r.json().id;
    await waitFor(async () => (await messages(c, conv.id)).find(m => m.id === msgId)?.status === 'read');
    const sent = outbox.find(o => o.channel === `wa:sim-out:${id}` && o.data.text?.endsWith('Bom dia! Como posso ajudar?'));
    expect(sent?.data.to.phone).toBe('5541955554444');
    // Assinatura do atendente (ligada por padrão): o cliente vê o nome antes do texto.
    expect(sent?.data.text).toBe('*Dono:*\nBom dia! Como posso ajudar?');
    // Eco da própria mensagem (fromMe com o mesmo id): ignorado.
    await sim(id, { type: 'inbound', phone: '5541955554444', fromMe: true, text: 'Bom dia! Como posso ajudar?', waMessageId: sent!.data.waMessageId });
    await new Promise(r2 => setTimeout(r2, 400));
    expect((await messages(c, conv.id)).filter(m => m.direction === 'out')).toHaveLength(1);
  });

  it('mensagem digitada no celular aparece como "celular"', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5551944443333', text: 'Oi' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    await sim(id, { type: 'inbound', phone: '5551944443333', fromMe: true, text: 'Respondi pelo celular' });
    const m = await waitFor(async () => (await messages(c, conv.id)).find(x => x.senderType === 'phone'));
    expect(m.direction).toBe('out');
  });

  it('responde citando uma mensagem', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5561933332222', text: 'Qual o prazo?', waMessageId: 'Q1' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    const original = (await messages(c, conv.id))[0];
    const app = await getApp();
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/messages`, headers: auth(c.token), payload: { text: '3 dias úteis', quotedMessageId: original.id } });
    expect(r.json().quoted.preview).toBe('Qual o prazo?');
    const out = await waitFor(async () => outbox.find(o => o.data.text?.endsWith('3 dias úteis')));
    expect(out.data.quoted).toBe('Q1');
  });

  it('mensagens enviadas com o número desconectado esperam e saem ao reconectar', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5571922221111', text: 'Oi' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    const app = await getApp();
    await app.inject({ method: 'POST', url: `/api/whatsapp/connections/${id}/disconnect`, headers: auth(c.token) });
    await manager.tick();
    await waitFor(async () => (await connStatus(c, id)).status === 'disconnected');
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/messages`, headers: auth(c.token), payload: { text: 'enviada offline' } });
    await new Promise(r2 => setTimeout(r2, 500));
    expect((await messages(c, conv.id)).find(m => m.id === r.json().id).status).toBe('queued');
    await app.inject({ method: 'POST', url: `/api/whatsapp/connections/${id}/connect`, headers: auth(c.token) });
    await manager.tick();
    await waitFor(async () => (await messages(c, conv.id)).find(m => m.id === r.json().id)?.status === 'read', 12_000);
  });

  it('inicia conversa com número novo', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    const app = await getApp();
    const bad = await app.inject({ method: 'POST', url: '/api/conversations/start', headers: auth(c.token), payload: { connectionId: id, phone: '123', text: 'oi' } });
    expect(bad.statusCode).toBe(400);
    const r = await app.inject({ method: 'POST', url: '/api/conversations/start', headers: auth(c.token), payload: { connectionId: id, phone: '(81) 91111-0000', text: 'Olá, tudo bem?' } });
    expect(r.statusCode).toBe(201);
    await waitFor(async () => outbox.find(o => o.data.text?.endsWith('Olá, tudo bem?') && o.data.to.phone === '5581911110000'));
  });
});

describe('WhatsApp: mídia', () => {
  it('recebe imagem: link assinado funciona; adulterado ou de outra empresa não', async () => {
    const c = await signup('profissional');
    const other = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5511933330000', text: 'segue a foto', media: { kind: 'image', mime: 'image/png', base64: PNG.toString('base64') } });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    const m = (await messages(c, conv.id))[0];
    expect(m.type).toBe('image');
    expect(m.body).toBe('segue a foto');
    const app = await getApp();
    const ok = await app.inject({ method: 'GET', url: m.media.url });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
    expect(ok.rawPayload.equals(PNG)).toBe(true);
    const tampered = await app.inject({ method: 'GET', url: m.media.url.replace(/s=[^&]+/, 's=AAAA') });
    expect(tampered.statusCode).toBe(403);
    const crossTenant = await app.inject({ method: 'GET', url: m.media.url.replace(/t=[^&]+/, `t=${other.tenantId}`) });
    expect(crossTenant.statusCode).toBe(403);
  });

  it('envia arquivo pelo painel', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5511922220000', text: 'manda o orçamento' });
    const conv = await waitFor(async () => (await conversations(c))[0]);
    const app = await getApp();
    const pdf = Buffer.from('%PDF-1.4 orçamento de teste');
    const mp = multipart({ caption: 'Orçamento' }, { name: 'orcamento.pdf', mime: 'application/pdf', data: pdf });
    const r = await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/media`, headers: { ...auth(c.token), ...mp.headers }, payload: mp.payload });
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ type: 'document', body: 'Orçamento' });
    expect(r.json().media.filename).toBe('orcamento.pdf');
    const out = await waitFor(async () => outbox.find(o => o.channel === `wa:sim-out:${id}` && o.data.media?.mime === 'application/pdf'));
    expect(out.data.media.size).toBe(pdf.length);
  });
});

describe('WhatsApp: isolamento e tempo real', () => {
  it('outra empresa não vê conversas, mensagens nem números', async () => {
    const a = await signup('profissional');
    const b = await signup('profissional');
    const id = await connectedNumber(a);
    await sim(id, { type: 'inbound', phone: '5511900001111', text: 'segredo da empresa A' });
    const conv = await waitFor(async () => (await conversations(a))[0]);
    const app = await getApp();
    expect(await conversations(b)).toHaveLength(0);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}`, headers: auth(b.token) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/conversations/${conv.id}/messages`, headers: auth(b.token) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/messages`, headers: auth(b.token), payload: { text: 'invasão' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/whatsapp/connections/${id}`, headers: auth(b.token) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/whatsapp/connections/${id}/logout`, headers: auth(b.token) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/dev/wa/${id}`, headers: auth(b.token), payload: { type: 'drop' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/conversations?q=segredo', headers: auth(b.token) })).json().conversations).toHaveLength(0);
    const rows = await withTenant(b.tenantId, null, async db => (await db.query('SELECT count(*)::int AS n FROM messages')).rows[0].n);
    expect(rows).toBe(0);
    expect((await appPool.query('SELECT count(*)::int AS n FROM conversations')).rows[0].n).toBe(0);
  });

  it('busca encontra pelo conteúdo da mensagem e pelo telefone', async () => {
    const c = await signup('profissional');
    const id = await connectedNumber(c);
    await sim(id, { type: 'inbound', phone: '5511987650000', pushName: 'João', text: 'preciso de um orçamento para notebook' });
    await waitFor(async () => (await conversations(c)).length === 1);
    const app = await getApp();
    const byText = (await app.inject({ method: 'GET', url: '/api/conversations?q=notebook', headers: auth(c.token) })).json().conversations;
    expect(byText).toHaveLength(1);
    const byPhone = (await app.inject({ method: 'GET', url: '/api/conversations?q=98765', headers: auth(c.token) })).json().conversations;
    expect(byPhone).toHaveLength(1);
    const none = (await app.inject({ method: 'GET', url: '/api/conversations?q=geladeira', headers: auth(c.token) })).json().conversations;
    expect(none).toHaveLength(0);
  });

  it('evento em tempo real chega só para a empresa certa', async () => {
    const a = await signup('profissional');
    const b = await signup('profissional');
    const app = await getApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const got: { a: any[]; b: any[] } = { a: [], b: [] };
    const connect = (token: string, bucket: any[]) => new Promise<Socket>((resolve, reject) => {
      const s = ioClient(`http://127.0.0.1:${port}`, { path: '/api/socket.io', auth: { token }, transports: ['websocket'] });
      s.on('message.created', m => bucket.push(m));
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    const sa = await connect(a.token, got.a);
    const sb = await connect(b.token, got.b);
    const bad = ioClient(`http://127.0.0.1:${port}`, { path: '/api/socket.io', auth: { token: 'invalido' }, transports: ['websocket'] });
    const refused = await new Promise<boolean>(r => { bad.on('connect_error', () => r(true)); bad.on('connect', () => r(false)); });
    expect(refused).toBe(true);
    bad.close();

    const id = await connectedNumber(a);
    await sim(id, { type: 'inbound', phone: '5511911112222', text: 'tempo real' });
    await waitFor(async () => got.a.find(m => m.body === 'tempo real'));
    await new Promise(r => setTimeout(r, 300));
    expect(got.b).toHaveLength(0);
    sa.close(); sb.close();
  });
});
