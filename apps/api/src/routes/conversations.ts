import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { withSystem, type Db } from '../db/pool.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { storage } from '../lib/storage.js';
import { verifyMediaSignature } from '../lib/signed-url.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { redis } from '../lib/redis.js';
import { assertLimit } from '../services/limits.js';
import { kindForMime, safeFilename, saveMedia } from '../services/media.js';
import { enqueueSend, requeueSend } from '../wa/queue.js';
import { openConversation, upsertContact } from '../wa/ingest.js';
import { CONVERSATION_SELECT, MESSAGE_SELECT, conversationDto, messageDto, previewOf } from '../wa/dto.js';
import { parse, requireTenant, tdb } from '../http/guards.js';
import type { SimCommand } from '../wa/sim-driver.js';

const idParam = z.object({ id: z.string().uuid() });

/** Telefone digitado → só dígitos com DDI. Números brasileiros sem 55 ganham o 55. */
export function normalizePhone(input: string): string | null {
  const d = input.replace(/\D/g, '');
  if (d.length === 10 || d.length === 11) return `55${d}`;
  if (d.length >= 12 && d.length <= 15) return d;
  return null;
}

async function loadConversation(db: Db, id: string) {
  const c = (await db.query(`${CONVERSATION_SELECT} WHERE c.id = $1`, [id])).rows[0];
  if (!c) throw notFound('Conversa não encontrada.');
  return c;
}

/** Grava a mensagem como "na fila" e entrega ao worker do número. */
async function queueOutgoing(db: Db, tenantId: string, userId: string, conv: any, p: { type: string; body: string | null; mediaId?: string | null; quotedId?: string | null; filename?: string | null }) {
  if (!conv.connection_id) throw badRequest('Esta conversa não tem mais um número de WhatsApp vinculado.');
  await assertLimit(db, tenantId, 'messages_month');
  let quoted: { id: string; preview: string } | null = null;
  if (p.quotedId) {
    const q = (await db.query('SELECT id, type, body FROM messages WHERE id = $1 AND conversation_id = $2', [p.quotedId, conv.id])).rows[0];
    if (!q) throw badRequest('Mensagem citada não encontrada nesta conversa.');
    quoted = { id: q.id, preview: previewOf(q.type, q.body) };
  }
  const m = (await db.query(
    `INSERT INTO messages (tenant_id, conversation_id, connection_id, direction, sender_type, sender_user_id, type, body, media_id, quoted_message_id, quoted_preview, status)
     VALUES ($1,$2,$3,'out','agent',$4,$5,$6,$7,$8,$9,'queued') RETURNING id`,
    [tenantId, conv.id, conv.connection_id, userId, p.type, p.body, p.mediaId ?? null, quoted?.id ?? null, quoted?.preview ?? null],
  )).rows[0];
  await db.query(
    `UPDATE conversations SET last_message_at = now(), last_message_preview = $2, last_message_direction = 'out', unread_count = 0 WHERE id = $1`,
    [conv.id, previewOf(p.type, p.body, p.filename)],
  );
  return m.id as string;
}

async function afterQueued(req: Parameters<typeof tdb>[0], messageId: string, conversationId: string, connectionId: string) {
  const auth = req.tenantAuth!;
  await enqueueSend(connectionId, auth.tenantId, messageId);
  const { msg, conv } = await tdb(req, async db => ({
    msg: messageDto((await db.query(`${MESSAGE_SELECT} WHERE m.id = $1`, [messageId])).rows[0]),
    conv: conversationDto(await loadConversation(db, conversationId)),
  }));
  await publishTenant(auth.tenantId, 'message.created', msg);
  await publishTenant(auth.tenantId, 'conversation.updated', conv);
  return msg;
}

export async function conversationRoutes(app: FastifyInstance) {
  const view = { preHandler: requireTenant('conversations.view') };
  const reply = { preHandler: requireTenant('conversations.view', 'conversations.reply') };

  // Fase 3: todos com "visualizar conversas" veem todas. Atribuição, departamentos
  // e "ver conversas de outros" entram na Fase 4.
  app.get('/api/conversations', view, async req => {
    const q = parse(z.object({
      q: z.string().trim().max(100).optional(),
      connectionId: z.string().uuid().optional(),
      status: z.enum(['open', 'closed', 'all']).default('open'),
      before: z.string().datetime().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(40),
    }), req.query);
    return tdb(req, async db => {
      const rows = (await db.query(
        `${CONVERSATION_SELECT}
          WHERE ($1::text = 'all' OR c.status = $1)
            AND ($2::uuid IS NULL OR c.connection_id = $2)
            AND ($3::timestamptz IS NULL OR c.last_message_at < $3)
            AND ($4::text IS NULL OR ct.name ILIKE '%' || $4 || '%' OR ct.push_name ILIKE '%' || $4 || '%' OR (regexp_replace($4, '\\D', '', 'g') <> '' AND ct.phone LIKE '%' || regexp_replace($4, '\\D', '', 'g') || '%')
                 OR EXISTS (SELECT 1 FROM messages mm WHERE mm.conversation_id = c.id AND to_tsvector('portuguese', coalesce(mm.body,'')) @@ plainto_tsquery('portuguese', $4)))
          ORDER BY c.last_message_at DESC NULLS LAST LIMIT $5`,
        [q.status, q.connectionId ?? null, q.before ?? null, q.q || null, q.limit],
      )).rows;
      return { conversations: rows.map(conversationDto), nextBefore: rows.length === q.limit ? rows[rows.length - 1].last_message_at : null };
    });
  });

  app.get('/api/conversations/:id', view, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => conversationDto(await loadConversation(db, id)));
  });

  app.get('/api/conversations/:id/messages', view, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ before: z.string().datetime().optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query);
    return tdb(req, async db => {
      await loadConversation(db, id);
      const rows = (await db.query(
        `${MESSAGE_SELECT} WHERE m.conversation_id = $1 AND ($2::timestamptz IS NULL OR m.created_at < $2) ORDER BY m.created_at DESC LIMIT $3`,
        [id, q.before ?? null, q.limit],
      )).rows.reverse();
      return { messages: rows.map(messageDto), hasMore: rows.length === q.limit };
    });
  });

  app.post('/api/conversations/:id/read', view, async req => {
    const { id } = parse(idParam, req.params);
    const conv = await tdb(req, async db => {
      await db.query('UPDATE conversations SET unread_count = 0 WHERE id = $1', [id]);
      return conversationDto(await loadConversation(db, id));
    });
    await publishTenant(req.tenantAuth!.tenantId, 'conversation.updated', conv);
    return { ok: true };
  });

  app.post('/api/conversations/:id/messages', reply, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ text: z.string().trim().min(1).max(4096), quotedMessageId: z.string().uuid().optional() }), req.body);
    const { messageId, connectionId } = await tdb(req, async (db, auth) => {
      const conv = await loadConversation(db, id);
      const messageId = await queueOutgoing(db, auth.tenantId, auth.userId, conv, { type: 'text', body: body.text, quotedId: body.quotedMessageId });
      return { messageId, connectionId: conv.connection_id as string };
    });
    return res.code(201).send(await afterQueued(req, messageId, id, connectionId));
  });

  app.post('/api/conversations/:id/media', { ...reply, bodyLimit: config.maxMediaBytes + 1024 * 1024 }, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const file = await req.file({ limits: { fileSize: config.maxMediaBytes, files: 1, fields: 4 } });
    if (!file) throw badRequest('Envie um arquivo.');
    const buffer = await file.toBuffer().catch(() => { throw new AppError(413, 'too_large', 'O arquivo pode ter no máximo 16 MB.'); });
    if (file.file.truncated) throw new AppError(413, 'too_large', 'O arquivo pode ter no máximo 16 MB.');
    const caption = typeof (file.fields.caption as any)?.value === 'string' ? String((file.fields.caption as any).value).slice(0, 1024) : '';
    const asVoice = (file.fields.voice as any)?.value === '1';
    const mime = (file.mimetype || 'application/octet-stream').split(';')[0].toLowerCase();
    const type = asVoice ? 'audio' : kindForMime(mime);
    const { messageId, connectionId } = await tdb(req, async (db, auth) => {
      const conv = await loadConversation(db, id);
      await assertLimit(db, auth.tenantId, 'storage_mb', Math.ceil(buffer.length / 1048576));
      const mediaId = await saveMedia(db, auth.tenantId, buffer, mime, safeFilename(file.filename));
      const messageId = await queueOutgoing(db, auth.tenantId, auth.userId, conv, { type, body: caption || null, mediaId, filename: file.filename });
      return { messageId, connectionId: conv.connection_id as string };
    });
    return res.code(201).send(await afterQueued(req, messageId, id, connectionId));
  });

  // Mensagem para um número que ainda não conversou (ou abrir conversa nova).
  app.post('/api/conversations/start', reply, async (req, res) => {
    const body = parse(z.object({ connectionId: z.string().uuid(), phone: z.string().min(8).max(30), text: z.string().trim().min(1).max(4096), name: z.string().trim().max(120).optional() }), req.body);
    const phone = normalizePhone(body.phone);
    if (!phone) throw badRequest('Telefone inválido. Use DDD + número (ex.: 11 91234-5678) ou o número com código do país.');
    const out = await tdb(req, async (db, auth) => {
      const conn = (await db.query('SELECT id FROM wa_connections WHERE id = $1', [body.connectionId])).rows[0];
      if (!conn) throw badRequest('Número de WhatsApp inválido.');
      const contactId = await upsertContact(db, auth.tenantId, phone, null);
      if (body.name) await db.query('UPDATE contacts SET name = COALESCE(name, $2) WHERE id = $1', [contactId, body.name]);
      const { id } = await openConversation(db, auth.tenantId, body.connectionId, contactId);
      const conv = await loadConversation(db, id);
      const messageId = await queueOutgoing(db, auth.tenantId, auth.userId, conv, { type: 'text', body: body.text });
      return { conversationId: id, messageId };
    });
    const msg = await afterQueued(req, out.messageId, out.conversationId, body.connectionId);
    return res.code(201).send({ conversationId: out.conversationId, message: msg });
  });

  app.post('/api/messages/:id/retry', reply, async req => {
    const { id } = parse(idParam, req.params);
    const m = await tdb(req, async db => {
      const r = (await db.query(
        `UPDATE messages SET status = 'queued', error = NULL WHERE id = $1 AND status = 'failed' AND direction = 'out' AND sender_type = 'agent'
          RETURNING id, conversation_id, connection_id`, [id],
      )).rows[0];
      if (!r) throw badRequest('Só mensagens com falha podem ser reenviadas.');
      return r;
    });
    await requeueSend(m.connection_id, req.tenantAuth!.tenantId, m.id);
    await publishTenant(req.tenantAuth!.tenantId, 'message.status', { id: m.id, conversationId: m.conversation_id, status: 'queued', error: null });
    return { ok: true };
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
