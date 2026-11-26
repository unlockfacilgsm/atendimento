import type { FastifyInstance } from 'fastify';
import { Server } from 'socket.io';
import { Redis } from 'ioredis';
import { config } from '../config.js';
import { verifyAccessToken } from '../lib/tokens.js';
import { resolveAuth, type TenantAuth } from '../services/auth.js';
import type { RealtimeEnvelope } from '../lib/realtime-bus.js';

// Tempo real (Socket.IO). Cada navegador entra só nas salas da própria empresa,
// conforme as permissões. Os eventos chegam pelo Redis (de qualquer processo)
// e são entregues apenas na sala da empresa do canal.
const room = {
  tenant: (t: string) => `t:${t}`,
  conversations: (t: string) => `t:${t}:conv`,
};
const RECHECK_MS = 60_000;

export function attachRealtime(app: FastifyInstance): { close: () => Promise<void> } {
  const io = new Server(app.server, {
    path: '/api/socket.io',
    cors: { origin: config.webOrigin, credentials: true },
    serveClient: false,
    pingInterval: 25_000,
  });

  io.use(async (socket, next) => {
    const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : null;
    const claims = token && await verifyAccessToken(token, 'tenant');
    const auth = claims && await resolveAuth(claims);
    if (!auth || auth.kind !== 'tenant') return next(new Error('unauthorized'));
    socket.data.auth = auth;
    socket.data.claims = claims;
    next();
  });

  io.on('connection', socket => {
    const auth = socket.data.auth as TenantAuth;
    void socket.join(room.tenant(auth.tenantId));
    if (auth.permissions.has('conversations.view')) void socket.join(room.conversations(auth.tenantId));
    // Sessão revogada (logout, desativação, suspensão): desconecta em até 1 minuto.
    const timer = setInterval(async () => {
      const still = await resolveAuth(socket.data.claims).catch(() => null);
      if (!still) socket.disconnect(true);
    }, RECHECK_MS);
    socket.on('disconnect', () => clearInterval(timer));
  });

  const sub = new Redis(config.redisUrl);
  void sub.psubscribe('rt:*');
  sub.on('pmessage', (_pattern, channel, raw) => {
    const tenantId = channel.slice(3);
    if (!/^[0-9a-f-]{36}$/.test(tenantId)) return;
    try {
      const env = JSON.parse(raw) as RealtimeEnvelope;
      const target = env.scope === 'tenant' ? room.tenant(tenantId) : room.conversations(tenantId);
      io.to(target).emit(env.event, env.data);
    } catch { /* evento inválido */ }
  });

  return {
    close: async () => {
      sub.disconnect();
      // Não usa io.close(): ele fecharia o servidor HTTP, que é do Fastify.
      io.disconnectSockets(true);
      io.engine.close();
    },
  };
}
