import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { addMember, auth, getApp, signup } from './helpers.js';
import { connectedNumber, sim, useWaManager, waitFor } from './wa-helpers.js';

const wa = useWaManager();
const rt: { channel: string; data: any }[] = [];
let sub: Redis;
beforeAll(async () => {
  sub = new Redis('redis://localhost:6381/1');
  await sub.psubscribe('rt:*');
  sub.on('pmessage', (_p, channel, raw) => rt.push({ channel, data: JSON.parse(raw) }));
});
afterAll(() => { sub.disconnect(); });

describe('"digitando…"', () => {
  it('atendente digitando aparece para o cliente; cliente digitando chega ao painel; limite de frequência', async () => {
    const c = await signup('profissional');
    const connId = await connectedNumber(wa.manager, c, '5511988860001');
    const phone = '5511955550001';
    await sim(connId, { type: 'inbound', phone, text: 'oi' });
    const app = await getApp();
    const conv = await waitFor(async () => (await app.inject({ method: 'GET', url: '/api/conversations?tab=all', headers: auth(c.token) })).json().conversations[0]);
    const typing = (state: string, token = c.token) => app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/typing`, headers: auth(token), payload: { state } });

    // Atendente → cliente.
    expect((await typing('subscribe')).statusCode).toBe(200);
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.presenceSubscribe && o.data.to.phone === phone));
    await typing('composing');
    await typing('composing');   // repetido em seguida: não vai de novo para a fila
    await waitFor(async () => wa.outbox.find(o => o.channel === `wa:sim-out:${connId}` && o.data.presence === 'composing'));
    await new Promise(r => setTimeout(r, 300));
    expect(wa.outbox.filter(o => o.channel === `wa:sim-out:${connId}` && o.data.presence === 'composing')).toHaveLength(1);

    // Cliente → painel (evento de conversa: só quem pode ver).
    await sim(connId, { type: 'presence', phone, state: 'composing' });
    const ev = await waitFor(async () => rt.find(e => e.channel === `rt:${c.tenantId}` && e.data.event === 'conversation.typing'));
    expect(ev.data).toMatchObject({ scope: 'conversations', data: { conversationId: conv.id, typing: true }, meta: { conversationId: conv.id } });
    await sim(connId, { type: 'presence', phone, state: 'paused' });
    await waitFor(async () => rt.find(e => e.data.event === 'conversation.typing' && e.data.data.typing === false));

    // Quem não pode responder não manda "digitando".
    const op = await addMember(c, 'campaign_operator');
    expect((await typing('composing', op.token)).json()).toEqual({ ok: false });
  });
});
