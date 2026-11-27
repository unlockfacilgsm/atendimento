import { config } from '../config.js';
import { systemPool, withSystem, type Db } from '../db/pool.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { saveMedia } from '../services/media.js';
import type { InboundMessage, ReceiptStatus } from './driver.js';
import { CONVERSATION_SELECT, MESSAGE_SELECT, conversationDto, messageDto, previewOf } from './dto.js';
import { convMeta, routeToDepartment, runAfterCommit, tenantAttendance, type AfterCommit } from '../services/attendance.js';
import { botOnInbound, pauseBotForHuman } from '../services/bot/runtime.js';
import { handleOptOutKeyword } from '../services/campaigns.js';
import { contactPayload } from '../services/crm.js';
import { conversationPayload, emitWebhook, messagePayload } from '../services/webhooks.js';

// Gravação do que chega do WhatsApp. Roda no worker com o papel de sistema,
// então TODA consulta aqui filtra tenant_id explicitamente.

export interface ConnRef { connectionId: string; tenantId: string }

/** Acha ou cria o contato. Junta telefone e LID quando os dois aparecem. */
export async function upsertContact(db: Db, tenantId: string, phone: string | null, lid: string | null, pushName?: string): Promise<string> {
  const existing = (await db.query(
    `SELECT id, phone, lid, push_name FROM contacts
      WHERE tenant_id = $1 AND (($2::text IS NOT NULL AND phone = $2) OR ($3::text IS NOT NULL AND lid = $3))
      ORDER BY (phone = $2) DESC NULLS LAST LIMIT 1 FOR UPDATE`, [tenantId, phone, lid],
  )).rows[0];
  if (existing) {
    if ((phone && !existing.phone) || (lid && !existing.lid) || (pushName && pushName !== existing.push_name)) {
      await db.query(
        `UPDATE contacts SET phone = COALESCE(phone, $2), lid = COALESCE(lid, $3), push_name = COALESCE($4, push_name),
                wa_id = CASE WHEN phone IS NULL AND $2::text IS NOT NULL THEN $2 ELSE wa_id END
          WHERE id = $1`, [existing.id, phone, lid, pushName ?? null],
      );
    }
    return existing.id;
  }
  const waId = phone ?? `lid:${lid}`;
  const r = await db.query(
    `INSERT INTO contacts (tenant_id, wa_id, phone, lid, push_name) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tenant_id, wa_id) DO UPDATE SET push_name = COALESCE(EXCLUDED.push_name, contacts.push_name)
     RETURNING id`, [tenantId, waId, phone, lid, pushName ?? null],
  );
  return r.rows[0].id;
}

/** Conversa aberta do contato neste número (cria se não houver). */
export async function openConversation(db: Db, tenantId: string, connectionId: string, contactId: string): Promise<{ id: string; created: boolean }> {
  const found = (await db.query(
    `SELECT id FROM conversations WHERE tenant_id = $1 AND connection_id = $2 AND contact_id = $3 AND status = 'open'`,
    [tenantId, connectionId, contactId],
  )).rows[0];
  if (found) return { id: found.id, created: false };
  const ins = await db.query(
    `INSERT INTO conversations (tenant_id, connection_id, contact_id) VALUES ($1,$2,$3)
     ON CONFLICT (connection_id, contact_id) WHERE status = 'open' DO NOTHING RETURNING id`,
    [tenantId, connectionId, contactId],
  );
  if (ins.rowCount) return { id: ins.rows[0].id, created: true };
  const again = (await db.query(
    `SELECT id FROM conversations WHERE connection_id = $1 AND contact_id = $2 AND status = 'open'`, [connectionId, contactId],
  )).rows[0];
  return { id: again.id, created: false };
}

export async function publishMessage(tenantId: string, messageId: string, conversationId: string): Promise<void> {
  const msg = (await systemPool.query(`${MESSAGE_SELECT} WHERE m.id = $1 AND m.tenant_id = $2`, [messageId, tenantId])).rows[0];
  const conv = (await systemPool.query(`${CONVERSATION_SELECT} WHERE c.id = $1 AND c.tenant_id = $2`, [conversationId, tenantId])).rows[0];
  if (!conv) return;
  if (msg) await publishTenant(tenantId, 'message.created', messageDto(msg), 'conversations', convMeta(conv));
  await publishTenant(tenantId, 'conversation.updated', conversationDto(conv), 'conversations', convMeta(conv));
}

/** Mensagem recebida (ou digitada no celular). Idempotente pelo id do WhatsApp. */
export async function ingestInbound(ref: ConnRef, m: InboundMessage, log: (s: string) => void): Promise<{ messageId: string; conversationId: string; contactId: string; contactCreated: boolean } | null> {
  const { tenantId, connectionId } = ref;
  if (!m.phone && !m.lid) return null;
  const dup = await systemPool.query('SELECT 1 FROM messages WHERE connection_id = $1 AND wa_message_id = $2', [connectionId, m.waMessageId]);
  if (dup.rowCount) return null;

  // Baixa a mídia fora da transação (pode demorar).
  let mediaBuf: Buffer | null = null;
  if (m.media && (!m.media.size || m.media.size <= config.maxMediaBytes)) {
    try { mediaBuf = await m.media.download(); } catch (err) { log(`falha ao baixar mídia: ${(err as Error).message}`); }
    if (mediaBuf && mediaBuf.length > config.maxMediaBytes) mediaBuf = null;
  }

  const after: AfterCommit = [];
  const result = await withSystem(async db => {
    const contactBefore = await db.query('SELECT 1 FROM contacts WHERE tenant_id = $1 AND (phone = $2 OR lid = $3)', [tenantId, m.phone, m.lid]);
    const contactId = await upsertContact(db, tenantId, m.phone, m.lid, m.pushName);
    const conv = await openConversation(db, tenantId, connectionId, contactId);
    const mediaId = mediaBuf && m.media ? await saveMedia(db, tenantId, mediaBuf, m.media.mime, m.media.filename, 'inbound') : null;
    const quoted = m.quotedWaId ? (await db.query(
      'SELECT id FROM messages WHERE connection_id = $1 AND wa_message_id = $2', [connectionId, m.quotedWaId],
    )).rows[0]?.id ?? null : null;
    const body = m.text ?? (m.media && !mediaBuf ? `[${m.media.kind === 'image' ? 'Foto' : 'Arquivo'} não pôde ser baixado]` : null);
    const metadata = { ...(m.automated ? { automated: true } : {}), ...(m.late ? { late: true } : {}) };
    const ins = await db.query(
      `INSERT INTO messages (tenant_id, conversation_id, connection_id, direction, sender_type, type, body, media_id,
                             quoted_message_id, quoted_wa_id, quoted_preview, wa_message_id, status, wa_timestamp, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (connection_id, wa_message_id) WHERE wa_message_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tenantId, conv.id, connectionId, m.fromMe ? 'out' : 'in', m.fromMe ? 'phone' : 'contact', m.type, body, mediaId,
        quoted, m.quotedWaId ?? null, m.quotedPreview ?? null, m.waMessageId, m.fromMe ? 'sent' : 'received', m.timestamp, JSON.stringify(metadata)],
    );
    if (!ins.rowCount) return null;   // outra entrega da mesma mensagem ganhou a corrida
    await db.query(
      `UPDATE conversations SET last_message_at = $2, last_message_preview = $3, last_message_direction = $4,
              unread_count = CASE WHEN $4 = 'in' THEN unread_count + 1 ELSE unread_count END
        WHERE id = $1`, [conv.id, m.timestamp, previewOf(m.type, body, m.media?.filename), m.fromMe ? 'out' : 'in'],
    );
    await db.query('UPDATE contacts SET last_interaction_at = $2 WHERE id = $1', [contactId, m.timestamp]);
    if (!contactBefore.rowCount) await emitWebhook(db, tenantId, 'contact.created', () => contactPayload(db, contactId));
    if (conv.created) await emitWebhook(db, tenantId, 'conversation.created', () => conversationPayload(db, conv.id));
    if (!m.fromMe) await emitWebhook(db, tenantId, 'message.received', () => messagePayload(db, ins.rows[0].id));
    if (!m.fromMe) {
      await db.query(
        `UPDATE conversations SET last_inbound_at = $2,
                waiting_since = CASE WHEN handler = 'waiting' THEN COALESCE(waiting_since, $2) ELSE waiting_since END
          WHERE id = $1`, [conv.id, m.timestamp],
      );
      // "SAIR"/"PARAR" (mensagem exata): descadastro de campanhas, sem acionar robô nem fila.
      if (m.text && await handleOptOutKeyword(db, tenantId, { id: conv.id, connection_id: connectionId, contact_id: contactId }, m.text, after)) {
        if (conv.created) await db.query(`UPDATE conversations SET status = 'closed', closed_at = now() WHERE id = $1`, [conv.id]);
        return { messageId: ins.rows[0].id as string, conversationId: conv.id, contactId, contactCreated: !contactBefore.rowCount };
      }
      // Primeiro o robô (fluxo em andamento ou chatbot com gatilho). Isolado em SAVEPOINT:
      // se o robô falhar, a mensagem do cliente continua gravada e a conversa vai para as pessoas.
      let botHandled = false;
      const mark = after.length;
      await db.query('SAVEPOINT bot');
      try {
        botHandled = await botOnInbound(db, tenantId, conv.id, m.text ?? (m.media ? '[mídia]' : ''), conv.created, after);
        await db.query('RELEASE SAVEPOINT bot');
      } catch (err) {
        await db.query('ROLLBACK TO SAVEPOINT bot');
        after.length = mark;   // descarta envios/eventos do que foi desfeito
        log(`robô falhou: ${(err as Error).message}`);
      }
      // Conversa nova sem robô: vai para o departamento padrão (se configurado) e é distribuída.
      if (conv.created && !botHandled) {
        const { attendance } = await tenantAttendance(db, tenantId);
        const convRow = (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows[0];
        if (attendance.defaultDepartmentId) {
          await routeToDepartment(db, tenantId, convRow, attendance.defaultDepartmentId, null, after).catch(err => log(`departamento padrão inválido: ${(err as Error).message}`));
        }
      }
    }
    if (m.fromMe && !m.automated && !m.late) {
      // Alguém respondeu pelo celular: o robô para nesta conversa.
      await pauseBotForHuman(db, tenantId, conv.id);
    }
    return { messageId: ins.rows[0].id as string, conversationId: conv.id, contactId, contactCreated: !contactBefore.rowCount };
  });
  if (!result) return null;
  await publishMessage(tenantId, result.messageId, result.conversationId);
  await runAfterCommit(after);
  return result;
}

// Ordem dos status: nunca "volta" (ex.: "entregue" não vira "enviada" se chegar atrasado).
const RANK = `array_position(ARRAY['queued','sending','sent','delivered','read']::text[], status)`;

export async function applyReceipt(ref: ConnRef, waMessageId: string, status: ReceiptStatus): Promise<void> {
  const r = await systemPool.query(
    `UPDATE messages SET status = $3, error = CASE WHEN $3 = 'failed' THEN 'O WhatsApp recusou a mensagem' ELSE error END
      WHERE tenant_id = $4 AND connection_id = $1 AND wa_message_id = $2 AND direction = 'out'
        AND (($3 = 'failed' AND status IN ('queued','sending','sent'))
          OR ($3 <> 'failed' AND status <> 'failed' AND COALESCE(${RANK}, 0) < array_position(ARRAY['queued','sending','sent','delivered','read']::text[], $3)))
      RETURNING id, conversation_id, status, error`,
    [ref.connectionId, waMessageId, status, ref.tenantId],
  );
  for (const row of r.rows) {
    await publishTenant(ref.tenantId, 'message.status', { id: row.id, conversationId: row.conversation_id, status: row.status, error: row.error });
  }
}
