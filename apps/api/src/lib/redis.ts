import { Redis } from 'ioredis';
import { config } from '../config.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false, enableOfflineQueue: true });
redis.on('error', err => console.error('[redis]', err.message));

/**
 * Limite por empresa (janela fixa de 1 min): uma empresa com tráfego excessivo
 * recebe 429 sem afetar as demais. Se o Redis estiver fora, deixa passar
 * (o limite por IP do Fastify continua valendo).
 */
export async function hitTenantRate(tenantId: string, max: number): Promise<boolean> {
  const key = `rl:tenant:${tenantId}:${Math.floor(Date.now() / 60_000)}`;
  try {
    const n = await redis.incr(key);
    if (n === 1) await redis.expire(key, 70);
    return n <= max;
  } catch {
    return true;
  }
}
