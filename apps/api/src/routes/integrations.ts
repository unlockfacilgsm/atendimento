import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { API_SCOPE_LIST, WEBHOOK_EVENT_LIST } from '@plataforma/shared';
import { audit } from '../lib/audit.js';
import { encryptSecret, randomToken, sha256 } from '../lib/crypto.js';
import { badRequest, notFound } from '../lib/errors.js';
import { assertPublicUrl } from '../lib/safe-fetch.js';
import { assertFeature } from '../services/limits.js';
import { webhookAad } from '../services/webhooks.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });

async function featureGuard(req: FastifyRequest) {
  const auth = tenantAuth(req);
  await tdb(req, db => assertFeature(db, auth.tenantId, 'api'));
}
const guard = { preHandler: [requireTenant('integrations.manage'), featureGuard] };

const tokenDto = (r: any) => ({
  id: r.id, name: r.name, prefix: r.prefix, scopes: r.scopes, lastUsedAt: r.last_used_at, lastUsedIp: r.last_used_ip,
  expiresAt: r.expires_at, revokedAt: r.revoked_at, createdByName: r.created_by_name ?? null, createdAt: r.created_at,
});
const hookDto = (r: any) => ({
  id: r.id, name: r.name, url: r.url, events: r.events, active: r.active, failureStreak: r.failure_streak, disabledReason: r.disabled_reason,
  stats: r.ok_24h !== undefined ? { ok24h: r.ok_24h, failed24h: r.failed_24h, pending: r.pending } : undefined, createdAt: r.created_at,
});

export async function integrationRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- tokens da API
  app.get('/api/integrations/tokens', guard, async req => tdb(req, async db => ({
    tokens: (await db.query(`SELECT k.*, u.name AS created_by_name FROM api_tokens k LEFT JOIN users u ON u.id = k.created_by ORDER BY k.revoked_at NULLS FIRST, k.created_at DESC`)).rows.map(tokenDto),
  })));

  app.post('/api/integrations/tokens', guard, async (req, res) => {
    const b = parse(z.object({
      name: z.string().trim().min(2).max(80),
      scopes: z.array(z.enum(API_SCOPE_LIST as [string, ...string[]])).min(1),
      expiresInDays: z.number().int().min(1).max(3650).nullable().default(null),
    }), req.body);
    const auth = tenantAuth(req);
    const token = `pk_${randomToken(32)}`;
    const out = await tdb(req, async db => {
      if ((await db.query('SELECT count(*)::int AS n FROM api_tokens WHERE revoked_at IS NULL')).rows[0].n >= 25) throw badRequest('Máximo de 25 tokens ativos.');
      const r = (await db.query(
        `INSERT INTO api_tokens (tenant_id, name, token_hash, prefix, scopes, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5, CASE WHEN $6::int IS NULL THEN NULL ELSE now() + make_interval(days => $6::int) END, $7) RETURNING id`,
        [auth.tenantId, b.name, sha256(token), token.slice(0, 10), [...new Set(b.scopes)], b.expiresInDays, auth.userId],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'api_token.created', targetType: 'api_token', targetId: r.id, ...clientInfo(req), metadata: { name: b.name, scopes: b.scopes } });
      return { id: r.id };
    });
    // O token completo só aparece agora.
    return res.code(201).send({ ...out, token });
  });

  app.post('/api/integrations/tokens/:id/revoke', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query('UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name', [id]);
      if (!r.rowCount) throw notFound('Token não encontrado ou já revogado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'api_token.revoked', targetType: 'api_token', targetId: id, ...clientInfo(req), metadata: { name: r.rows[0].name } });
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- webhooks
  const hookBody = z.object({
    name: z.string().trim().min(2).max(80),
    url: z.string().trim().url().max(500),
    events: z.array(z.enum(WEBHOOK_EVENT_LIST as [string, ...string[]])).min(1),
    active: z.boolean().default(true),
  });
  async function checkUrl(url: string) {
    const u = await assertPublicUrl(url);
    if (u.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(u.hostname) && process.env.NODE_ENV === 'production') throw badRequest('Use https:// no endereço do webhook.');
  }

  app.get('/api/integrations/webhooks', guard, async req => tdb(req, async db => ({
    webhooks: (await db.query(
      `SELECT w.*,
              (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'success' AND d.created_at > now() - interval '24 hours') AS ok_24h,
              (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed' AND d.created_at > now() - interval '24 hours') AS failed_24h,
              (SELECT count(*)::int FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'pending') AS pending
         FROM webhooks w ORDER BY w.created_at`,
    )).rows.map(hookDto),
  })));

  app.post('/api/integrations/webhooks', guard, async (req, res) => {
    const b = parse(hookBody, req.body);
    await checkUrl(b.url);
    const auth = tenantAuth(req);
    const secret = `whsec_${randomToken(24)}`;
    const out = await tdb(req, async db => {
      if ((await db.query('SELECT count(*)::int AS n FROM webhooks')).rows[0].n >= 20) throw badRequest('Máximo de 20 webhooks.');
      const id = randomUUID();
      await db.query(
        `INSERT INTO webhooks (id, tenant_id, name, url, secret_enc, events, active, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, auth.tenantId, b.name, b.url, encryptSecret(secret, webhookAad(auth.tenantId, id)), [...new Set(b.events)], b.active, auth.userId],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'webhook.created', targetType: 'webhook', targetId: id, ...clientInfo(req), metadata: { url: b.url, events: b.events } });
      return { id };
    });
    return res.code(201).send({ ...out, secret });
  });

  app.put('/api/integrations/webhooks/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(hookBody, req.body);
    await checkUrl(b.url);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query(
        `UPDATE webhooks SET name = $2, url = $3, events = $4, active = $5,
                failure_streak = CASE WHEN $5 AND NOT active THEN 0 ELSE failure_streak END,
                disabled_reason = CASE WHEN $5 THEN NULL ELSE disabled_reason END WHERE id = $1`,
        [id, b.name, b.url, [...new Set(b.events)], b.active],
      );
      if (!r.rowCount) throw notFound('Webhook não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'webhook.updated', targetType: 'webhook', targetId: id, ...clientInfo(req), metadata: { url: b.url, events: b.events, active: b.active } });
      return { ok: true };
    });
  });

  app.post('/api/integrations/webhooks/:id/rotate-secret', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const secret = `whsec_${randomToken(24)}`;
    return tdb(req, async db => {
      const r = await db.query('UPDATE webhooks SET secret_enc = $2 WHERE id = $1', [id, encryptSecret(secret, webhookAad(auth.tenantId, id))]);
      if (!r.rowCount) throw notFound('Webhook não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'webhook.secret_rotated', targetType: 'webhook', targetId: id, ...clientInfo(req) });
      return { secret };
    });
  });

  app.delete('/api/integrations/webhooks/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query('DELETE FROM webhooks WHERE id = $1 RETURNING url', [id]);
      if (!r.rowCount) throw notFound('Webhook não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'webhook.deleted', targetType: 'webhook', targetId: id, ...clientInfo(req), metadata: { url: r.rows[0].url } });
      return { ok: true };
    });
  });

  // Teste: entrega um evento "ping" (entra na fila como qualquer outro).
  app.post('/api/integrations/webhooks/:id/test', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM webhooks WHERE id = $1', [id])).rowCount) throw notFound('Webhook não encontrado.');
      const d = (await db.query(
        `INSERT INTO webhook_deliveries (tenant_id, webhook_id, event, payload) VALUES ($1,$2,'ping',$3) RETURNING id`,
        [auth.tenantId, id, JSON.stringify({ event: 'ping', occurredAt: new Date().toISOString(), data: { message: 'Teste de webhook' } })],
      )).rows[0];
      return { deliveryId: d.id };
    });
  });

  app.get('/api/integrations/webhooks/:id/deliveries', guard, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ status: z.enum(['pending', 'success', 'failed']).optional(), page: z.coerce.number().int().min(1).default(1) }), req.query);
    return tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM webhooks WHERE id = $1', [id])).rowCount) throw notFound('Webhook não encontrado.');   // F-13
      return ({
      deliveries: (await db.query(
        `SELECT id, event_id, event, status, attempts, next_attempt_at, response_status, response_body, error, duration_ms, created_at, delivered_at, payload
           FROM webhook_deliveries WHERE webhook_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT 50 OFFSET $3`,
        [id, q.status ?? null, (q.page - 1) * 50],
      )).rows.map(r => ({
        id: Number(r.id), eventId: r.event_id, event: r.event, status: r.status, attempts: r.attempts, nextAttemptAt: r.status === 'pending' ? r.next_attempt_at : null,
        responseStatus: r.response_status, responseBody: r.response_body, error: r.error, durationMs: r.duration_ms, createdAt: r.created_at, deliveredAt: r.delivered_at, payload: r.payload,
      })),
      });
    });
  });

  // Reenviar uma entrega (falhou ou o destino pediu de novo).
  app.post('/api/integrations/deliveries/:id/retry', guard, async req => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params);
    return tdb(req, async db => {
      const r = await db.query(`UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now(), attempts = 0 WHERE id = $1 RETURNING id`, [id]);
      if (!r.rowCount) throw notFound('Entrega não encontrada.');
      return { ok: true };
    });
  });
}
