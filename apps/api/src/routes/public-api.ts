import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { addEvent, queueSystemMessage, runAfterCommit, type AfterCommit } from '../services/attendance.js';
import { conversationForSend } from '../services/campaigns.js';
import { applyStageAutomation, cleanCustomFields, contactEvent, contactPayload, dealEvent, dealPayload, ensureDefaultPipeline, setContactTags } from '../services/crm.js';
import { assertLimit } from '../services/limits.js';
import { adb, apiAuth, requireApiToken } from '../http/api-auth.js';
import { parse } from '../http/guards.js';
import { normalizePhone } from './conversations.js';

// API pública versão 1. Documentação: /api/v1/docs (OpenAPI em /api/v1/openapi.json).
// Respostas e erros em JSON: { error, message }. Datas em ISO 8601 (UTC).

const idParam = z.object({ id: z.string().uuid() });
const page = { limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(100000).default(0) };

const contactFields = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  lastName: z.string().trim().max(120).nullable().optional(),
  email: z.string().trim().email().max(200).nullable().optional(),
  company: z.string().trim().max(120).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  state: z.string().trim().max(40).nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  optOut: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(50).optional(),            // nomes; cria as que não existirem
  removeTags: z.array(z.string().trim().min(1).max(40)).max(50).optional(),
});

async function tagIdsByName(db: Db, tenantId: string, names: string[], create: boolean): Promise<string[]> {
  const ids: string[] = [];
  for (const name of [...new Set(names)]) {
    let id = (await db.query('SELECT id FROM tags WHERE lower(name) = lower($1)', [name])).rows[0]?.id;
    if (!id && create) id = (await db.query('INSERT INTO tags (tenant_id, name) VALUES ($1,$2) RETURNING id', [tenantId, name])).rows[0].id;
    if (id) ids.push(id);
  }
  return ids;
}

async function applyContactFields(db: Db, tenantId: string, id: string, b: z.infer<typeof contactFields>) {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
  if (b.name !== undefined) set('name', b.name);
  if (b.lastName !== undefined) set('last_name', b.lastName);
  if (b.email !== undefined) set('email', b.email);
  if (b.company !== undefined) set('company', b.company);
  if (b.city !== undefined) set('city', b.city);
  if (b.state !== undefined) set('state', b.state);
  if (b.customFields) { params.push(JSON.stringify(await cleanCustomFields(db, 'contact', b.customFields))); sets.push(`custom_fields = custom_fields || $${params.length}::jsonb`); }
  if (b.optOut !== undefined) set('opt_out', b.optOut);
  if (sets.length) await db.query(`UPDATE contacts SET ${sets.join(', ')} WHERE id = $1`, params);
  // Horário do descadastro: mantém o original se já estava descadastrado.
  if (b.optOut !== undefined) await db.query('UPDATE contacts SET opt_out_at = CASE WHEN opt_out THEN COALESCE(opt_out_at, now()) ELSE NULL END WHERE id = $1', [id]);
  const add = b.tags?.length ? await tagIdsByName(db, tenantId, b.tags, true) : [];
  const remove = b.removeTags?.length ? await tagIdsByName(db, tenantId, b.removeTags, false) : [];
  if (add.length || remove.length) await setContactTags(db, tenantId, id, add, remove, null);
}

/** Acha o contato pelo telefone ou cria. */
async function upsertByPhone(db: Db, tenantId: string, phoneRaw: string, source: string): Promise<{ id: string; created: boolean }> {
  const phone = normalizePhone(phoneRaw);
  if (!phone) throw badRequest('Telefone inválido. Use DDI + DDD + número (ex.: 5511988887777).');
  const found = (await db.query('SELECT id FROM contacts WHERE phone = $1 ORDER BY created_at LIMIT 1', [phone])).rows[0];
  if (found) return { id: found.id, created: false };
  const r = (await db.query(
    `INSERT INTO contacts (tenant_id, wa_id, phone, source) VALUES ($1,$2,$2,$3)
     ON CONFLICT (tenant_id, wa_id) DO UPDATE SET phone = EXCLUDED.phone RETURNING id, (xmax = 0) AS inserted`, [tenantId, phone, source],
  )).rows[0];
  if (r.inserted) await contactEvent(db, tenantId, r.id, 'created', null, { source });
  return { id: r.id, created: r.inserted };
}

export async function publicApiRoutes(app: FastifyInstance) {
  app.get('/api/v1/me', { preHandler: requireApiToken() }, async req => {
    const a = apiAuth(req);
    return adb(req, async db => {
      const t = (await db.query('SELECT name FROM tenants WHERE id = $1', [a.tenantId])).rows[0];
      const conns = (await db.query('SELECT id, name, phone, status FROM wa_connections ORDER BY created_at')).rows;
      return { company: { id: a.tenantId, name: t?.name }, token: { id: a.tokenId, name: a.tokenName, scopes: [...a.scopes] }, connections: conns };
    });
  });

  // ---------------------------------------------------------------- contatos
  app.get('/api/v1/contacts', { preHandler: requireApiToken('contacts:read') }, async req => {
    const q = parse(z.object({ ...page, phone: z.string().optional(), q: z.string().trim().max(100).optional(), tag: z.string().trim().max(40).optional(), updatedSince: z.string().datetime({ offset: true }).optional() }), req.query);
    return adb(req, async db => {
      const w: string[] = ['TRUE'];
      const params: unknown[] = [];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      if (q.phone) { const ph = normalizePhone(q.phone); if (!ph) throw badRequest('Telefone inválido.'); w.push(`c.phone = ${p(ph)}`); }
      if (q.q) w.push(`(COALESCE(c.name, c.push_name, '') ILIKE ${p(`%${q.q}%`)} OR c.email ILIKE $${params.length})`);
      if (q.tag) w.push(`EXISTS (SELECT 1 FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id AND lower(t.name) = lower(${p(q.tag)}))`);
      if (q.updatedSince) w.push(`c.updated_at >= ${p(q.updatedSince)}`);
      const total = (await db.query(`SELECT count(*)::int AS n FROM contacts c WHERE ${w.join(' AND ')}`, params)).rows[0].n;
      const ids = (await db.query(`SELECT c.id FROM contacts c WHERE ${w.join(' AND ')} ORDER BY c.created_at DESC LIMIT ${p(q.limit)} OFFSET ${p(q.offset)}`, params)).rows;
      const data = [];
      for (const r of ids) data.push((await contactPayload(db, r.id))!.contact);
      return { data, total, limit: q.limit, offset: q.offset };
    });
  });

  app.get('/api/v1/contacts/:id', { preHandler: requireApiToken('contacts:read') }, async req => {
    const { id } = parse(idParam, req.params);
    return adb(req, async db => {
      const c = await contactPayload(db, id);
      if (!c) throw notFound('Contato não encontrado.');
      return c.contact;
    });
  });

  // Cria ou atualiza pelo telefone (idempotente).
  app.post('/api/v1/contacts', { preHandler: requireApiToken('contacts:write') }, async (req, res) => {
    const b = parse(contactFields.extend({ phone: z.string().trim().min(8).max(30) }), req.body);
    const out = await adb(req, async (db, a) => {
      const c = await upsertByPhone(db, a.tenantId, b.phone, 'api');
      await applyContactFields(db, a.tenantId, c.id, b);
      return { created: c.created, contact: (await contactPayload(db, c.id))!.contact };
    });
    return res.code(out.created ? 201 : 200).send(out.contact);
  });

  app.patch('/api/v1/contacts/:id', { preHandler: requireApiToken('contacts:write') }, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(contactFields, req.body);
    return adb(req, async (db, a) => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id = $1', [id])).rowCount) throw notFound('Contato não encontrado.');
      await applyContactFields(db, a.tenantId, id, b);
      return (await contactPayload(db, id))!.contact;
    });
  });

  // ---------------------------------------------------------------- mensagens
  app.post('/api/v1/messages', { preHandler: requireApiToken('messages:send') }, async (req, res) => {
    const b = parse(z.object({
      to: z.string().trim().min(8).max(30).optional(),
      contactId: z.string().uuid().optional(),
      text: z.string().trim().min(1).max(4096),
      connectionId: z.string().uuid().optional(),
      marketing: z.boolean().default(false),   // true = promocional: recusa quem se descadastrou
    }).refine(v => v.to || v.contactId, 'Informe "to" (telefone) ou "contactId".'), req.body);
    const after: AfterCommit = [];
    const out = await adb(req, async (db, a) => {
      const contactId = b.contactId ?? (await upsertByPhone(db, a.tenantId, b.to!, 'api')).id;
      const ct = (await db.query('SELECT phone, opt_out FROM contacts WHERE id = $1', [contactId])).rows[0];
      if (!ct) throw notFound('Contato não encontrado.');
      if (!ct.phone) throw badRequest('Este contato não tem telefone.');
      if (b.marketing && ct.opt_out) throw conflict('O contato pediu para não receber mensagens promocionais.', 'opted_out');
      const conn = (await db.query(
        b.connectionId ? 'SELECT id, status FROM wa_connections WHERE id = $1' : `SELECT id, status FROM wa_connections ORDER BY (status = 'connected') DESC, created_at LIMIT 1`,
        b.connectionId ? [b.connectionId] : [],
      )).rows[0];
      if (!conn) throw badRequest('Nenhum número de WhatsApp encontrado.');
      await assertLimit(db, a.tenantId, 'messages_month');
      const conv = await conversationForSend(db, a.tenantId, conn.id, contactId);
      const messageId = await queueSystemMessage(db, a.tenantId, conv, b.text, after, { metadata: { api: a.tokenName } });
      if (conv.status === 'open') await addEvent(db, a.tenantId, conv.id, 'api_message', null, { token: a.tokenName });
      return { id: messageId, conversationId: conv.id, contactId, status: 'queued', connectionStatus: conn.status };
    });
    await runAfterCommit(after);
    return res.code(202).send(out);
  });

  app.get('/api/v1/messages/:id', { preHandler: requireApiToken('conversations:read') }, async req => {
    const { id } = parse(idParam, req.params);
    return adb(req, async db => {
      const m = (await db.query('SELECT id, conversation_id, direction, sender_type, type, body, status, error, created_at FROM messages WHERE id = $1', [id])).rows[0];
      if (!m) throw notFound('Mensagem não encontrada.');
      return { id: m.id, conversationId: m.conversation_id, direction: m.direction, senderType: m.sender_type, type: m.type, text: m.body, status: m.status, error: m.error, createdAt: m.created_at };
    });
  });

  // ---------------------------------------------------------------- conversas
  app.get('/api/v1/conversations', { preHandler: requireApiToken('conversations:read') }, async req => {
    const q = parse(z.object({ ...page, status: z.enum(['open', 'closed']).optional(), contactId: z.string().uuid().optional(), updatedSince: z.string().datetime({ offset: true }).optional() }), req.query);
    return adb(req, async db => {
      const rows = (await db.query(
        `SELECT c.id, c.status, c.handler, c.contact_id, COALESCE(ct.name, ct.push_name) AS contact_name, ct.phone, c.assigned_user_id, u.name AS assigned_name,
                c.department_id, d.name AS department_name, c.connection_id, c.created_at, c.closed_at, c.last_message_at
           FROM conversations c JOIN contacts ct ON ct.id = c.contact_id LEFT JOIN users u ON u.id = c.assigned_user_id LEFT JOIN departments d ON d.id = c.department_id
          WHERE ($1::text IS NULL OR c.status = $1) AND ($2::uuid IS NULL OR c.contact_id = $2) AND ($3::timestamptz IS NULL OR c.updated_at >= $3)
          ORDER BY c.last_message_at DESC NULLS LAST LIMIT $4 OFFSET $5`, [q.status ?? null, q.contactId ?? null, q.updatedSince ?? null, q.limit, q.offset],
      )).rows;
      return {
        data: rows.map(r => ({
          id: r.id, status: r.status, handler: r.handler, contact: { id: r.contact_id, name: r.contact_name, phone: r.phone },
          assignedUser: r.assigned_user_id ? { id: r.assigned_user_id, name: r.assigned_name } : null,
          department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
          connectionId: r.connection_id, createdAt: r.created_at, closedAt: r.closed_at, lastMessageAt: r.last_message_at,
        })),
        limit: q.limit, offset: q.offset,
      };
    });
  });

  app.get('/api/v1/conversations/:id/messages', { preHandler: requireApiToken('conversations:read') }, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ ...page }), req.query);
    return adb(req, async db => {
      if (!(await db.query('SELECT 1 FROM conversations WHERE id = $1', [id])).rowCount) throw notFound('Conversa não encontrada.');
      const rows = (await db.query(
        `SELECT m.id, m.direction, m.sender_type, u.name AS sender_name, m.type, m.body, m.status, m.created_at, m.media_id
           FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id WHERE m.conversation_id = $1 ORDER BY m.created_at, m.id LIMIT $2 OFFSET $3`, [id, q.limit, q.offset],
      )).rows;
      return { data: rows.map(m => ({ id: m.id, direction: m.direction, senderType: m.sender_type, senderName: m.sender_name, type: m.type, text: m.body, hasMedia: !!m.media_id, status: m.status, createdAt: m.created_at })), limit: q.limit, offset: q.offset };
    });
  });

  // ---------------------------------------------------------------- oportunidades (CRM)
  app.get('/api/v1/deals', { preHandler: requireApiToken('crm:read') }, async req => {
    const q = parse(z.object({ ...page, pipelineId: z.string().uuid().optional(), status: z.enum(['open', 'won', 'lost']).optional(), contactId: z.string().uuid().optional() }), req.query);
    return adb(req, async db => {
      const ids = (await db.query(
        `SELECT id FROM deals WHERE ($1::uuid IS NULL OR pipeline_id = $1) AND ($2::text IS NULL OR status = $2) AND ($3::uuid IS NULL OR contact_id = $3)
          ORDER BY created_at DESC LIMIT $4 OFFSET $5`, [q.pipelineId ?? null, q.status ?? null, q.contactId ?? null, q.limit, q.offset],
      )).rows;
      const data = [];
      for (const r of ids) data.push(await dealPayload(db, r.id));
      return { data, limit: q.limit, offset: q.offset };
    });
  });

  app.get('/api/v1/pipelines', { preHandler: requireApiToken('crm:read') }, async req => adb(req, async (db, a) => {
    await ensureDefaultPipeline(db, a.tenantId);
    const pipes = (await db.query('SELECT id, name FROM pipelines ORDER BY sort_order, created_at')).rows;
    const stages = (await db.query('SELECT id, pipeline_id, name, kind FROM pipeline_stages ORDER BY sort_order')).rows;
    return { data: pipes.map(p => ({ ...p, stages: stages.filter(s => s.pipeline_id === p.id).map(s => ({ id: s.id, name: s.name, kind: s.kind })) })) };
  }));

  app.post('/api/v1/deals', { preHandler: requireApiToken('crm:write') }, async (req, res) => {
    const b = parse(z.object({
      title: z.string().trim().min(1).max(160), value: z.number().min(0).max(1e10).default(0), product: z.string().trim().max(160).optional(),
      contactId: z.string().uuid().optional(), phone: z.string().trim().min(8).max(30).optional(),
      pipelineId: z.string().uuid().optional(), stageId: z.string().uuid().optional(),
    }).refine(v => v.contactId || v.phone, 'Informe "contactId" ou "phone".'), req.body);
    const after: AfterCommit = [];
    const out = await adb(req, async (db, a) => {
      const contactId = b.contactId ?? (await upsertByPhone(db, a.tenantId, b.phone!, 'api')).id;
      if (!(await db.query('SELECT 1 FROM contacts WHERE id = $1', [contactId])).rowCount) throw notFound('Contato não encontrado.');
      const pipelineId = b.pipelineId ?? (await ensureDefaultPipeline(db, a.tenantId), (await db.query('SELECT id FROM pipelines ORDER BY sort_order, created_at LIMIT 1')).rows[0].id);
      const stage = b.stageId
        ? (await db.query('SELECT * FROM pipeline_stages WHERE id = $1 AND pipeline_id = $2', [b.stageId, pipelineId])).rows[0]
        : (await db.query(`SELECT * FROM pipeline_stages WHERE pipeline_id = $1 AND kind = 'open' ORDER BY sort_order LIMIT 1`, [pipelineId])).rows[0];
      if (!stage) throw badRequest('Pipeline ou etapa inválidos.');
      const d = (await db.query(
        `INSERT INTO deals (tenant_id, pipeline_id, stage_id, contact_id, title, value_cents, product, status, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8, CASE WHEN $8 <> 'open' THEN now() END) RETURNING id, contact_id`,
        [a.tenantId, pipelineId, stage.id, contactId, b.title, Math.round(b.value * 100), b.product ?? null, stage.kind],
      )).rows[0];
      await dealEvent(db, a.tenantId, d.id, 'created', null, { stage: stage.name, via: 'api' });
      await applyStageAutomation(db, a.tenantId, d, stage, null, after);
      return (await dealPayload(db, d.id))!;
    });
    await runAfterCommit(after);
    return res.code(201).send(out);
  });

  app.patch('/api/v1/deals/:id', { preHandler: requireApiToken('crm:write') }, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ stageId: z.string().uuid().optional(), title: z.string().trim().min(1).max(160).optional(), value: z.number().min(0).max(1e10).optional() }), req.body);
    const after: AfterCommit = [];
    const out = await adb(req, async (db, a) => {
      const deal = (await db.query('SELECT d.*, s.name AS stage_name FROM deals d JOIN pipeline_stages s ON s.id = d.stage_id WHERE d.id = $1 FOR UPDATE OF d', [id])).rows[0];
      if (!deal) throw notFound('Oportunidade não encontrada.');
      if (b.title !== undefined || b.value !== undefined) {
        await db.query('UPDATE deals SET title = COALESCE($2, title), value_cents = COALESCE($3, value_cents) WHERE id = $1', [id, b.title ?? null, b.value === undefined ? null : Math.round(b.value * 100)]);
      }
      if (b.stageId && b.stageId !== deal.stage_id) {
        const stage = (await db.query('SELECT * FROM pipeline_stages WHERE id = $1 AND pipeline_id = $2', [b.stageId, deal.pipeline_id])).rows[0];
        if (!stage) throw badRequest('Etapa inválida para este pipeline.');
        await db.query(
          `UPDATE deals SET stage_id = $2, status = $3, stage_entered_at = now(),
                  closed_at = CASE WHEN $3 = 'open' THEN NULL WHEN status <> $3 THEN now() ELSE closed_at END WHERE id = $1`, [id, stage.id, stage.kind]);
        await dealEvent(db, a.tenantId, id, 'stage_changed', null, { from: deal.stage_name, to: stage.name, kind: stage.kind, via: 'api' });
        await applyStageAutomation(db, a.tenantId, deal, stage, null, after);
      }
      return (await dealPayload(db, id))!;
    });
    await runAfterCommit(after);
    return out;
  });
}
