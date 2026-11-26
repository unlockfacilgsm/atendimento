import { redis } from '../lib/redis.js';

// Presença (online/offline) vem das conexões em tempo real: cada aba aberta do
// painel renova o "visto agora" a cada 30 s. Sem renovação por 75 s = offline.
const ONLINE_MS = 75_000;
const key = (tenantId: string) => `presence:${tenantId}`;

export async function touchPresence(tenantId: string, userId: string): Promise<void> {
  try { await redis.hset(key(tenantId), userId, String(Date.now())); } catch { /* Redis fora: presença fica desatualizada */ }
}

export async function clearPresence(tenantId: string, userId: string): Promise<void> {
  try { await redis.hdel(key(tenantId), userId); } catch { /* */ }
}

export async function onlineUsers(tenantId: string): Promise<Set<string>> {
  try {
    const all = await redis.hgetall(key(tenantId));
    const cutoff = Date.now() - ONLINE_MS;
    return new Set(Object.entries(all).filter(([, ts]) => Number(ts) > cutoff).map(([u]) => u));
  } catch {
    return new Set();
  }
}
