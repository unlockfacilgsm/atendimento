import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { systemPool } from '../db/pool.js';
import { redis } from '../lib/redis.js';
import { requirePlatform } from '../http/guards.js';
import { runMaintenance } from '../services/maintenance.js';
import { sendQueueCounts } from '../wa/queue.js';
import { audit } from '../lib/audit.js';
import { withSystem } from '../db/pool.js';

// Saúde do sistema para o painel do SaaS: processos, banco, filas e alertas.

const version = (() => { try { return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version as string; } catch { return '?'; } })();

interface Alert { level: 'error' | 'warning'; message: string }

export async function systemStatus() {
  const one = async (sql: string) => (await systemPool.query(sql)).rows[0];
  const db = await one(`SELECT pg_database_size(current_database())::bigint AS size, (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections,
                               (SELECT name FROM app.schema_migrations ORDER BY name DESC LIMIT 1) AS migration`);
  const redisInfo = await redis.info('memory').catch(() => '');
  const workers: any[] = [];
  for (const key of await redis.keys('worker:hb:*').catch(() => [] as string[])) {
    const v = await redis.get(key).catch(() => null);
    if (v) workers.push(JSON.parse(v));
  }
  const wa = (await systemPool.query(`SELECT status, count(*)::int AS n FROM wa_connections GROUP BY status`)).rows;
  const q = await one(`SELECT
      (SELECT count(*)::int FROM webhook_deliveries WHERE status = 'pending') AS webhooks_pending,
      (SELECT count(*)::int FROM webhook_deliveries WHERE status = 'pending' AND attempts = 0 AND created_at < now() - interval '5 minutes') AS webhooks_stuck,
      (SELECT count(*)::int FROM webhook_deliveries WHERE status = 'failed' AND created_at > now() - interval '24 hours') AS webhooks_failed_24h,
      (SELECT count(*)::int FROM ai_pending) AS ai_pending,
      (SELECT count(*)::int FROM ai_pending WHERE due_at < now() - interval '2 minutes') AS ai_overdue,
      (SELECT count(*)::int FROM scheduled_messages WHERE status = 'pending' AND send_at < now() - interval '5 minutes') AS scheduled_overdue,
      (SELECT count(*)::int FROM campaigns WHERE status = 'running') AS campaigns_running,
      (SELECT count(*)::int FROM messages WHERE status = 'failed' AND created_at > now() - interval '24 hours') AS messages_failed_24h,
      (SELECT count(*)::int FROM messages WHERE direction = 'out' AND status IN ('queued','sending') AND created_at < now() - interval '10 minutes') AS messages_stuck`);
  let sendWaiting = 0; let sendFailed = 0;
  const conns = (await systemPool.query(`SELECT id FROM wa_connections WHERE status = 'connected' LIMIT 300`)).rows;
  for (const c of conns) { const k = await sendQueueCounts(c.id).catch(() => null); if (k) { sendWaiting += k.waiting + k.delayed; sendFailed += k.failed; } }
  const lastMaintenance = JSON.parse((await redis.get('maintenance:last').catch(() => null)) ?? 'null');

  const alerts: Alert[] = [];
  if (!workers.length) alerts.push({ level: 'error', message: 'Nenhum worker ativo: WhatsApp, robôs, IA, campanhas e webhooks estão parados.' });
  if (q.scheduled_overdue) alerts.push({ level: 'warning', message: `${q.scheduled_overdue} mensagem(ns) agendada(s) atrasada(s) há mais de 5 minutos.` });
  if (q.ai_overdue) alerts.push({ level: 'warning', message: `${q.ai_overdue} resposta(s) de IA atrasada(s).` });
  if (q.webhooks_stuck) alerts.push({ level: 'warning', message: `${q.webhooks_stuck} entrega(s) de webhook sem nenhuma tentativa há mais de 5 minutos.` });
  if (q.messages_stuck) alerts.push({ level: 'warning', message: `${q.messages_stuck} mensagem(ns) presa(s) na fila de envio há mais de 10 minutos.` });
  if (lastMaintenance && Date.now() - Date.parse(lastMaintenance.at) > 3 * 3600_000) alerts.push({ level: 'warning', message: 'A manutenção não roda há mais de 3 horas.' });

  return {
    version, now: new Date().toISOString(),
    api: { uptimeSec: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), node: process.version },
    db: { sizeMb: Math.round(Number(db.size) / 1048576), connections: db.connections, migration: db.migration },
    redis: { usedMemoryMb: Math.round(Number(/used_memory:(\d+)/.exec(redisInfo)?.[1] ?? 0) / 1048576) },
    workers, whatsapp: Object.fromEntries(wa.map(r => [r.status, r.n])),
    queues: { ...q, wa_send_waiting: sendWaiting, wa_send_failed: sendFailed },
    lastMaintenance, alerts,
  };
}

export async function systemRoutes(app: FastifyInstance) {
  const guard = { preHandler: requirePlatform() };
  app.get('/api/platform/system', guard, async () => systemStatus());

  // Rodar a manutenção agora (ex.: depois de excluir uma empresa com prazo vencido).
  app.post('/api/platform/system/maintenance', guard, async req => {
    const report = await runMaintenance();
    await withSystem(db => audit(db, { tenantId: null, actorUserId: req.platformAuth!.userId, actorKind: 'platform', action: 'platform.maintenance_run', ip: req.ip, metadata: { purged: report?.purgedTenants.length ?? 0 } }));
    return report ?? { busy: true };
  });
}
