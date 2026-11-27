import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { badRequest, notFound } from '../lib/errors.js';
import { mediaUrl } from '../lib/signed-url.js';
import { assertFeature, assertLimit } from '../services/limits.js';
import { saveMedia } from '../services/media.js';
import { EMPTY_AUDIENCE, campaignStats, materializeRecipients, previewAudience, type Audience } from '../services/campaigns.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

async function featureGuard(req: FastifyRequest) {
  const auth = tenantAuth(req);
  await tdb(req, db => assertFeature(db, auth.tenantId, 'campaigns'));
}
const editGuard = { preHandler: [requireTenant('campaigns.create'), featureGuard] };
const runGuard = { preHandler: [requireTenant('campaigns.run'), featureGuard] };

const audienceSchema = z.object({
  tagIds: z.array(z.string().uuid()).max(50).default([]),
  tagMatch: z.enum(['any', 'all']).default('any'),
  excludeTagIds: z.array(z.string().uuid()).max(50).default([]),
  ownerUserId: z.string().uuid().nullable().default(null),
  stageId: z.string().uuid().nullable().default(null),
  createdFrom: z.string().date().nullable().default(null),
  createdTo: z.string().date().nullable().default(null),
  contactIds: z.array(z.string().uuid()).max(5000).default([]),
}).default(EMPTY_AUDIENCE);

const campaignSchema = z.object({
  name: z.string().trim().min(2).max(120),
  connectionId: z.string().uuid().nullable().default(null),
  body: z.string().max(4000).default(''),
  mediaId: z.string().uuid().nullable().default(null),
  audience: audienceSchema,
  minDelaySec: z.number().int().min(5).max(3600).default(15),
  maxDelaySec: z.number().int().min(5).max(3600).default(45),
  dailyLimit: z.number().int().min(1).max(5000).default(300),
  windowStart: time.default('08:00'),
  windowEnd: time.default('20:00'),
});

const campaignDto = (r: any, stats?: any) => ({
  id: r.id, name: r.name, status: r.status, connectionId: r.connection_id, connectionName: r.connection_name ?? null, body: r.body,
  media: r.media_id ? { id: r.media_id, url: mediaUrl(r.tenant_id, r.media_id), mime: r.media_mime, filename: r.media_filename } : null,
  audience: { ...EMPTY_AUDIENCE, ...r.audience }, minDelaySec: r.min_delay_sec, maxDelaySec: r.max_delay_sec, dailyLimit: r.daily_limit,
  windowStart: r.window_start, windowEnd: r.window_end, scheduledAt: r.scheduled_at, pauseReason: r.pause_reason, total: r.total,
  createdByName: r.created_by_name ?? null, launchedAt: r.launched_at, startedAt: r.started_at, finishedAt: r.finished_at, createdAt: r.created_at,
  stats: stats ?? null,
});

const CAMPAIGN_SELECT = `
  SELECT c.*, w.name AS connection_name, f.mime AS media_mime, f.filename AS media_filename, u.name AS created_by_name
    FROM campaigns c LEFT JOIN wa_connections w ON w.id = c.connection_id
    LEFT JOIN media_files f ON f.id = c.media_id LEFT JOIN users u ON u.id = c.created_by`;

async function checkRefs(db: Db, b: { connectionId: string | null; mediaId: string | null; audience?: Audience }) {
  if (b.connectionId && !(await db.query('SELECT 1 FROM wa_connections WHERE id = $1', [b.connectionId])).rowCount) throw badRequest('Número de WhatsApp não encontrado.');
  if (b.mediaId && !(await db.query('SELECT 1 FROM media_files WHERE id = $1', [b.mediaId])).rowCount) throw badRequest('Arquivo não encontrado.');
  const a = b.audience;
  if (!a) return;
  const ids = [...a.tagIds, ...a.excludeTagIds];
  if (ids.length && (await db.query('SELECT count(*)::int AS n FROM tags WHERE id = ANY($1::uuid[])', [ids])).rows[0].n !== new Set(ids).size) throw badRequest('Uma etiqueta do público não existe.');
  if (a.stageId && !(await db.query('SELECT 1 FROM pipeline_stages WHERE id = $1', [a.stageId])).rowCount) throw badRequest('Etapa do pipeline não encontrada.');
}

export async function campaignRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- campanhas
  app.get('/api/campaigns', editGuard, async req => tdb(req, async db => {
    const rows = (await db.query(`${CAMPAIGN_SELECT} ORDER BY c.created_at DESC LIMIT 200`)).rows;
    const out = [];
    for (const r of rows) out.push(campaignDto(r, r.status === 'draft' ? null : await campaignStats(db, r.id)));
    return { campaigns: out };
  }));

  app.get('/api/campaigns/:id', editGuard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const r = (await db.query(`${CAMPAIGN_SELECT} WHERE c.id = $1`, [id])).rows[0];
      if (!r) throw notFound('Campanha não encontrada.');
      return campaignDto(r, await campaignStats(db, id));
    });
  });

  app.post('/api/campaigns/audience-preview', editGuard, async req => {
    const a = parse(audienceSchema, req.body ?? {});
    const auth = tenantAuth(req);
    return tdb(req, db => previewAudience(db, auth.tenantId, a));
  });

  app.post('/api/campaigns', editGuard, async (req, res) => {
    const b = parse(campaignSchema, req.body);
    const auth = tenantAuth(req);
    if (b.maxDelaySec < b.minDelaySec) throw badRequest('O intervalo máximo precisa ser maior que o mínimo.');
    const out = await tdb(req, async db => {
      await checkRefs(db, b);
      const r = (await db.query(
        `INSERT INTO campaigns (tenant_id, name, connection_id, body, media_id, audience, min_delay_sec, max_delay_sec, daily_limit, window_start, window_end, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [auth.tenantId, b.name, b.connectionId, b.body, b.mediaId, JSON.stringify(b.audience), b.minDelaySec, b.maxDelaySec, b.dailyLimit, b.windowStart, b.windowEnd, auth.userId],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'campaign.created', targetType: 'campaign', targetId: r.id, ...clientInfo(req), metadata: { name: b.name } });
      return { id: r.id };
    });
    return res.code(201).send(out);
  });

  app.put('/api/campaigns/:id', editGuard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(campaignSchema, req.body);
    if (b.maxDelaySec < b.minDelaySec) throw badRequest('O intervalo máximo precisa ser maior que o mínimo.');
    return tdb(req, async db => {
      const cur = (await db.query('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw notFound('Campanha não encontrada.');
      await checkRefs(db, b);
      if (cur.status === 'draft') {
        await db.query(
          `UPDATE campaigns SET name = $2, connection_id = $3, body = $4, media_id = $5, audience = $6, min_delay_sec = $7, max_delay_sec = $8,
                  daily_limit = $9, window_start = $10, window_end = $11 WHERE id = $1`,
          [id, b.name, b.connectionId, b.body, b.mediaId, JSON.stringify(b.audience), b.minDelaySec, b.maxDelaySec, b.dailyLimit, b.windowStart, b.windowEnd],
        );
      } else if (['scheduled', 'running', 'paused'].includes(cur.status)) {
        // Depois de disparada, o público e a mensagem ficam fixos; só o ritmo de envio pode mudar.
        await db.query(`UPDATE campaigns SET name = $2, min_delay_sec = $3, max_delay_sec = $4, daily_limit = $5, window_start = $6, window_end = $7 WHERE id = $1`,
          [id, b.name, b.minDelaySec, b.maxDelaySec, b.dailyLimit, b.windowStart, b.windowEnd]);
      } else throw badRequest('Campanha encerrada não pode ser editada. Use "Duplicar".');
      return { ok: true };
    });
  });

  app.delete('/api/campaigns/:id', editGuard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = (await db.query(`DELETE FROM campaigns WHERE id = $1 AND status IN ('draft','completed','cancelled') RETURNING name`, [id])).rows[0];
      if (!r) throw badRequest('Só rascunhos e campanhas encerradas podem ser excluídas (cancele antes).');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'campaign.deleted', targetType: 'campaign', targetId: id, ...clientInfo(req), metadata: { name: r.name } });
      return { ok: true };
    });
  });

  app.post('/api/campaigns/:id/duplicate', editGuard, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const r = (await db.query(
        `INSERT INTO campaigns (tenant_id, name, connection_id, body, media_id, audience, min_delay_sec, max_delay_sec, daily_limit, window_start, window_end, created_by)
         SELECT tenant_id, left(name || ' (cópia)', 120), connection_id, body, media_id, audience, min_delay_sec, max_delay_sec, daily_limit, window_start, window_end, $2
           FROM campaigns WHERE id = $1 RETURNING id`, [id, auth.userId],
      )).rows[0];
      if (!r) throw notFound('Campanha não encontrada.');
      return { id: r.id };
    });
    return res.code(201).send(out);
  });

  // Disparo (agora ou agendado): o público vira uma lista fixa neste momento.
  app.post('/api/campaigns/:id/launch', runGuard, async req => {
    const { id } = parse(idParam, req.params);
    const { scheduledAt } = parse(z.object({ scheduledAt: z.string().datetime({ offset: true }).nullable().default(null) }), req.body ?? {});
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const c = (await db.query('SELECT * FROM campaigns WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!c) throw notFound('Campanha não encontrada.');
      if (c.status !== 'draft') throw badRequest('Esta campanha já foi disparada.');
      if (!c.connection_id) throw badRequest('Escolha o número de WhatsApp que vai enviar.');
      if (!c.body.trim() && !c.media_id) throw badRequest('Escreva a mensagem ou anexe um arquivo.');
      if (scheduledAt && new Date(scheduledAt).getTime() < Date.now() - 60_000) throw badRequest('A data agendada já passou.');
      await assertLimit(db, auth.tenantId, 'campaigns_month');
      const total = await materializeRecipients(db, auth.tenantId, id, { ...EMPTY_AUDIENCE, ...c.audience });
      if (!total) throw badRequest('Nenhum contato no público (contatos sem telefone ou descadastrados ficam de fora).');
      await assertLimit(db, auth.tenantId, 'messages_month', total);
      await db.query(
        `UPDATE campaigns SET total = $2, launched_at = now(), status = $3, scheduled_at = $4,
                started_at = CASE WHEN $3 = 'running' THEN now() END, next_send_at = CASE WHEN $3 = 'running' THEN now() END WHERE id = $1`,
        [id, total, scheduledAt ? 'scheduled' : 'running', scheduledAt],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'campaign.launched', targetType: 'campaign', targetId: id, ...clientInfo(req), metadata: { total, scheduledAt } });
      return { ok: true, total };
    });
  });

  const transition = (path: string, from: string[], to: string, action: string, extra = '') =>
    app.post(`/api/campaigns/:id/${path}`, runGuard, async req => {
      const { id } = parse(idParam, req.params);
      const auth = tenantAuth(req);
      return tdb(req, async db => {
        const r = await db.query(`UPDATE campaigns SET status = $2 ${extra} WHERE id = $1 AND status = ANY($3) RETURNING id`, [id, to, from]);
        if (!r.rowCount) throw badRequest('Não é possível fazer isso no estado atual da campanha.');
        await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action, targetType: 'campaign', targetId: id, ...clientInfo(req) });
        return { ok: true };
      });
    });
  transition('pause', ['running', 'scheduled'], 'paused', 'campaign.paused', `, pause_reason = 'Pausada manualmente.', next_send_at = NULL`);
  transition('resume', ['paused'], 'running', 'campaign.resumed', ', pause_reason = NULL, next_send_at = now(), started_at = COALESCE(started_at, now())');
  transition('cancel', ['running', 'scheduled', 'paused'], 'cancelled', 'campaign.cancelled', ', next_send_at = NULL, finished_at = now()');

  app.get('/api/campaigns/:id/recipients', editGuard, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ status: z.enum(['pending', 'sent', 'skipped', 'failed', 'delivered', 'read', 'replied']).optional(), page: z.coerce.number().int().min(1).default(1) }), req.query);
    return tdb(req, async db => {
      const filter: Record<string, string> = {
        pending: `r.status = 'pending'`, sent: `r.status = 'sent'`, skipped: `r.status = 'skipped'`,
        failed: `(r.status = 'failed' OR m.status = 'failed')`, delivered: `m.status IN ('delivered','read')`, read: `m.status = 'read'`,
        replied: `EXISTS (SELECT 1 FROM messages i JOIN conversations cv ON cv.id = i.conversation_id WHERE cv.contact_id = r.contact_id AND i.direction = 'in' AND i.created_at > r.sent_at AND i.created_at < r.sent_at + interval '7 days')`,
      };
      const rows = (await db.query(
        `SELECT r.id, r.status, r.error, r.sent_at, r.contact_id, COALESCE(ct.name, ct.push_name) AS name, ct.phone, m.status AS message_status, m.error AS message_error
           FROM campaign_recipients r JOIN contacts ct ON ct.id = r.contact_id LEFT JOIN messages m ON m.id = r.message_id
          WHERE r.campaign_id = $1 ${q.status ? `AND ${filter[q.status]}` : ''}
          ORDER BY r.id LIMIT 100 OFFSET $2`, [id, (q.page - 1) * 100],
      )).rows;
      return {
        recipients: rows.map(r => ({ id: r.id, contactId: r.contact_id, name: r.name, phone: r.phone, status: r.status, messageStatus: r.message_status, error: r.error ?? r.message_error, sentAt: r.sent_at })),
      };
    });
  });

  app.post('/api/campaigns/media', { ...editGuard, bodyLimit: 17 * 1024 * 1024 }, async req => {
    const file = await req.file({ limits: { fileSize: 16 * 1024 * 1024, files: 1 } });
    if (!file) throw badRequest('Envie o arquivo.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw badRequest('O arquivo pode ter no máximo 16 MB.');
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      await assertLimit(db, auth.tenantId, 'storage_mb', Math.ceil(buf.length / 1048576));
      const mime = file.mimetype.split(';')[0].toLowerCase();
      const id = await saveMedia(db, auth.tenantId, buf, mime, file.filename);
      return { id, url: mediaUrl(auth.tenantId, id), mime, filename: file.filename };
    });
  });

  // ---------------------------------------------------------------- mensagens agendadas
  const schedSchema = z.object({
    contactId: z.string().uuid(),
    connectionId: z.string().uuid().nullable().default(null),
    body: z.string().max(4000).default(''),
    mediaId: z.string().uuid().nullable().default(null),
    sendAt: z.string().datetime({ offset: true }),
    recurrence: z.enum(['none', 'daily', 'weekly', 'monthly']).default('none'),
    note: z.string().max(300).default(''),
  });
  const schedGuard = { preHandler: requireTenant('conversations.reply') };
  const SCHED_SELECT = `
    SELECT s.*, COALESCE(ct.name, ct.push_name) AS contact_name, ct.phone, w.name AS connection_name, u.name AS created_by_name
      FROM scheduled_messages s JOIN contacts ct ON ct.id = s.contact_id
      LEFT JOIN wa_connections w ON w.id = s.connection_id LEFT JOIN users u ON u.id = s.created_by`;
  const schedDto = (r: any) => ({
    id: r.id, contactId: r.contact_id, contactName: r.contact_name, phone: r.phone, connectionId: r.connection_id, connectionName: r.connection_name,
    body: r.body, mediaId: r.media_id, sendAt: r.send_at, recurrence: r.recurrence, status: r.status, sentCount: r.sent_count, error: r.error,
    note: r.note, createdBy: r.created_by, createdByName: r.created_by_name, createdAt: r.created_at,
  });
  // Cada um vê os próprios agendamentos; quem vê todas as conversas vê os da equipe.
  const mineOnly = (req: FastifyRequest) => !tenantAuth(req).permissions.has('conversations.view_all');

  app.get('/api/scheduled-messages', schedGuard, async req => {
    const q = parse(z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(), status: z.enum(['pending', 'sent', 'failed', 'cancelled']).optional(), contactId: z.string().uuid().optional() }), req.query);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const rows = (await db.query(
        `${SCHED_SELECT} WHERE ($1::timestamptz IS NULL OR s.send_at >= $1) AND ($2::timestamptz IS NULL OR s.send_at < $2)
            AND ($3::text IS NULL OR s.status = $3) AND ($4::uuid IS NULL OR s.contact_id = $4) AND (NOT $5 OR s.created_by = $6)
          ORDER BY s.send_at LIMIT 500`, [q.from ?? null, q.to ?? null, q.status ?? null, q.contactId ?? null, mineOnly(req), auth.userId],
      )).rows;
      // Campanhas agendadas/rodando no período entram no calendário.
      const campaigns = auth.permissions.has('campaigns.create') ? (await db.query(
        `SELECT id, name, status, COALESCE(scheduled_at, started_at) AS at FROM campaigns
          WHERE status IN ('scheduled','running','paused','completed') AND ($1::timestamptz IS NULL OR COALESCE(scheduled_at, started_at) >= $1)
            AND ($2::timestamptz IS NULL OR COALESCE(scheduled_at, started_at) < $2)`, [q.from ?? null, q.to ?? null],
      )).rows : [];
      return { scheduled: rows.map(schedDto), campaigns };
    });
  });

  app.post('/api/scheduled-messages', schedGuard, async (req, res) => {
    const b = parse(schedSchema, req.body);
    const auth = tenantAuth(req);
    if (!b.body.trim() && !b.mediaId) throw badRequest('Escreva a mensagem.');
    if (new Date(b.sendAt).getTime() < Date.now() - 60_000) throw badRequest('Escolha uma data no futuro.');
    const out = await tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id = $1 AND phone IS NOT NULL', [b.contactId])).rowCount) throw badRequest('Contato não encontrado ou sem telefone.');
      await checkRefs(db, { connectionId: b.connectionId, mediaId: b.mediaId });
      const pending = (await db.query(`SELECT count(*)::int AS n FROM scheduled_messages WHERE status = 'pending'`)).rows[0].n;
      if (pending >= 5000) throw badRequest('Limite de 5.000 mensagens agendadas pendentes.');
      return (await db.query(
        `INSERT INTO scheduled_messages (tenant_id, contact_id, connection_id, body, media_id, send_at, recurrence, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [auth.tenantId, b.contactId, b.connectionId, b.body, b.mediaId, b.sendAt, b.recurrence, b.note, auth.userId],
      )).rows[0];
    });
    return res.code(201).send(out);
  });

  app.put('/api/scheduled-messages/:id', schedGuard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(schedSchema, req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      await checkRefs(db, { connectionId: b.connectionId, mediaId: b.mediaId });
      const r = await db.query(
        `UPDATE scheduled_messages SET contact_id = $2, connection_id = $3, body = $4, media_id = $5, send_at = $6, recurrence = $7, note = $8, error = NULL
          WHERE id = $1 AND status IN ('pending','failed') AND (NOT $9 OR created_by = $10)`,
        [id, b.contactId, b.connectionId, b.body, b.mediaId, b.sendAt, b.recurrence, b.note, mineOnly(req), auth.userId],
      );
      if (!r.rowCount) throw notFound('Agendamento não encontrado ou já enviado.');
      await db.query(`UPDATE scheduled_messages SET status = 'pending' WHERE id = $1`, [id]);
      return { ok: true };
    });
  });

  app.post('/api/scheduled-messages/:id/cancel', schedGuard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query(`UPDATE scheduled_messages SET status = 'cancelled' WHERE id = $1 AND status IN ('pending','failed') AND (NOT $2 OR created_by = $3)`, [id, mineOnly(req), auth.userId]);
      if (!r.rowCount) throw notFound('Agendamento não encontrado ou já enviado.');
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- acompanhamento automático
  const ruleSchema = z.object({
    name: z.string().trim().min(2).max(80),
    active: z.boolean().default(true),
    trigger: z.enum(['no_reply', 'after_close']),
    delayMinutes: z.number().int().min(5).max(43200),
    body: z.string().trim().min(1).max(2000),
    connectionIds: z.array(z.string().uuid()).default([]),
    departmentIds: z.array(z.string().uuid()).default([]),
    respectOptOut: z.boolean().default(true),
    onlyInHours: z.boolean().default(false),
  });
  const ruleGuard = { preHandler: requireTenant('settings.manage') };
  const ruleDto = (r: any) => ({
    id: r.id, name: r.name, active: r.active, trigger: r.trigger, delayMinutes: r.delay_minutes, body: r.body, connectionIds: r.connection_ids,
    departmentIds: r.department_ids, respectOptOut: r.respect_opt_out, onlyInHours: r.only_in_hours, sentLast30: r.sent_30 ?? 0,
  });
  const ruleParams = (b: z.infer<typeof ruleSchema>) => [b.name, b.active, b.trigger, b.delayMinutes, b.body, b.connectionIds, b.departmentIds, b.respectOptOut, b.onlyInHours];

  app.get('/api/followup-rules', ruleGuard, async req => tdb(req, async db => ({
    rules: (await db.query(
      `SELECT r.*, (SELECT count(*)::int FROM followup_log l WHERE l.rule_id = r.id AND l.created_at > now() - interval '30 days') AS sent_30
         FROM followup_rules r ORDER BY r.created_at`,
    )).rows.map(ruleDto),
  })));
  app.post('/api/followup-rules', ruleGuard, async (req, res) => {
    const b = parse(ruleSchema, req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      if ((await db.query('SELECT count(*)::int AS n FROM followup_rules')).rows[0].n >= 30) throw badRequest('Máximo de 30 regras.');
      return (await db.query(
        `INSERT INTO followup_rules (name, active, trigger, delay_minutes, body, connection_ids, department_ids, respect_opt_out, only_in_hours, tenant_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [...ruleParams(b), auth.tenantId, auth.userId],
      )).rows[0];
    });
    return res.code(201).send(out);
  });
  app.put('/api/followup-rules/:id', ruleGuard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(ruleSchema, req.body);
    return tdb(req, async db => {
      const r = await db.query(
        `UPDATE followup_rules SET name = $1, active = $2, trigger = $3, delay_minutes = $4, body = $5, connection_ids = $6, department_ids = $7,
                respect_opt_out = $8, only_in_hours = $9 WHERE id = $10`, [...ruleParams(b), id],
      );
      if (!r.rowCount) throw notFound('Regra não encontrada.');
      return { ok: true };
    });
  });
  app.delete('/api/followup-rules/:id', ruleGuard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      if (!(await db.query('DELETE FROM followup_rules WHERE id = $1', [id])).rowCount) throw notFound('Regra não encontrada.');
      return { ok: true };
    });
  });
}
