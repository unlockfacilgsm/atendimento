import { isOpenAt, renderTemplate } from '@plataforma/shared';
import { withSystem, type Db } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { addEvent, queueSystemMessage, runAfterCommit, templateValues, tenantAttendance, type AfterCommit } from './attendance.js';
import { assertLimit } from './limits.js';
import { contactPayload } from './crm.js';
import { emitWebhook } from './webhooks.js';

// Campanhas, mensagens agendadas e acompanhamentos automáticos.
// O envio real passa pela mesma fila por número do WhatsApp (uma mensagem por vez por número),
// então nada aqui fala com o WhatsApp diretamente.

export interface Audience {
  tagIds: string[]; tagMatch: 'any' | 'all'; excludeTagIds: string[];
  ownerUserId: string | null; stageId: string | null;
  createdFrom: string | null; createdTo: string | null;
  contactIds: string[];
}
export const EMPTY_AUDIENCE: Audience = { tagIds: [], tagMatch: 'any', excludeTagIds: [], ownerUserId: null, stageId: null, createdFrom: null, createdTo: null, contactIds: [] };

/**
 * Filtro do público. Sempre: contato com telefone e SEM descadastro (opt-out).
 * Devolve o WHERE e os parâmetros ($1 = empresa).
 */
export function audienceWhere(tenantId: string, a: Audience): { where: string; params: unknown[] } {
  const params: unknown[] = [tenantId];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const w = ['c.tenant_id = $1', 'c.phone IS NOT NULL', 'NOT c.opt_out'];
  if (a.contactIds.length) w.push(`c.id = ANY(${p(a.contactIds)}::uuid[])`);
  if (a.tagIds.length) {
    w.push(a.tagMatch === 'all'
      ? `(SELECT count(DISTINCT ct.tag_id) FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ANY(${p(a.tagIds)}::uuid[])) = ${a.tagIds.length}`
      : `EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ANY(${p(a.tagIds)}::uuid[]))`);
  }
  if (a.excludeTagIds.length) w.push(`NOT EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ANY(${p(a.excludeTagIds)}::uuid[]))`);
  if (a.ownerUserId) w.push(`c.owner_user_id = ${p(a.ownerUserId)}`);
  if (a.stageId) w.push(`EXISTS (SELECT 1 FROM deals d WHERE d.contact_id = c.id AND d.stage_id = ${p(a.stageId)})`);
  if (a.createdFrom) w.push(`c.created_at >= ${p(a.createdFrom)}::date`);
  if (a.createdTo) w.push(`c.created_at < (${p(a.createdTo)}::date + 1)`);
  return { where: w.join(' AND '), params };
}

export async function previewAudience(db: Db, tenantId: string, a: Audience) {
  const { where, params } = audienceWhere(tenantId, a);
  const total = (await db.query(`SELECT count(*)::int AS n FROM contacts c WHERE ${where}`, params)).rows[0].n;
  const optedOut = (await db.query(
    `SELECT count(*)::int AS n FROM contacts c WHERE ${where.replace('NOT c.opt_out', 'c.opt_out')}`, params,
  )).rows[0].n;
  const sample = (await db.query(
    `SELECT c.id, COALESCE(c.name, c.push_name) AS name, c.phone FROM contacts c WHERE ${where} ORDER BY c.created_at DESC LIMIT 8`, params,
  )).rows;
  return { total, optedOut, sample };
}

/** Conversa onde a mensagem fica registrada: a aberta do contato neste número ou uma nova já finalizada (não entra na fila). */
export async function conversationForSend(db: Db, tenantId: string, connectionId: string, contactId: string) {
  const open = (await db.query(
    `SELECT * FROM conversations WHERE tenant_id = $1 AND connection_id = $2 AND contact_id = $3 AND status = 'open'`, [tenantId, connectionId, contactId],
  )).rows[0];
  if (open) return open;
  return (await db.query(
    `INSERT INTO conversations (tenant_id, connection_id, contact_id, status, closed_at, handler) VALUES ($1,$2,$3,'closed', now(), 'waiting') RETURNING *`,
    [tenantId, connectionId, contactId],
  )).rows[0];
}

// ================================================================ campanhas
const hhmm = (timezone: string, now = new Date()) => new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
export const inWindow = (start: string, end: string, timezone: string, now = new Date()) => { const t = hhmm(timezone, now); return start <= end ? t >= start && t < end : t >= start || t < end; };
const rand = (a: number, b: number) => a + Math.floor(Math.random() * (Math.max(b, a) - a + 1));

/** Materializa o público (lista fixa no momento do disparo). */
export async function materializeRecipients(db: Db, tenantId: string, campaignId: string, a: Audience): Promise<number> {
  const { where, params } = audienceWhere(tenantId, a);
  params.push(campaignId);
  const r = await db.query(
    `INSERT INTO campaign_recipients (tenant_id, campaign_id, contact_id)
     SELECT $1, $${params.length}, c.id FROM contacts c WHERE ${where}
     ON CONFLICT (campaign_id, contact_id) DO NOTHING`, params,
  );
  return r.rowCount ?? 0;
}

async function pauseCampaign(db: Db, id: string, reason: string) {
  await db.query(`UPDATE campaigns SET status = 'paused', pause_reason = $2, next_send_at = NULL WHERE id = $1`, [id, reason]);
}

/** Envia (no máximo) uma mensagem da campanha. Roda com a campanha travada. */
async function stepCampaign(db: Db, c: any, after: AfterCommit): Promise<void> {
  const { timezone } = await tenantAttendance(db, c.tenant_id);
  const later = (sec: number, info: string | null = null) =>
    db.query(`UPDATE campaigns SET next_send_at = now() + make_interval(secs => $2), pause_reason = $3 WHERE id = $1`, [c.id, sec, info]);

  if (!c.connection_id) return pauseCampaign(db, c.id, 'O número de WhatsApp da campanha foi removido.');
  const conn = (await db.query('SELECT status FROM wa_connections WHERE id = $1', [c.connection_id])).rows[0];
  if (!conn) return pauseCampaign(db, c.id, 'O número de WhatsApp da campanha foi removido.');
  if (conn.status !== 'connected') { await later(60, 'Aguardando o número reconectar.'); return; }
  if (!inWindow(c.window_start, c.window_end, timezone)) { await later(300, `Fora da janela de envio (${c.window_start}–${c.window_end}).`); return; }
  const today = (await db.query(
    `SELECT count(*)::int AS n FROM messages WHERE connection_id = $1 AND sender_type = 'campaign'
        AND created_at >= (date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)`, [c.connection_id, timezone],
  )).rows[0].n;
  if (today >= c.daily_limit) { await later(900, `Limite diário do número atingido (${c.daily_limit}). Continua amanhã.`); return; }

  // Proteção: as últimas 8 mensagens falharam → pausa (número com problema ou bloqueio).
  const recent = (await db.query(
    `SELECT m.status FROM campaign_recipients r JOIN messages m ON m.id = r.message_id WHERE r.campaign_id = $1 AND r.status = 'sent' ORDER BY r.sent_at DESC LIMIT 8`, [c.id],
  )).rows;
  if (recent.length === 8 && recent.every(r => r.status === 'failed')) return pauseCampaign(db, c.id, 'Pausada por segurança: as últimas 8 mensagens falharam.');

  const rcp = (await db.query(
    `SELECT r.*, ct.phone, ct.opt_out FROM campaign_recipients r JOIN contacts ct ON ct.id = r.contact_id
      WHERE r.campaign_id = $1 AND r.status = 'pending' ORDER BY r.id LIMIT 1 FOR UPDATE OF r SKIP LOCKED`, [c.id],
  )).rows[0];
  if (!rcp) {
    await db.query(`UPDATE campaigns SET status = 'completed', finished_at = now(), next_send_at = NULL, pause_reason = NULL WHERE id = $1`, [c.id]);
    await emitWebhook(db, c.tenant_id, 'campaign.completed', async () => ({ campaign: { id: c.id, name: c.name }, stats: await campaignStats(db, c.id) }));
    return;
  }
  if (rcp.opt_out || !rcp.phone) {
    await db.query(`UPDATE campaign_recipients SET status = 'skipped', error = $2 WHERE id = $1`, [rcp.id, rcp.opt_out ? 'descadastrado' : 'sem telefone']);
    await later(0);
    return;
  }
  try {
    await assertLimit(db, c.tenant_id, 'messages_month');
  } catch (err) {
    if (err instanceof AppError) return pauseCampaign(db, c.id, err.message);
    throw err;
  }
  const conv = await conversationForSend(db, c.tenant_id, c.connection_id, rcp.contact_id);
  const text = renderTemplate(c.body, await templateValues(db, c.tenant_id, conv.id, null));
  const messageId = await queueSystemMessage(db, c.tenant_id, conv, text, after, { senderType: 'campaign', mediaId: c.media_id, metadata: { campaignId: c.id, campaignName: c.name } });
  await db.query(`UPDATE campaign_recipients SET status = 'sent', message_id = $2, sent_at = now() WHERE id = $1`, [rcp.id, messageId]);
  await later(rand(c.min_delay_sec, c.max_delay_sec));
}

export async function tickCampaigns(): Promise<number> {
  // Agendadas que chegaram na hora passam a enviar.
  await withSystem(db => db.query(`UPDATE campaigns SET status = 'running', started_at = COALESCE(started_at, now()), next_send_at = now() WHERE status = 'scheduled' AND scheduled_at <= now()`));
  let n = 0;
  for (let i = 0; i < 20; i++) {
    const after: AfterCommit = [];
    const did = await withSystem(async db => {
      const c = (await db.query(
        `SELECT * FROM campaigns WHERE status = 'running' AND next_send_at <= now() ORDER BY next_send_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
      )).rows[0];
      if (!c) return false;
      await stepCampaign(db, c, after);
      return true;
    });
    await runAfterCommit(after);
    if (!did) break;
    n++;
  }
  return n;
}

export async function campaignStats(db: Db, campaignId: string) {
  return (await db.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE r.status = 'pending')::int AS pending,
            count(*) FILTER (WHERE r.status = 'sent')::int AS sent,
            count(*) FILTER (WHERE r.status = 'skipped')::int AS skipped,
            count(*) FILTER (WHERE r.status = 'failed' OR m.status = 'failed')::int AS failed,
            count(*) FILTER (WHERE m.status IN ('delivered','read'))::int AS delivered,
            count(*) FILTER (WHERE m.status = 'read')::int AS read,
            count(*) FILTER (WHERE r.status = 'sent' AND EXISTS (
               SELECT 1 FROM messages i JOIN conversations cv ON cv.id = i.conversation_id
                WHERE cv.contact_id = r.contact_id AND i.direction = 'in' AND i.created_at > r.sent_at AND i.created_at < r.sent_at + interval '7 days'))::int AS replied,
            count(*) FILTER (WHERE ct.opt_out AND ct.opt_out_at > r.sent_at)::int AS opted_out
       FROM campaign_recipients r
       JOIN contacts ct ON ct.id = r.contact_id
       LEFT JOIN messages m ON m.id = r.message_id
      WHERE r.campaign_id = $1`, [campaignId],
  )).rows[0];
}

// ================================================================ descadastro pelo próprio cliente
const OPT_OUT = new Set(['sair', 'parar', 'pare', 'descadastrar', 'cancelar inscricao', 'nao quero receber', 'stop']);
const OPT_IN = new Set(['voltar', 'quero receber']);
const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Mensagem exata "SAIR"/"PARAR" descadastra; "VOLTAR" recadastra. Responde só se o contato já recebeu campanha. */
export async function handleOptOutKeyword(db: Db, tenantId: string, conv: { id: string; connection_id: string | null; contact_id: string }, text: string, after: AfterCommit): Promise<boolean> {
  const t = fold(text);
  const out = OPT_OUT.has(t);
  const back = OPT_IN.has(t);
  if (!out && !back) return false;
  const c = (await db.query('SELECT opt_out FROM contacts WHERE id = $1 AND tenant_id = $2', [conv.contact_id, tenantId])).rows[0];
  if (!c || (out && c.opt_out) || (back && !c.opt_out)) return false;
  const gotCampaign = (await db.query(
    `SELECT 1 FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE cv.contact_id = $1 AND m.sender_type = 'campaign' LIMIT 1`, [conv.contact_id],
  )).rowCount;
  if (back && !gotCampaign) return false;
  await db.query('UPDATE contacts SET opt_out = $2, opt_out_at = CASE WHEN $2 THEN now() ELSE NULL END WHERE id = $1', [conv.contact_id, out]);
  await db.query('INSERT INTO contact_events (tenant_id, contact_id, type, data) VALUES ($1,$2,$3,$4)', [tenantId, conv.contact_id, out ? 'opt_out' : 'opt_in', JSON.stringify({ via: 'whatsapp', text })]);
  if (out) await emitWebhook(db, tenantId, 'contact.opted_out', async () => ({ ...(await contactPayload(db, conv.contact_id)), via: 'whatsapp' }));
  await addEvent(db, tenantId, conv.id, out ? 'opt_out' : 'opt_in', null, {});
  if (gotCampaign) {
    await queueSystemMessage(db, tenantId, conv, out
      ? 'Pronto! Você não vai mais receber nossas mensagens promocionais. Se mudar de ideia, responda VOLTAR.'
      : 'Combinado! Você voltou a receber nossas novidades.', after);
  }
  return out;
}

// ================================================================ mensagens agendadas
function nextOccurrence(from: Date, rec: string): Date | null {
  const d = new Date(from);
  if (rec === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  else if (rec === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  else if (rec === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  else return null;
  return d;
}

export async function tickScheduled(): Promise<number> {
  const after: AfterCommit = [];
  const n = await withSystem(async db => {
    const due = (await db.query(
      `SELECT * FROM scheduled_messages WHERE status = 'pending' AND send_at <= now() ORDER BY send_at LIMIT 50 FOR UPDATE SKIP LOCKED`,
    )).rows;
    for (const s of due) {
      const fail = (error: string) => db.query(`UPDATE scheduled_messages SET status = 'failed', error = $2 WHERE id = $1`, [s.id, error]);
      const connId = s.connection_id ?? (await db.query(
        `SELECT id FROM wa_connections WHERE tenant_id = $1 ORDER BY (status = 'connected') DESC, created_at LIMIT 1`, [s.tenant_id],
      )).rows[0]?.id;
      if (!connId) { await fail('Nenhum número de WhatsApp na empresa.'); continue; }
      try { await assertLimit(db, s.tenant_id, 'messages_month'); } catch (err) { await fail((err as Error).message); continue; }
      const author = s.created_by && (await db.query(`SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'`, [s.tenant_id, s.created_by])).rowCount ? s.created_by : null;
      const conv = await conversationForSend(db, s.tenant_id, connId, s.contact_id);
      const text = renderTemplate(s.body, await templateValues(db, s.tenant_id, conv.id, author));
      const msgId = await queueSystemMessage(db, s.tenant_id, conv, text, after, {
        senderType: author ? 'agent' : 'system', senderUserId: author, mediaId: s.media_id, metadata: { scheduledId: s.id },
      });
      const next = nextOccurrence(s.send_at, s.recurrence);
      await db.query(
        `UPDATE scheduled_messages SET last_message_id = $2, sent_count = sent_count + 1, error = NULL,
                status = CASE WHEN $3::timestamptz IS NULL THEN 'sent' ELSE 'pending' END, send_at = COALESCE($3, send_at) WHERE id = $1`,
        [s.id, msgId, next],
      );
    }
    return due.length;
  });
  await runAfterCommit(after);
  return n;
}

// ================================================================ acompanhamento automático
export async function tickFollowups(): Promise<number> {
  const after: AfterCommit = [];
  const sent = await withSystem(async db => {
    if (!(await db.query('SELECT pg_try_advisory_xact_lock(727105) AS ok')).rows[0].ok) return 0;
    const rules = (await db.query('SELECT * FROM followup_rules WHERE active')).rows;
    let total = 0;
    for (const r of rules) {
      const filters = `
        AND (cardinality($3::uuid[]) = 0 OR c.connection_id = ANY($3::uuid[]))
        AND (cardinality($4::uuid[]) = 0 OR c.department_id = ANY($4::uuid[]))
        AND (NOT $5 OR NOT ct.opt_out)`;
      const sql = r.trigger === 'no_reply'
        ? `SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
            WHERE c.tenant_id = $1 AND c.status = 'open' AND c.handler <> 'bot' AND c.last_message_direction = 'out'
              AND c.last_message_at <= now() - make_interval(mins => $2)
              AND c.last_message_at >= now() - make_interval(mins => $2) - interval '1 day' ${filters}
              AND NOT EXISTS (SELECT 1 FROM followup_log l WHERE l.rule_id = $6 AND l.conversation_id = c.id
                               AND l.created_at >= COALESCE(c.last_inbound_at, c.created_at))
            LIMIT 100 FOR UPDATE OF c SKIP LOCKED`
        : `SELECT c.* FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
            WHERE c.tenant_id = $1 AND c.status = 'closed' AND c.closed_at IS NOT NULL
              AND c.closed_at <= now() - make_interval(mins => $2)
              AND c.closed_at >= now() - make_interval(mins => $2) - interval '1 day' ${filters}
              AND NOT EXISTS (SELECT 1 FROM conversations o WHERE o.contact_id = c.contact_id AND o.status = 'open')
              AND NOT EXISTS (SELECT 1 FROM followup_log l WHERE l.rule_id = $6 AND l.conversation_id = c.id AND l.created_at >= c.closed_at)
            LIMIT 100 FOR UPDATE OF c SKIP LOCKED`;
      const convs = (await db.query(sql, [r.tenant_id, r.delay_minutes, r.connection_ids, r.department_ids, r.respect_opt_out, r.id])).rows;
      if (!convs.length) continue;
      const { timezone, attendance } = await tenantAttendance(db, r.tenant_id);
      for (const c of convs) {
        if (r.only_in_hours && c.department_id) {
          const hours = (await db.query('SELECT business_hours FROM departments WHERE id = $1', [c.department_id])).rows[0]?.business_hours;
          if (!isOpenAt(hours, timezone, new Date(), attendance.holidays.map(h => h.date))) continue;
        }
        const text = renderTemplate(r.body, await templateValues(db, r.tenant_id, c.id, c.assigned_user_id));
        const msgId = await queueSystemMessage(db, r.tenant_id, c, text, after, { metadata: { followupRuleId: r.id, followupName: r.name } });
        await db.query('INSERT INTO followup_log (tenant_id, rule_id, conversation_id, message_id) VALUES ($1,$2,$3,$4)', [r.tenant_id, r.id, c.id, msgId]);
        await addEvent(db, r.tenant_id, c.id, 'followup_sent', null, { rule: r.name });
        total++;
      }
    }
    return total;
  });
  await runAfterCommit(after);
  return sent;
}

