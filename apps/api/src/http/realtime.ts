import type { FastifyInstance } from 'fastify';
import { Server, type Socket } from 'socket.io';
import { Redis } from 'ioredis';
import { config } from '../config.js';
import { systemPool } from '../db/pool.js';
import { verifyAccessToken } from '../lib/tokens.js';
import { resolveAuth, type TenantAuth } from '../services/auth.js';
import { canSee, type Viewer } from '../services/attendance.js';
import { clearPresence, touchPresence } from '../services/presence.js';
import type { RealtimeEnvelope } from '../lib/realtime-bus.js';

// Tempo real (Socket.IO). Cada navegador entra só nas salas da própria empresa.
// Eventos de conversa são filtrados por pessoa (departamento, responsável,
// privada), com as mesmas regras das consultas da API.
const room = {
  tenant: (t: string) => `t:${t}`,
  conversations: (t: string) => `t:${t}:conv`,
};
const RECHECK_MS = 60_000;
const PRESENCE_MS = 30_000;

async function loadDepartments(tenantId: string, userId: string): Promise<string[]> {
  return (await systemPool.query('SELECT department_id FROM department_members WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])).rows.map(r => r.department_id);
}

function viewerOf(s: Socket): Viewer {
  const auth = s.data.auth as TenantAuth;
  return { userId: auth.userId, permissions: auth.permissions, departmentIds: s.data.departments ?? [] };
}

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
    if (auth.mustChangePassword) return next(new Error('password_change_required'));   // F-10
    socket.data.auth = auth;
    socket.data.claims = claims;
    socket.data.departments = await loadDepartments(auth.tenantId, auth.userId);
    next();
  });

  io.on('connection', socket => {
    const auth = socket.data.auth as TenantAuth;
    void socket.join(room.tenant(auth.tenantId));
    void socket.join(`u:${auth.tenantId}:${auth.userId}`);
    if (auth.permissions.has('conversations.view')) void socket.join(room.conversations(auth.tenantId));
    void touchPresence(auth.tenantId, auth.userId);
    const presence = setInterval(() => void touchPresence(auth.tenantId, auth.userId), PRESENCE_MS);
    // Sessão revogada (logout, desativação, suspensão): desconecta em até 1 minuto.
    // Permissões e departamentos também são recarregados.
    const recheck = setInterval(async () => {
      const still = await resolveAuth(socket.data.claims).catch(() => null);
      if (!still || still.kind !== 'tenant') { socket.disconnect(true); return; }
      socket.data.auth = still;
      socket.data.departments = await loadDepartments(still.tenantId, still.userId).catch(() => socket.data.departments);
    }, RECHECK_MS);
    socket.on('disconnect', async () => {
      clearInterval(presence);
      clearInterval(recheck);
      const others = (await io.in(room.tenant(auth.tenantId)).fetchSockets()).some(s => (s.data.auth as TenantAuth).userId === auth.userId);
      if (!others) void clearPresence(auth.tenantId, auth.userId);
    });
  });

  const sub = new Redis(config.redisUrl);
  void sub.psubscribe('rt:*');
  sub.on('pmessage', async (_pattern, channel, raw) => {
    const tenantId = channel.slice(3);
    if (!/^[0-9a-f-]{36}$/.test(tenantId)) return;
    let env: RealtimeEnvelope;
    try { env = JSON.parse(raw) as RealtimeEnvelope; } catch { return; }
    if (env.event === 'departments.changed') {
      // Mudou quem é de qual departamento: recarrega na hora para o filtro valer.
      for (const s of await io.in(room.tenant(tenantId)).fetchSockets()) {
        s.data.departments = await loadDepartments(tenantId, (s.data.auth as TenantAuth).userId).catch(() => s.data.departments);
      }
    }
    if (env.scope === 'tenant') { io.to(room.tenant(tenantId)).emit(env.event, env.data); return; }
    if (env.scope === 'users') { for (const u of env.userIds ?? []) io.to(`u:${tenantId}:${u}`).emit(env.event, env.data); return; }
    if (!env.meta) { io.to(room.conversations(tenantId)).emit(env.event, env.data); return; }
    // Conversa: entrega só a quem pode ver; quem deixou de poder ver recebe "conversation.hidden".
    for (const s of await io.in(room.conversations(tenantId)).fetchSockets()) {
      const viewer: Viewer = { userId: (s.data.auth as TenantAuth).userId, permissions: (s.data.auth as TenantAuth).permissions, departmentIds: s.data.departments ?? [] };
      if (canSee(viewer, env.meta)) s.emit(env.event, env.data);
      else if (env.event === 'conversation.updated') s.emit('conversation.hidden', { id: env.meta.conversationId });
    }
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

export { viewerOf };
