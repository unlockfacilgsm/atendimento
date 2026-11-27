import { describe, expect, it } from 'vitest';
import { io as ioClient } from 'socket.io-client';
import { addMember, auth, getApp, signup, type Company } from './helpers.js';
import { waitFor } from './wa-helpers.js';

async function call(token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const app = await getApp();
  return app.inject({ method, url, headers: auth(token), payload });
}
async function userId(owner: Company, email: string): Promise<string> {
  const r = (await call(owner.token, 'GET', '/api/team/members')).json();
  return r.members.find((m: any) => m.email === email).userId ?? r.members.find((m: any) => m.email === email).user_id;
}

describe('chat interno da equipe', () => {
  it('canal geral, conversa direta privada, não lidas, editar/apagar, e nada entre empresas', async () => {
    const c = await signup('profissional');
    const ana = await addMember(c, 'attendant');
    const bia = await addMember(c, 'attendant');
    const anaId = await userId(c, ana.email);

    // Geral: todos veem.
    const chans = (await call(bia.token, 'GET', '/api/team-chat/channels')).json().channels;
    const geral = chans.find((x: any) => x.kind === 'general');
    expect(geral.name).toBe('Geral');
    const m1 = await call(c.token, 'POST', `/api/team-chat/channels/${geral.id}/messages`, { body: 'Bom dia, equipe!' });
    expect(m1.statusCode, m1.body).toBe(201);
    expect((await call(bia.token, 'GET', '/api/team-chat/unread')).json().unread).toBe(1);
    expect((await call(c.token, 'GET', '/api/team-chat/unread')).json().unread).toBe(0);   // a própria não conta
    await call(bia.token, 'POST', `/api/team-chat/channels/${geral.id}/read`, {});
    expect((await call(bia.token, 'GET', '/api/team-chat/unread')).json().unread).toBe(0);

    // Direta dono ↔ Ana: Bia não vê nem pelo id.
    const dm = (await call(c.token, 'POST', '/api/team-chat/direct', { userId: anaId })).json().id;
    expect((await call(ana.token, 'POST', '/api/team-chat/direct', { userId: (await userId(c, c.email)) })).json().id).toBe(dm);   // a mesma conversa
    await call(c.token, 'POST', `/api/team-chat/channels/${dm}/messages`, { body: 'Ana, assume o cliente VIP?' });
    expect((await call(bia.token, 'GET', `/api/team-chat/channels/${dm}/messages`)).statusCode).toBe(404);
    expect((await call(bia.token, 'POST', `/api/team-chat/channels/${dm}/messages`, { body: 'intrusa' })).statusCode).toBe(404);
    expect((await call(bia.token, 'GET', '/api/team-chat/channels')).json().channels.map((x: any) => x.id)).not.toContain(dm);
    const anaChans = (await call(ana.token, 'GET', '/api/team-chat/channels')).json().channels;
    expect(anaChans.find((x: any) => x.id === dm)).toMatchObject({ kind: 'direct', name: 'Dono', unread: 1 });

    // Editar/apagar: só o autor.
    const msg = (await call(ana.token, 'GET', `/api/team-chat/channels/${dm}/messages`)).json().messages[0];
    expect((await call(ana.token, 'PATCH', `/api/team-chat/messages/${msg.id}`, { body: 'x' })).statusCode).toBe(403);
    expect((await call(c.token, 'PATCH', `/api/team-chat/messages/${msg.id}`, { body: 'Ana, assume o cliente VIP? (urgente)' })).json()).toMatchObject({ edited: true });
    expect((await call(c.token, 'DELETE', `/api/team-chat/messages/${msg.id}`)).statusCode).toBe(200);
    expect((await call(ana.token, 'GET', `/api/team-chat/channels/${dm}/messages`)).json().messages[0]).toMatchObject({ deleted: true, body: null });

    // Outra empresa: canal geral próprio, não acessa os daqui.
    const other = await signup('profissional');
    expect((await call(other.token, 'GET', `/api/team-chat/channels/${geral.id}/messages`)).statusCode).toBe(404);
    expect((await call(other.token, 'POST', '/api/team-chat/direct', { userId: anaId })).statusCode).toBe(404);
    const otherGeral = (await call(other.token, 'GET', '/api/team-chat/channels')).json().channels[0];
    expect(otherGeral.id).not.toBe(geral.id);
  });

  it('tempo real: mensagem direta chega só a quem participa; grupo só aos membros', async () => {
    const c = await signup('profissional');
    const ana = await addMember(c, 'attendant');
    const bia = await addMember(c, 'attendant');
    const anaId = await userId(c, ana.email);
    const app = await getApp();
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const got: Record<string, any[]> = { ana: [], bia: [] };
    const connect = (token: string, bucket: any[]) => new Promise<ReturnType<typeof ioClient>>((resolve, reject) => {
      const s = ioClient(`http://127.0.0.1:${port}`, { path: '/api/socket.io', auth: { token }, transports: ['websocket'] });
      s.on('teamchat.message', m => bucket.push(m));
      s.on('connect', () => resolve(s));
      s.on('connect_error', reject);
    });
    const sa = await connect(ana.token, got.ana);
    const sb = await connect(bia.token, got.bia);
    const dm = (await call(c.token, 'POST', '/api/team-chat/direct', { userId: anaId })).json().id;
    await call(c.token, 'POST', `/api/team-chat/channels/${dm}/messages`, { body: 'só para a Ana' });
    const grp = (await call(c.token, 'POST', '/api/team-chat/groups', { name: 'Gerência', userIds: [anaId] })).json().id;
    await call(c.token, 'POST', `/api/team-chat/channels/${grp}/messages`, { body: 'reunião às 15h' });
    const geral = (await call(c.token, 'GET', '/api/team-chat/channels')).json().channels.find((x: any) => x.kind === 'general');
    await call(c.token, 'POST', `/api/team-chat/channels/${geral.id}/messages`, { body: 'aviso geral' });
    await waitFor(async () => got.ana.length >= 3 && got.bia.length >= 1);
    await new Promise(r => setTimeout(r, 300));
    expect(got.ana.map(m => m.body).sort()).toEqual(['aviso geral', 'reunião às 15h', 'só para a Ana']);
    expect(got.bia.map(m => m.body)).toEqual(['aviso geral']);
    sa.close(); sb.close();
  });
});
