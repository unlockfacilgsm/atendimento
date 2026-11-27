import { emitWebhook, messagePayload } from '../services/webhooks.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { withSystem, type Db } from '../db/pool.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { verifyMediaSignature } from '../lib/signed-url.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { redis } from '../lib/redis.js';
import { assertLimit } from '../services/limits.js';
import { kindForMime, safeFilename, saveMedia } from '../services/media.js';
import {
  addEvent, assignConversation, closeConversation, convMeta, loadVisibleConversation, myDepartments, publishConversation,
  reopenConversation, runAfterCommit, setFlags, tenantAttendance, transferConversation, unassignConversation, visibilitySql,
  type AfterCommit, type Viewer,
} from '../services/attendance.js';
import { enqueuePresence, enqueueRead, enqueueSend, requeueSend } from '../wa/queue.js';
import { openConversation, upsertContact } from '../wa/ingest.js';
import { CONVERSATION_SELECT, MESSAGE_SELECT, conversationDto, messageDto, previewOf } from '../wa/dto.js';
import { parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';
import type { TenantAuth } from '../services/auth.js';
import type { SimCommand } from '../wa/sim-driver.js';

const idParam = z.object({ id: z.string().uuid() });

/** Telefone digitado → só dígitos com DDI. Números brasileiros sem 55 ganham o 55. */
export function normalizePhone(input: string): string | null {
  const d = input.replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) return `55${d}`;
  if (d.length >= 12 && d.length <= 15) return d;
  return null;
}

// Abas da caixa de entrada. Todas respeitam a visibilidade de quem consulta.
export const TABS = {
  all: `c.status = 'open'`,
  unassigned: `c.status = 'open' AND c.assigned_user_id IS NULL`,
  mine: `c.status = 'open' AND c.assigned_user_id = $ME`,
  waiting: `c.status = 'open' AND c.handler = 'waiting'`,
  in_progress: `c.status = 'open' AND c.handler = 'human'`,
  waiting_customer: `c.status = 'open' AND c.handler = 'human' AND c.last_message_direction = 'out'`,
  bot: `c.status = 'open' AND c.handler = 'bot'`,
  transferred: `c.status = 'open' AND c.transfer_pending`,
  on_hold: `c.status = 'open' AND c.on_hold`,
  priority: `c.status = 'open' AND c.priority`,
  closed: `c.status = 'closed'`,
} as const;
type Tab = keyof typeof TABS;

async function viewerFor(db: Db, auth: TenantAuth): Promise<Viewer> {
  return { userId: auth.userId, permissions: auth.permissions, departmentIds: await myDepartments(db, auth.tenantId, auth.userId) };
}

/** Conversa visível para quem pede (404 se não puder ver: não revela que existe). */
async function visibleConv(db: Db, auth: TenantAuth, id: string, forUpdate = false) {
  return loadVisibleConversation(db, await viewerFor(db, auth), id, forUpdate);
}

/** Grava a mensagem do atendente como "na fila". Assume a conversa se ninguém estiver com ela. */
async function queueOutgoing(db: Db, auth: TenantAuth, conv: any, p: { type: string; body: string | null; mediaId?: string | null; quotedId?: string | null; filename?: string | null }, after: AfterCommit) {
  if (!conv.connection_id) throw badRequest('Esta conversa não tem mais um número de WhatsApp vinculado.');
  if (conv.status !== 'open') throw conflict('Esta conversa está finalizada. Reabra para responder.', 'closed');
  if (conv.assigned_user_id && conv.assigned_user_id !== auth.userId) {
    throw conflict(`Esta conversa está com ${conv.assigned_name ?? 'outro atendente'}. Assuma ou peça a transferência para responder.`, 'assigned_to_other');
  }
  await assertLimit(db, auth.tenantId, 'messages_month');
  if (!conv.assigned_user_id) {
    await assignConversation(db, { tenantId: auth.tenantId, userId: auth.userId, permissions: auth.permissions }, conv, auth.userId, after);
  }
  let quoted: { id: string; preview: string } | null = null;
  if (p.quotedId) {
    const q = (await db.query('SELECT id, type, body FROM messages WHERE id = $1 AND conversation_id = $2', [p.quotedId, conv.id])).rows[0];
    if (!q) throw badRequest('Mensagem citada não encontrada nesta conversa.');
    quoted = { id: q.id, preview: previewOf(q.type, q.body) };
  }
  // Assinatura: o cliente vê "*Nome:*" antes do texto; no painel fica o texto puro.
  const { attendance } = await tenantAttendance(db, auth.tenantId);
  const metadata: Record<string, unknown> = {};
  if (attendance.signature) {
    const name = (await db.query('SELECT name FROM users WHERE id = $1', [auth.userId])).rows[0]?.name;
    if (name) metadata.sent_text = p.body ? `*${name}:*\n${p.body}` : `*${name}*`;
  }
  const m = (await db.query(
    `INSERT INTO messages (tenant_id, conversation_id, connection_id, direction, sender_type, sender_user_id, type, body, media_id, quoted_message_id, quoted_preview, status, metadata)
     VALUES ($1,$2,$3,'out','agent',$4,$5,$6,$7,$8,$9,'queued',$10) RETURNING id`,
    [auth.tenantId, conv.id, conv.connection_id, auth.userId, p.type, p.body, p.mediaId ?? null, quoted?.id ?? null, quoted?.preview ?? null, JSON.stringify(metadata)],
  )).rows[0];
  await db.query(
    `UPDATE conversations SET last_message_at = now(), last_message_preview = $2, last_message_direction = 'out', unread_count = 0,
            first_response_at = COALESCE(first_response_at, now()), transfer_pending = false, handler = 'human'
      WHERE id = $1`,
    [conv.id, previewOf(p.type, p.body, p.filename)],
  );
  const connectionId = conv.connection_id as string;
  after.unshift(() => enqueueSend(connectionId, auth.tenantId, m.id));
  await emitWebhook(db, auth.tenantId, 'message.sent', () => messagePayload(db, m.id));
  return m.id as string;
}

async function messageAndPublish(req: FastifyRequest, messageId: string, conversationId: string) {
  const auth = tenantAuth(req);
  const { msg, conv } = await tdb(req, async db => ({
    msg: (await db.query(`${MESSAGE_SELECT} WHERE m.id = $1`, [messageId])).rows[0],
    conv: (await db.query(`${CONVERSATION_SELECT} WHERE c.id = $1`, [conversationId])).rows[0],
  }));
  await publishTenant(auth.tenantId, 'message.created', messageDto(msg), 'conversations', convMeta(conv));
  await publishTenant(auth.tenantId, 'conversation.updated', conversationDto(conv), 'conversations', convMeta(conv));
  return messageDto(msg);
}

export async function conversationRoutes(app: FastifyInstance) {
  const view = { preHandler: requireTenant('conversations.view') };
  const reply = { preHandler: requireTenant('conversations.view', 'conversations.reply') };

  // ---------------------------------------------------------------- listagem
  app.get('/api/conversations', view, async req => {
    const q = parse(z.object({
      tab: z.enum(Object.keys(TABS) as [Tab, ...Tab[]]).default('all'),
      q: z.string().trim().max(100).optional(),
      connectionId: z.string().uuid().optional(),
      departmentId: z.union([z.string().uuid(), z.literal('none')]).optional(),
      assigneeId: z.string().uuid().optional(),
      contactId: z.string().uuid().optional(),
      before: z.string().datetime().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(40),
    }), req.query);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const params: unknown[] = [];
      const vis = visibilitySql(await viewerFor(db, auth), params);
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      // Só cria o parâmetro $ME quando a aba usa (parâmetro sem uso quebra a consulta no Postgres).
      const tabSql: string = TABS[q.tab];
      const where = [vis, tabSql.includes('$ME') ? tabSql.replace('$ME', p(auth.userId)) : tabSql];
      if (q.connectionId) where.push(`c.connection_id = ${p(q.connectionId)}`);
      if (q.departmentId === 'none') where.push('c.department_id IS NULL');
      else if (q.departmentId) where.push(`c.department_id = ${p(q.departmentId)}`);
      if (q.assigneeId) where.push(`c.assigned_user_id = ${p(q.assigneeId)}`);
      if (q.contactId) where.push(`c.contact_id = ${p(q.contactId)}`);
      if (q.before) where.push(`c.last_message_at < ${p(q.before)}`);
      if (q.q) {
        const t = p(q.q);
        const digits = q.q.replace(/\D/g, '');
        where.push(`(ct.name ILIKE '%' || ${t} || '%' OR ct.push_name ILIKE '%' || ${t} || '%'
          ${digits ? `OR ct.phone LIKE '%' || ${p(digits)} || '%'` : ''}
          OR EXISTS (SELECT 1 FROM messages mm WHERE mm.conversation_id = c.id AND to_tsvector('portuguese', coalesce(mm.body,'')) @@ plainto_tsquery('portuguese', ${t})))`);
      }
      // Prioritárias primeiro; depois a mais recente.
      const rows = (await db.query(
        `${CONVERSATION_SELECT} WHERE ${where.join(' AND ')}
          ORDER BY ${q.tab === 'closed' ? '' : 'c.priority DESC,'} c.last_message_at DESC NULLS LAST LIMIT ${p(q.limit)}`, params,
      )).rows;
      return { conversations: rows.map(conversationDto), nextBefore: rows.length === q.limit ? rows[rows.length - 1].last_message_at : null };
    });
  });

  app.get('/api/conversations/counts', view, async req => {
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const params: unknown[] = [];
      const vis = visibilitySql(await viewerFor(db, auth), params);
      params.push(auth.userId);
      const me = `$${params.length}`;
      const cols = (Object.keys(TABS) as Tab[]).filter(t => t !== 'closed')
        .map(t => `count(*) FILTER (WHERE ${TABS[t].replace('$ME', me)})::int AS "${t}"`).join(', ');
      const unread = `count(*) FILTER (WHERE c.status = 'open' AND c.unread_count > 0)::int AS "unread"`;
      return (await db.query(`SELECT ${cols}, ${unread} FROM conversations c WHERE c.status = 'open' AND ${vis}`, params)).rows[0];
    });
  });

  app.get('/api/conversations/:id', view, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async (db, auth) => conversationDto(await visibleConv(db, auth, id)));
  });

  app.get('/api/conversations/:id/messages', view, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ before: z.string().datetime().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
    return tdb(req, async (db, auth) => {
      await visibleConv(db, auth, id);
      const rows = (await db.query(
        `${MESSAGE_SELECT} WHERE m.conversation_id = $1 AND ($2::timestamptz IS NULL OR m.created_at < $2) ORDER BY m.created_at DESC LIMIT $3`,
        [id, q.before ?? null, q.limit],
      )).rows.reverse();
      return { messages: rows.map(messageDto), hasMore: rows.length === q.limit };
    });
  });

  // Linha do tempo (assumiu, transferiu, finalizou...) e notas internas.
  app.get('/api/conversations/:id/events', view, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async (db, auth) => {
      await visibleConv(db, auth, id);
      const rows = (await db.query(
        `SELECT e.id, e.type, e.data, e.created_at, u.name AS actor_name, tu.name AS target_name
           FROM conversation_events e LEFT JOIN users u ON u.id = e.actor_user_id
           LEFT JOIN users tu ON tu.id = NULLIF(COALESCE(e.data->>'userId', e.data->>'toUserId'), '')::uuid
          WHERE e.conversation_id = $1 ORDER BY e.id`, [id],
      )).rows;
      return { events: rows };
    });
  });

  app.post('/api/conversations/:id/read', view, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const conv = await visibleConv(db, auth, id);
      await db.query('UPDATE conversations SET unread_count = 0 WHERE id = $1', [id]);
      const { attendance } = await tenantAttendance(db, auth.tenantId);
      // Só quem atende manda o "lido" ao cliente (supervisor espiando não marca como lida).
      const mine = conv.assigned_user_id === auth.userId || !conv.assigned_user_id;
      const ids = attendance.sendReadReceipts && mine && conv.connection_id && conv.unread_count > 0
        ? (await db.query(
          `SELECT wa_message_id FROM messages WHERE conversation_id = $1 AND direction = 'in' AND wa_message_id IS NOT NULL
            ORDER BY wa_timestamp DESC NULLS LAST, created_at DESC LIMIT $2`, [id, Math.min(conv.unread_count, 50)],
        )).rows.map(r => r.wa_message_id).reverse()
        : [];
      return { conv, ids };
    });
    if (out.ids.length) await enqueueRead(out.conv.connection_id, auth.tenantId, id, out.ids).catch(() => {});
    await publishConversation(auth.tenantId, id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- envio
  // "digitando…": composing/paused vão para o cliente; subscribe pede ao WhatsApp para avisar quando ELE digitar.
  // Limitado no Redis para não encher a fila do número.
  app.post('/api/conversations/:id/typing', { preHandler: requireTenant('conversations.view') }, async req => {
    const { id } = parse(idParam, req.params);
    const { state } = parse(z.object({ state: z.enum(['composing', 'paused', 'subscribe']) }), req.body);
    const auth = tenantAuth(req);
    const conv = await tdb(req, db => visibleConv(db, auth, id));
    if (!conv.connection_id || conv.status !== 'open') return { ok: false };
    if (state !== 'subscribe' && !auth.permissions.has('conversations.reply')) return { ok: false };
    const ttl = state === 'subscribe' ? 600 : state === 'composing' ? 4 : 1;
    const fresh = await redis.set(`typing:${id}:${state}`, '1', 'EX', ttl, 'NX').catch(() => 'OK');
    if (fresh) await enqueuePresence(conv.connection_id, auth.tenantId, id, state);
    return { ok: true };
  });

  app.post('/api/conversations/:id/messages', reply, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ text: z.string().trim().min(1).max(4096), quotedMessageId: z.string().uuid().optional() }), req.body);
    const after: AfterCommit = [];
    const messageId = await tdb(req, async (db, auth) => {
      const conv = await visibleConv(db, auth, id, true);
      return queueOutgoing(db, auth, conv, { type: 'text', body: body.text, quotedId: body.quotedMessageId }, after);
    });
    await runAfterCommit(after);
    return res.code(201).send(await messageAndPublish(req, messageId, id));
  });

  app.post('/api/conversations/:id/media', { ...reply, bodyLimit: config.maxMediaBytes + 1024 * 1024 }, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const file = await req.file({ limits: { fileSize: config.maxMediaBytes, files: 1, fields: 4 } });
    if (!file) throw badRequest('Envie um arquivo.');
    const buffer = await file.toBuffer().catch(() => { throw new AppError(413, 'too_large', 'O arquivo pode ter no máximo 16 MB.'); });
    if (file.file.truncated) throw new AppError(413, 'too_large', 'O arquivo pode ter no máximo 16 MB.');
    const caption = typeof (file.fields.caption as any)?.value === 'string' ? String((file.fields.caption as any).value).slice(0, 1024) : '';
    const mime = (file.mimetype || 'application/octet-stream').split(';')[0].toLowerCase();
    const after: AfterCommit = [];
    const messageId = await tdb(req, async (db, auth) => {
      const conv = await visibleConv(db, auth, id, true);
      await assertLimit(db, auth.tenantId, 'storage_mb', Math.ceil(buffer.length / 1048576));
      const mediaId = await saveMedia(db, auth.tenantId, buffer, mime, safeFilename(file.filename));
      return queueOutgoing(db, auth, conv, { type: kindForMime(mime), body: caption || null, mediaId, filename: file.filename }, after);
    });
    await runAfterCommit(after);
    return res.code(201).send(await messageAndPublish(req, messageId, id));
  });

  // Resposta rápida: variáveis preenchidas no servidor; foto anexada vai junto.
  app.post('/api/conversations/:id/quick-reply/:qrId', reply, async (req, res) => {
    const { id, qrId } = parse(z.object({ id: z.string().uuid(), qrId: z.string().uuid() }), req.params);
    const { text } = parse(z.object({ text: z.string().trim().max(4096).optional() }), req.body ?? {});
    const after: AfterCommit = [];
    const messageId = await tdb(req, async (db, auth) => {
      const conv = await visibleConv(db, auth, id, true);
      const qr = (await db.query(
        `SELECT q.*, f.mime, f.filename FROM quick_replies q LEFT JOIN media_files f ON f.id = q.media_id
          WHERE q.id = $1 AND (q.scope = 'team' OR (q.scope = 'personal' AND q.owner_user_id = $2)
            OR (q.scope = 'department' AND q.department_id IN (SELECT department_id FROM department_members WHERE user_id = $2)))`,
        [qrId, auth.userId],
      )).rows[0];
      if (!qr) throw notFound('Resposta rápida não encontrada.');
      const { renderQuickReply } = await import('./quick-replies.js');
      const body = text ?? await renderQuickReply(db, auth, conv.id, qr.body);
      await db.query('UPDATE quick_replies SET use_count = use_count + 1 WHERE id = $1', [qrId]);
      return queueOutgoing(db, auth, conv, { type: qr.media_id ? kindForMime(qr.mime) : 'text', body: body || null, mediaId: qr.media_id, filename: qr.filename }, after);
    });
    await runAfterCommit(after);
    return res.code(201).send(await messageAndPublish(req, messageId, id));
  });

  // Mensagem para um número que ainda não conversou (ou abrir conversa nova).
  app.post('/api/conversations/start', reply, async (req, res) => {
    const body = parse(z.object({ connectionId: z.string().uuid(), phone: z.string().min(8).max(30), text: z.string().trim().min(1).max(4096), name: z.string().trim().max(120).optional() }), req.body);
    const phone = normalizePhone(body.phone);
    if (!phone) throw badRequest('Telefone inválido. Use DDD + número (ex.: 11 91234-5678) ou o número com código do país.');
    const after: AfterCommit = [];
    const out = await tdb(req, async (db, auth) => {
      const conn = (await db.query('SELECT id FROM wa_connections WHERE id = $1', [body.connectionId])).rows[0];
      if (!conn) throw badRequest('Número de WhatsApp inválido.');
      const contactId = await upsertContact(db, auth.tenantId, phone, null);
      if (body.name) await db.query('UPDATE contacts SET name = COALESCE(name, $2) WHERE id = $1', [contactId, body.name]);
      const { id } = await openConversation(db, auth.tenantId, body.connectionId, contactId);
      const conv = await visibleConv(db, auth, id, true);
      const messageId = await queueOutgoing(db, auth, conv, { type: 'text', body: body.text }, after);
      return { conversationId: id, messageId };
    });
    await runAfterCommit(after);
    const msg = await messageAndPublish(req, out.messageId, out.conversationId);
    return res.code(201).send({ conversationId: out.conversationId, message: msg });
  });

  app.post('/api/messages/:id/retry', reply, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const m = await tdb(req, async db => {
      const r = (await db.query(
        `SELECT id, conversation_id, connection_id FROM messages WHERE id = $1 AND status = 'failed' AND direction = 'out' AND sender_type IN ('agent','system')`, [id],
      )).rows[0];
      if (!r) throw badRequest('Só mensagens com falha podem ser reenviadas.');
      await visibleConv(db, auth, r.conversation_id);
      await db.query(`UPDATE messages SET status = 'queued', error = NULL WHERE id = $1`, [id]);
      return r;
    });
    await requeueSend(m.connection_id, auth.tenantId, m.id);
    await publishTenant(auth.tenantId, 'message.status', { id: m.id, conversationId: m.conversation_id, status: 'queued', error: null });
    return { ok: true };
  });

  // ---------------------------------------------------------------- ações de atendimento
  async function act(req: FastifyRequest, id: string, fn: (db: Db, conv: any, after: AfterCommit, auth: TenantAuth) => Promise<void>) {
    const auth = tenantAuth(req);
    const after: AfterCommit = [];
    await tdb(req, async db => fn(db, await visibleConv(db, auth, id, true), after, auth));
    await runAfterCommit(after);
    await publishConversation(auth.tenantId, id);
    const conv = await tdb(req, async db => (await db.query(`${CONVERSATION_SELECT} WHERE c.id = $1`, [id])).rows[0]);
    return conversationDto(conv);
  }
  const actor = (a: TenantAuth) => ({ tenantId: a.tenantId, userId: a.userId, permissions: a.permissions });

  app.post('/api/conversations/:id/assign', reply, async req => {
    const { id } = parse(idParam, req.params);
    const { userId } = parse(z.object({ userId: z.string().uuid().optional() }), req.body ?? {});
    return act(req, id, (db, conv, after, a) => assignConversation(db, actor(a), conv, userId ?? a.userId, after));
  });

  app.post('/api/conversations/:id/unassign', reply, async req => {
    const { id } = parse(idParam, req.params);
    return act(req, id, (db, conv, _after, a) => unassignConversation(db, actor(a), conv));
  });

  app.post('/api/conversations/:id/transfer', { preHandler: requireTenant('conversations.view', 'conversations.transfer') }, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ userId: z.string().uuid().optional(), departmentId: z.string().uuid().optional(), note: z.string().trim().max(1000).optional() }), req.body);
    return act(req, id, (db, conv, after, a) => transferConversation(db, actor(a), conv, body, after));
  });

  app.post('/api/conversations/:id/close', { preHandler: requireTenant('conversations.view', 'conversations.close') }, async req => {
    const { id } = parse(idParam, req.params);
    const { sendClosingMessage } = parse(z.object({ sendClosingMessage: z.boolean().default(true) }), req.body ?? {});
    return act(req, id, (db, conv, after, a) => closeConversation(db, actor(a), conv, after, sendClosingMessage));
  });

  app.post('/api/conversations/:id/reopen', reply, async req => {
    const { id } = parse(idParam, req.params);
    return act(req, id, (db, conv, _after, a) => reopenConversation(db, actor(a), conv));
  });

  app.patch('/api/conversations/:id', reply, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ priority: z.boolean().optional(), onHold: z.boolean().optional(), isPrivate: z.boolean().optional() }), req.body);
    return act(req, id, (db, conv, _after, a) => setFlags(db, actor(a), conv, body));
  });

  // ---------------------------------------------------------------- notas internas (só a equipe vê)
  app.get('/api/conversations/:id/notes', view, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async (db, auth) => {
      const conv = await visibleConv(db, auth, id);
      // Notas do contato inteiro (de conversas anteriores também).
      const rows = (await db.query(
        `SELECT n.id, n.body, n.created_at, n.conversation_id, n.author_user_id, u.name AS author_name
           FROM conversation_notes n LEFT JOIN users u ON u.id = n.author_user_id
          WHERE n.contact_id = $1 AND n.deleted_at IS NULL ORDER BY n.created_at DESC LIMIT 100`, [conv.contact_id],
      )).rows;
      return { notes: rows };
    });
  });

  app.post('/api/conversations/:id/notes', view, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const { body } = parse(z.object({ body: z.string().trim().min(1).max(4000) }), req.body);
    const auth = tenantAuth(req);
    const note = await tdb(req, async db => {
      const conv = await visibleConv(db, auth, id);
      const n = (await db.query(
        `INSERT INTO conversation_notes (tenant_id, conversation_id, contact_id, author_user_id, body) VALUES ($1,$2,$3,$4,$5) RETURNING id, body, created_at, conversation_id, author_user_id`,
        [auth.tenantId, id, conv.contact_id, auth.userId, body],
      )).rows[0];
      await addEvent(db, auth.tenantId, id, 'note_added', auth.userId, { noteId: n.id });
      return { ...n, author_name: (await db.query('SELECT name FROM users WHERE id = $1', [auth.userId])).rows[0]?.name };
    });
    return res.code(201).send(note);
  });

  app.delete('/api/notes/:id', view, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const n = (await db.query('SELECT author_user_id, conversation_id FROM conversation_notes WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
      if (!n) throw notFound('Nota não encontrada.');
      await visibleConv(db, auth, n.conversation_id);
      if (n.author_user_id !== auth.userId && !auth.permissions.has('team.manage')) throw new AppError(403, 'forbidden', 'Só quem escreveu pode apagar a nota.');
      await db.query('UPDATE conversation_notes SET deleted_at = now() WHERE id = $1', [id]);
      return { ok: true };
    });
  });

  // Arquivo de mídia por link assinado (temporário, preso à empresa e ao arquivo).
  app.get('/api/media/:id', async (req, res) => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ t: z.string().uuid(), e: z.coerce.number().int(), s: z.string().max(100), d: z.string().optional() }), req.query);
    if (!verifyMediaSignature(q.t, id, q.e, q.s)) throw new AppError(403, 'invalid_link', 'Link expirado ou inválido. Recarregue a conversa.');
    const f = (await withSystem(db => db.query('SELECT storage_key, mime, filename FROM media_files WHERE id = $1 AND tenant_id = $2', [id, q.t]))).rows[0];
    if (!f) throw notFound();
    const buf = await storage.get(q.t, f.storage_key);
    if (!buf) throw notFound();
    // Tipos que o navegador poderia executar viram download.
    const inline = !q.d && /^(image\/(jpeg|png|webp|gif)|video\/|audio\/|application\/pdf)/.test(f.mime);
    const name = encodeURIComponent(f.filename ?? `arquivo.${f.storage_key.split('.').pop()}`);
    return res
      .header('Content-Type', inline ? f.mime : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`)
      .header('Cache-Control', 'private, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(buf);
  });

  // ---------------------------------------------------------------- simulador (só desenvolvimento)
  if (config.waDriver === 'simulator' && !config.isProd) {
    app.post('/api/dev/wa/:id', { preHandler: requireTenant('whatsapp.manage') }, async req => {
      const { id } = parse(idParam, req.params);
      const cmd = req.body as SimCommand;
      await tdb(req, async db => {
        if (!(await db.query('SELECT 1 FROM wa_connections WHERE id = $1', [id])).rowCount) throw notFound();
      });
      await redis.publish(`wa:sim:${id}`, JSON.stringify(cmd));
      return { ok: true };
    });
  }
}
