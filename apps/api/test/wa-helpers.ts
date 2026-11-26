import { afterAll, beforeAll, expect } from 'vitest';
import { Redis } from 'ioredis';
import { redis } from '../src/lib/redis.js';
import { systemPool } from '../src/db/pool.js';
import { WaManager } from '../src/wa/manager.js';
import { closeQueues } from '../src/wa/queue.js';
import { closeSimSubscriber, type SimCommand } from '../src/wa/sim-driver.js';
import { auth, getApp, type Company } from './helpers.js';

/** Sobe o gerenciador de WhatsApp (simulador) para o arquivo de teste inteiro. */
export function useWaManager() {
  const ctx = { manager: null as unknown as WaManager, outbox: [] as { channel: string; data: any }[] };
  let outSub: Redis;
  beforeAll(async () => {
    await getApp();
    await isolateWaTestFile();
    ctx.manager = new WaManager(`test-${Math.random().toString(36).slice(2, 7)}`, { log: () => {} });
    await ctx.manager.start();
    outSub = new Redis('redis://localhost:6381/1');
    await outSub.psubscribe('wa:sim-out:*');
    outSub.on('pmessage', (_p, channel, raw) => ctx.outbox.push({ channel, data: JSON.parse(raw) }));
  });
  afterAll(async () => {
    await ctx.manager.stop();
    outSub.disconnect();
    await closeQueues();
    await closeSimSubscriber();
  });
  return ctx;
}

/** Números de arquivos de teste anteriores param: cada arquivo começa com o worker vazio. */
export async function isolateWaTestFile() {
  await systemPool.query(`UPDATE wa_connections SET desired_state = 'stopped', worker_id = NULL, lease_until = NULL`);
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error('tempo esgotado esperando condição');
    await new Promise(r => setTimeout(r, 100));
  }
}

export const sim = (connId: string, cmd: SimCommand) => redis.publish(`wa:sim:${connId}`, JSON.stringify(cmd));

export async function connectedNumber(manager: WaManager, c: Company, phone = '5511988887777') {
  const app = await getApp();
  const r = await app.inject({ method: 'POST', url: '/api/whatsapp/connections', headers: auth(c.token), payload: { name: 'Principal' } });
  expect(r.statusCode).toBe(201);
  const id = r.json().id as string;
  const status = async () => (await app.inject({ method: 'GET', url: `/api/whatsapp/connections/${id}`, headers: auth(c.token) })).json().status;
  await manager.tick();
  await waitFor(async () => (await status()) === 'qr');
  await sim(id, { type: 'scan', phone });
  await waitFor(async () => (await status()) === 'connected');
  return id;
}
