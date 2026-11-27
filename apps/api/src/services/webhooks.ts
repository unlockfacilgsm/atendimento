import { createHmac } from 'node:crypto';
import type { WebhookEvent } from '@plataforma/shared';
import { withSystem, type Db } from '../db/pool.js';
import { decryptSecret } from '../lib/crypto.js';
import { assertPublicUrl, safeFetch } from '../lib/safe-fetch.js';

// Webhooks: o acontecimento grava a entrega na MESMA transação (se a transação desfizer, a entrega some junto;
// se der certo, a entrega fica na fila até o destino responder 2xx). O worker entrega com assinatura HMAC
// e tenta de novo com espera crescente. Destino que falha demais é desativado e avisado na tela.

export const webhookAad = (tenantId: string, id: string) => `webhook:${tenantId}:${id}`;
const RETRY_SEC = [60, 300, 1800, 7200, 21600];   // 1 min, 5 min, 30 min, 2 h, 6 h → 6 tentativas no total
const DISABLE_AFTER = 30;                          // falhas seguidas até desativar o destino

/** Assinatura: HMAC-SHA256 de "<timestamp>.<corpo>" com o segredo do webhook. */
export function signPayload(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/** Enfileira o evento para os webhooks ativos que o assinam. `data` só é montado se houver alguém ouvindo. */
export async function emitWebhook(db: Db, tenantId: string, event: WebhookEvent, data: object | (() => Promise<object | null>)): Promise<void> {
  const hooks = (await db.query(`SELECT id FROM webhooks WHERE tenant_id = $1 AND active AND $2 = ANY(events)`, [tenantId, event])).rows;
  if (!hooks.length) return;
  const payload = typeof data === 'function' ? await data() : data;
  if (!payload) return;
  for (const h of hooks) {
    await db.query(
      `INSERT INTO webhook_deliveries (tenant_id, webhook_id, event, payload) VALUES ($1,$2,$3,$4)`,
      [tenantId, h.id, event, JSON.stringify({ event, occurredAt: new Date().toISOString(), data: payload })],
    );
  }
}

// ---------------------------------------------------------------- formatos enviados
export async function conversationPayload(db: Db, conversationId: string) {
  const r = (await db.query(
    `SELECT c.id, c.status, c.handler, c.created_at, c.closed_at, c.assigned_user_id, u.name AS assigned_name, c.department_id, d.name AS department_name,
            c.connection_id, ct.id AS contact_id, COALESCE(ct.name, ct.push_name) AS contact_name, ct.phone
       FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
       LEFT JOIN users u ON u.id = c.assigned_user_id LEFT JOIN departments d ON d.id = c.department_id
      WHERE c.id = $1`, [conversationId],
  )).rows[0];
  if (!r) return null;
  return {
    conversation: {
      id: r.id, status: r.status, handler: r.handler, createdAt: r.created_at, closedAt: r.closed_at, connectionId: r.connection_id,
      assignedUser: r.assigned_user_id ? { id: r.assigned_user_id, name: r.assigned_name } : null,
      department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
    },
    contact: { id: r.contact_id, name: r.contact_name, phone: r.phone },
  };
}

export async function messagePayload(db: Db, messageId: string) {
  const m = (await db.query(
    `SELECT m.id, m.conversation_id, m.direction, m.sender_type, m.type, m.body, m.created_at, m.media_id, u.name AS sender_name
       FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id WHERE m.id = $1`, [messageId],
  )).rows[0];
  if (!m) return null;
  const conv = await conversationPayload(db, m.conversation_id);
  return {
    message: { id: m.id, direction: m.direction, senderType: m.sender_type, senderName: m.sender_name, type: m.type, text: m.body, hasMedia: !!m.media_id, createdAt: m.created_at },
    ...conv,
  };
}

const CONV_EVENTS: Record<string, WebhookEvent> = {
  closed: 'conversation.closed', assigned: 'conversation.assigned', reopened: 'conversation.reopened', transferred: 'conversation.transferred',
};
/** Chamado pelo histórico da conversa: eventos relevantes viram webhook. */
export async function emitConversationEvent(db: Db, tenantId: string, conversationId: string, type: string, extra: object = {}): Promise<void> {
  const event = CONV_EVENTS[type];
  if (!event) return;
  await emitWebhook(db, tenantId, event, async () => {
    const p = await conversationPayload(db, conversationId);
    return p && { ...p, details: extra };
  });
}

// ---------------------------------------------------------------- entrega (worker)
interface Claimed { id: string; tenant_id: string; webhook_id: string; event_id: string; event: string; payload: unknown; attempts: number; url: string; secret_enc: string }

export async function deliverOne(d: Claimed): Promise<{ ok: boolean; status: number | null; body: string; error: string | null; ms: number }> {
  const started = Date.now();
  const body = JSON.stringify({ id: d.event_id, ...(d.payload as object) });
  const ts = Math.floor(Date.now() / 1000).toString();
  try {
    await assertPublicUrl(d.url);
    const secret = decryptSecret(d.secret_enc, webhookAad(d.tenant_id, d.webhook_id));
    const res = await safeFetch(d.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json', 'user-agent': 'Plataforma-Webhooks/1.0',
        'x-webhook-event': d.event, 'x-webhook-id': d.event_id, 'x-webhook-timestamp': ts, 'x-webhook-signature': signPayload(secret, ts, body),
      },
      body,
    });
    const text = (await res.text().catch(() => '')).slice(0, 1000);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, body: text, error: res.status >= 300 && res.status < 400 ? 'Redirecionamento não é seguido; use a URL final.' : null, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, status: null, body: '', error: (err as Error).message.slice(0, 300), ms: Date.now() - started };
  }
}

export async function tickWebhooks(): Promise<number> {
  // Reserva (com prazo) para que dois workers não entreguem a mesma coisa.
  const claimed: Claimed[] = await withSystem(async db => (await db.query(
    `UPDATE webhook_deliveries d SET next_attempt_at = now() + interval '2 minutes'
       FROM webhooks w
      WHERE w.id = d.webhook_id AND w.active AND d.id IN (
        SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 25 FOR UPDATE SKIP LOCKED)
      RETURNING d.id, d.tenant_id, d.webhook_id, d.event_id, d.event, d.payload, d.attempts, w.url, w.secret_enc`,
  )).rows);
  await Promise.all(claimed.map(async d => {
    const r = await deliverOne(d);
    const attempts = d.attempts + 1;
    await withSystem(async db => {
      if (r.ok) {
        await db.query(
          `UPDATE webhook_deliveries SET status = 'success', attempts = $2, response_status = $3, response_body = $4, error = NULL, duration_ms = $5, delivered_at = now() WHERE id = $1`,
          [d.id, attempts, r.status, r.body, r.ms]);
        await db.query('UPDATE webhooks SET failure_streak = 0 WHERE id = $1', [d.webhook_id]);
        return;
      }
      const final = attempts > RETRY_SEC.length;
      await db.query(
        `UPDATE webhook_deliveries SET status = $2, attempts = $3, response_status = $4, response_body = $5, error = $6, duration_ms = $7,
                next_attempt_at = now() + make_interval(secs => $8) WHERE id = $1`,
        [d.id, final ? 'failed' : 'pending', attempts, r.status, r.body, r.error ?? `Destino respondeu ${r.status}`, r.ms, RETRY_SEC[Math.min(attempts - 1, RETRY_SEC.length - 1)]]);
      const w = (await db.query('UPDATE webhooks SET failure_streak = failure_streak + 1 WHERE id = $1 RETURNING failure_streak', [d.webhook_id])).rows[0];
      if (w && w.failure_streak >= DISABLE_AFTER) {
        await db.query(`UPDATE webhooks SET active = false, disabled_reason = $2 WHERE id = $1`, [d.webhook_id, `Desativado depois de ${DISABLE_AFTER} falhas seguidas. Corrija o destino e reative.`]);
      }
    });
  }));
  return claimed.length;
}
