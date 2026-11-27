import { emitConversationEvent, emitWebhook, messagePayload } from './webhooks.js';
import {
  DEFAULT_ATTENDANCE, DEFAULT_TENANT_SETTINGS, firstName, isOpenAt, renderTemplate, timeValues,
  type AttendanceSettings, type BusinessHours, type Permission,
} from '@plataforma/shared';
import { systemPool, type Db } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { enqueueSend } from '../wa/queue.js';
import { CONVERSATION_SELECT, MESSAGE_SELECT, contactDisplayName, conversationDto, messageDto, previewOf } from '../wa/dto.js';
import { onlineUsers } from './presence.js';

// ============================================================ visibilidade
// Quem vê o quê (aplicado em TODA consulta de conversa e no tempo real):
//  - a conversa atribuída a mim, sempre;
//  - conversa privada: só o responsável e quem gerencia a equipe;
//  - departamento: só os meus (e as sem departamento), salvo "ver outros departamentos";
//  - atribuída a outra pessoa: só com "ver conversas de outros".

export interface Viewer { userId: string; permissions: Set<Permission>; departmentIds: string[] }

export async function myDepartments(db: Db, tenantId: string, userId: string): Promise<string[]> {
  return (await db.query('SELECT department_id FROM department_members WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId])).rows.map(r => r.department_id);
}

/** Cláusula SQL de visibilidade para o alias "c". Acrescenta os parâmetros em `params`. */
export function visibilitySql(v: Viewer, params: unknown[]): string {
  const p = (val: unknown) => { params.push(val); return `$${params.length}`; };
  const me = p(v.userId);
  const manager = v.permissions.has('team.manage');
  const allDepts = v.permissions.has('departments.view_all');
  const viewAll = v.permissions.has('conversations.view_all');
  const depts = p(v.departmentIds);
  return `(c.assigned_user_id = ${me} OR (
      (NOT c.is_private OR ${manager ? 'TRUE' : 'FALSE'})
      AND (${allDepts ? 'TRUE' : 'FALSE'} OR c.department_id IS NULL OR c.department_id = ANY(${depts}::uuid[]))
      AND (c.assigned_user_id IS NULL OR ${viewAll ? 'TRUE' : 'FALSE'})))`;
}

export interface ConvMeta { conversationId: string; departmentId: string | null; assignedUserId: string | null; isPrivate: boolean }

export function canSee(v: Viewer, m: ConvMeta): boolean {
  if (m.assignedUserId === v.userId) return true;
  if (m.isPrivate && !v.permissions.has('team.manage')) return false;
  if (!v.permissions.has('departments.view_all') && m.departmentId && !v.departmentIds.includes(m.departmentId)) return false;
  if (m.assignedUserId && !v.permissions.has('conversations.view_all')) return false;
  return true;
}

export const convMeta = (r: any): ConvMeta => ({
  conversationId: r.id, departmentId: r.department_id ?? null, assignedUserId: r.assigned_user_id ?? null, isPrivate: !!r.is_private,
});

export async function loadVisibleConversation(db: Db, v: Viewer, id: string, forUpdate = false) {
  const params: unknown[] = [id];
  const row = (await db.query(`${CONVERSATION_SELECT} WHERE c.id = $1 AND ${visibilitySql(v, params)} ${forUpdate ? 'FOR UPDATE OF c' : ''}`, params)).rows[0];
  if (!row) throw notFound('Conversa não encontrada.');
  return row;
}

// ============================================================ configurações e mensagens automáticas

export async function tenantAttendance(db: Db, tenantId: string): Promise<{ attendance: AttendanceSettings; timezone: string; company: string }> {
  const t = (await db.query('SELECT name, settings FROM tenants WHERE id = $1', [tenantId])).rows[0];
  return {
    attendance: { ...DEFAULT_ATTENDANCE, ...(t?.settings?.attendance ?? {}) },
    timezone: t?.settings?.timezone ?? DEFAULT_TENANT_SETTINGS.timezone,
    company: t?.settings?.platformName || t?.name || '',
  };
}

/** Pendências para depois do COMMIT (enfileirar envio, publicar eventos). */
export type AfterCommit = (() => Promise<void>)[];
export async function runAfterCommit(list: AfterCommit): Promise<void> {
  for (const fn of list) await fn().catch(err => console.error('[atendimento] pós-commit:', (err as Error).message));
}

export async function templateValues(db: Db, tenantId: string, convId: string, agentUserId: string | null, deptName?: string | null) {
  const row = (await db.query(
    `SELECT ct.name AS contact_name, ct.push_name, ct.phone, ct.lid, d.name AS dept_name, u.name AS agent_name
       FROM conversations c JOIN contacts ct ON ct.id = c.contact_id
       LEFT JOIN departments d ON d.id = c.department_id
       LEFT JOIN users u ON u.id = COALESCE($3::uuid, c.assigned_user_id)
      WHERE c.id = $1 AND c.tenant_id = $2`, [convId, tenantId, agentUserId],
  )).rows[0];
  const { timezone, company } = await tenantAttendance(db, tenantId);
  const name = row ? (row.contact_name || row.push_name || '') : '';
  return {
    nome: name, primeiro_nome: firstName(name), telefone: row?.phone ? `+${row.phone}` : '',
    atendente: row?.agent_name ?? '', departamento: deptName ?? row?.dept_name ?? '', empresa: company,
    ...timeValues(timezone),
  };
}

/**
 * Mensagem automática ao cliente (transferência, fila, encerramento). Gravada como
 * "sistema" e enfileirada só depois do COMMIT (o worker precisa enxergar a linha).
 */
export async function queueSystemMessage(
  db: Db, tenantId: string, conv: { id: string; connection_id: string | null }, text: string, after: AfterCommit,
  opts: { senderType?: 'system' | 'bot' | 'campaign' | 'agent'; senderUserId?: string | null; mediaId?: string | null; metadata?: Record<string, unknown> } = {},
): Promise<string | null> {
  if ((!text.trim() && !opts.mediaId) || !conv.connection_id) return null;
  let type = 'text';
  let filename: string | null = null;
  if (opts.mediaId) {
    const f = (await db.query('SELECT mime, filename FROM media_files WHERE id = $1 AND tenant_id = $2', [opts.mediaId, tenantId])).rows[0];
    if (!f) throw new Error('Arquivo do bloco não encontrado.');
    type = f.mime.startsWith('image/') ? 'image' : f.mime.startsWith('video/') ? 'video' : f.mime.startsWith('audio/') ? 'audio' : 'document';
    filename = f.filename;
  }
  const m = (await db.query(
    `INSERT INTO messages (tenant_id, conversation_id, connection_id, direction, sender_type, sender_user_id, type, body, media_id, status, metadata)
     VALUES ($1,$2,$3,'out',$4,$9,$5,$6,$7,'queued',$8) RETURNING id`,
    [tenantId, conv.id, conv.connection_id, opts.senderType ?? 'system', type, text.trim() || null, opts.mediaId ?? null, JSON.stringify(opts.metadata ?? {}), opts.senderUserId ?? null],
  )).rows[0];
  await db.query(`UPDATE conversations SET last_message_at = now(), last_message_preview = $2, last_message_direction = 'out' WHERE id = $1`, [conv.id, previewOf(type, text, filename)]);
  const connectionId = conv.connection_id;
  after.push(async () => {
    await enqueueSend(connectionId, tenantId, m.id);
  });
  after.push(() => publishMessageById(db, tenantId, m.id, conv.id));
  await emitWebhook(db, tenantId, 'message.sent', () => messagePayload(db, m.id));
  return m.id as string;
}

/** Para o robô da conversa (um humano assumiu, transferiu ou finalizou). */
export async function cancelBotSession(db: Db, conversationId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = $2 WHERE conversation_id = $1 AND status IN ('running','waiting_input','waiting_timer')`,
    [conversationId, reason],
  );
}

// Publica usando uma consulta nova (depois do commit a transação já acabou: usa o pool do sistema).
export async function publishMessageById(_db: Db, tenantId: string, messageId: string, conversationId: string): Promise<void> {
  const msg = (await systemPool.query(`${MESSAGE_SELECT} WHERE m.id = $1 AND m.tenant_id = $2`, [messageId, tenantId])).rows[0];
  const conv = (await systemPool.query(`${CONVERSATION_SELECT} WHERE c.id = $1 AND c.tenant_id = $2`, [conversationId, tenantId])).rows[0];
  if (!conv) return;
  if (msg) await publishTenant(tenantId, 'message.created', messageDto(msg), 'conversations', convMeta(conv));
  await publishTenant(tenantId, 'conversation.updated', conversationDto(conv), 'conversations', convMeta(conv));
}

export async function publishConversation(tenantId: string, conversationId: string): Promise<void> {
  const conv = (await systemPool.query(`${CONVERSATION_SELECT} WHERE c.id = $1 AND c.tenant_id = $2`, [conversationId, tenantId])).rows[0];
  if (conv) await publishTenant(tenantId, 'conversation.updated', conversationDto(conv), 'conversations', convMeta(conv));
}

export async function addEvent(db: Db, tenantId: string, conversationId: string, type: string, actorUserId: string | null, data: object = {}): Promise<void> {
  await db.query(
    'INSERT INTO conversation_events (tenant_id, conversation_id, type, actor_user_id, data) VALUES ($1,$2,$3,$4,$5)',
    [tenantId, conversationId, type, actorUserId, JSON.stringify(data)],
  );
  await emitConversationEvent(db, tenantId, conversationId, type, data);
}

// ============================================================ distribuição

interface Dept { id: string; name: string; distribution: string; max_per_agent: number | null; business_hours: BusinessHours | null; waiting_message: string | null; away_message: string | null; active: boolean }

/** Escolhe o atendente do departamento: online, disponível, com permissão de responder e abaixo do limite. */
export async function pickAgent(db: Db, tenantId: string, dept: Dept, exclude: string[] = []): Promise<string | null> {
  if (dept.distribution === 'manual') return null;
  const online = await onlineUsers(tenantId);
  if (!online.size) return null;
  const rows = (await db.query(
    `SELECT dm.user_id, dm.last_assigned_at,
            (SELECT count(*)::int FROM conversations c WHERE c.tenant_id = $1 AND c.assigned_user_id = dm.user_id AND c.status = 'open') AS load
       FROM department_members dm
       JOIN memberships m ON m.user_id = dm.user_id AND m.tenant_id = dm.tenant_id AND m.status = 'active'
       JOIN roles r ON r.id = m.role_id
       LEFT JOIN agent_status s ON s.tenant_id = dm.tenant_id AND s.user_id = dm.user_id
      WHERE dm.tenant_id = $1 AND dm.department_id = $2
        AND COALESCE(s.availability, 'available') = 'available'
        AND (r.key = 'admin' OR (('conversations.reply' = ANY(r.permissions) OR 'conversations.reply' = ANY(m.extra_permissions))
                                 AND NOT 'conversations.reply' = ANY(m.revoked_permissions)))
        AND NOT dm.user_id = ANY($3::uuid[])`, [tenantId, dept.id, exclude],
  )).rows.filter(r => online.has(r.user_id) && (!dept.max_per_agent || r.load < dept.max_per_agent));
  if (!rows.length) return null;
  const ts = (d: Date | null) => (d ? new Date(d).getTime() : 0);
  rows.sort(dept.distribution === 'round_robin'
    ? (a, b) => ts(a.last_assigned_at) - ts(b.last_assigned_at)
    : (a, b) => a.load - b.load || ts(a.last_assigned_at) - ts(b.last_assigned_at));
  return rows[0].user_id;
}

export async function assignTo(db: Db, tenantId: string, conv: any, userId: string, actorUserId: string | null, after: AfterCommit, reason: string): Promise<void> {
  await cancelBotSession(db, conv.id, reason === 'auto' || reason === 'transfer' ? 'transferido' : 'atendente assumiu');
  await db.query(
    `UPDATE conversations SET assigned_user_id = $2, assigned_at = now(), handler = 'human', waiting_since = NULL, ai_agent_id = NULL,
            transfer_pending = CASE WHEN $3 THEN true ELSE transfer_pending END
      WHERE id = $1`, [conv.id, userId, reason === 'transfer'],
  );
  if (conv.department_id) await db.query('UPDATE department_members SET last_assigned_at = now() WHERE department_id = $1 AND user_id = $2', [conv.department_id, userId]);
  await addEvent(db, tenantId, conv.id, 'assigned', actorUserId, { userId, reason });
  const { attendance } = await tenantAttendance(db, tenantId);
  if (attendance.assignMessage && reason !== 'self') {
    await queueSystemMessage(db, tenantId, conv, renderTemplate(attendance.assignMessage, await templateValues(db, tenantId, conv.id, userId)), after);
  }
}

/**
 * Coloca a conversa na fila do departamento e tenta distribuir.
 * Sem ninguém disponível: avisa o cliente (fora do horário ou fila), uma vez por espera.
 */
export async function routeToDepartment(db: Db, tenantId: string, conv: any, deptId: string, actorUserId: string | null, after: AfterCommit, opts: { transfer?: boolean } = {}): Promise<void> {
  const dept = (await db.query('SELECT * FROM departments WHERE id = $1 AND tenant_id = $2', [deptId, tenantId])).rows[0] as Dept | undefined;
  if (!dept || !dept.active) throw badRequest('Departamento inválido ou inativo.');
  await cancelBotSession(db, conv.id, 'transferido para departamento');
  await db.query(
    `UPDATE conversations SET department_id = $2, assigned_user_id = NULL, assigned_at = NULL, handler = 'waiting',
            waiting_since = now(), waiting_notified_at = NULL, transfer_pending = $3, transferred_at = CASE WHEN $3 THEN now() ELSE transferred_at END
      WHERE id = $1`, [conv.id, deptId, !!opts.transfer],
  );
  conv = { ...conv, department_id: deptId };
  await addEvent(db, tenantId, conv.id, opts.transfer ? 'transferred' : 'department_set', actorUserId, { departmentId: deptId, departmentName: dept.name });
  if (opts.transfer) {
    const { attendance } = await tenantAttendance(db, tenantId);
    if (attendance.transferMessage) {
      await queueSystemMessage(db, tenantId, conv, renderTemplate(attendance.transferMessage, await templateValues(db, tenantId, conv.id, null, dept.name)), after);
    }
  }
  await tryDistribute(db, tenantId, conv, dept, after, opts.transfer ? 'transfer' : 'auto');
}

/** Tenta entregar uma conversa em espera a um atendente; senão, avisa o cliente (uma vez). */
export async function tryDistribute(db: Db, tenantId: string, conv: any, dept: Dept, after: AfterCommit, reason = 'auto'): Promise<boolean> {
  const agent = await pickAgent(db, tenantId, dept);
  if (agent) {
    await assignTo(db, tenantId, conv, agent, null, after, reason);
    return true;
  }
  const fresh = (await db.query('SELECT waiting_notified_at FROM conversations WHERE id = $1', [conv.id])).rows[0];
  if (!fresh?.waiting_notified_at) {
    const { timezone, attendance } = await tenantAttendance(db, tenantId);
    const open = isOpenAt(dept.business_hours, timezone, new Date(), attendance.holidays.map(h => h.date));
    const text = open ? dept.waiting_message : (dept.away_message || dept.waiting_message);
    if (text) {
      await queueSystemMessage(db, tenantId, conv, renderTemplate(text, await templateValues(db, tenantId, conv.id, null, dept.name)), after);
      await db.query('UPDATE conversations SET waiting_notified_at = now() WHERE id = $1', [conv.id]);
    }
  }
  return false;
}

/** Varredura periódica: conversas na fila de departamentos automáticos ganham atendente quando alguém fica disponível. */
export async function distributeWaiting(db: Db, after: AfterCommit): Promise<number> {
  const rows = (await db.query(
    `SELECT c.*, d.id AS d_id FROM conversations c JOIN departments d ON d.id = c.department_id
      WHERE c.status = 'open' AND c.handler = 'waiting' AND c.assigned_user_id IS NULL AND d.active AND d.distribution <> 'manual'
      ORDER BY c.priority DESC, c.waiting_since NULLS LAST LIMIT 200 FOR UPDATE OF c SKIP LOCKED`,
  )).rows;
  let assigned = 0;
  for (const conv of rows) {
    const dept = (await db.query('SELECT * FROM departments WHERE id = $1', [conv.d_id])).rows[0];
    if (await tryDistribute(db, conv.tenant_id, conv, dept, after)) {
      assigned++;
      after.push(() => publishConversation(conv.tenant_id, conv.id));
    }
  }
  return assigned;
}

/** Fecha conversas paradas há mais de N horas (configurável por empresa). */
export async function autoCloseIdle(db: Db, after: AfterCommit): Promise<{ tenantId: string; conversationId: string }[]> {
  const rows = (await db.query(
    `SELECT c.id, c.tenant_id, c.connection_id, (t.settings->'attendance'->>'autoCloseHours')::int AS hours,
            t.settings->'attendance'->>'autoCloseMessage' AS message
       FROM conversations c JOIN tenants t ON t.id = c.tenant_id
      WHERE c.status = 'open' AND (t.settings->'attendance'->>'autoCloseHours') IS NOT NULL
        AND c.last_message_at < now() - make_interval(hours => (t.settings->'attendance'->>'autoCloseHours')::int)
      LIMIT 500 FOR UPDATE OF c SKIP LOCKED`,
  )).rows;
  for (const r of rows) {
    if (r.message) await queueSystemMessage(db, r.tenant_id, r, renderTemplate(r.message, await templateValues(db, r.tenant_id, r.id, null)), after);
    await cancelBotSession(db, r.id, 'finalizada por inatividade');
    await db.query(`UPDATE conversations SET status = 'closed', closed_at = now(), closed_by = NULL, handler = 'waiting', on_hold = false, transfer_pending = false WHERE id = $1`, [r.id]);
    await addEvent(db, r.tenant_id, r.id, 'closed', null, { reason: 'inactivity', hours: r.hours });
    after.push(() => publishConversation(r.tenant_id, r.id));
  }
  return rows.map(r => ({ tenantId: r.tenant_id, conversationId: r.id }));
}

// ============================================================ ações do atendente

export interface Actor { tenantId: string; userId: string; permissions: Set<Permission> }

async function memberCanReply(db: Db, tenantId: string, userId: string): Promise<boolean> {
  const r = (await db.query(
    `SELECT r.key, r.permissions, m.extra_permissions, m.revoked_permissions FROM memberships m JOIN roles r ON r.id = m.role_id
      WHERE m.tenant_id = $1 AND m.user_id = $2 AND m.status = 'active'`, [tenantId, userId],
  )).rows[0];
  if (!r) return false;
  if (r.key === 'admin') return true;
  return (r.permissions.includes('conversations.reply') || r.extra_permissions.includes('conversations.reply')) && !r.revoked_permissions.includes('conversations.reply');
}

/** Assumir (ou atribuir a alguém). Atribuir a outra pessoa exige "transferir". */
export async function assignConversation(db: Db, a: Actor, conv: any, targetUserId: string, after: AfterCommit): Promise<void> {
  if (conv.status !== 'open') throw badRequest('Reabra a conversa antes de atribuir.');
  const self = targetUserId === a.userId;
  if (!self && !a.permissions.has('conversations.transfer')) throw forbidden();
  if (conv.assigned_user_id && conv.assigned_user_id !== a.userId && !a.permissions.has('conversations.transfer')) {
    throw conflict('Esta conversa já está com outro atendente. Peça a transferência.', 'already_assigned');
  }
  if (conv.assigned_user_id === targetUserId) return;
  if (!(await memberCanReply(db, a.tenantId, targetUserId))) throw badRequest('Esta pessoa não pode responder conversas.');
  await assignTo(db, a.tenantId, conv, targetUserId, a.userId, after, self ? 'self' : 'manual');
}

export async function unassignConversation(db: Db, a: Actor, conv: any): Promise<void> {
  if (!conv.assigned_user_id) return;
  if (conv.assigned_user_id !== a.userId && !a.permissions.has('conversations.transfer')) throw forbidden();
  await db.query(`UPDATE conversations SET assigned_user_id = NULL, assigned_at = NULL, handler = 'waiting', waiting_since = now() WHERE id = $1`, [conv.id]);
  await addEvent(db, a.tenantId, conv.id, 'unassigned', a.userId, { previousUserId: conv.assigned_user_id });
}

/** Transferir para outro atendente e/ou outro departamento. */
export async function transferConversation(db: Db, a: Actor, conv: any, t: { userId?: string; departmentId?: string; note?: string }, after: AfterCommit): Promise<void> {
  if (conv.status !== 'open') throw badRequest('Reabra a conversa antes de transferir.');
  if (!t.userId && !t.departmentId) throw badRequest('Escolha um atendente ou um departamento.');
  if (t.note) await db.query(
    'INSERT INTO conversation_notes (tenant_id, conversation_id, contact_id, author_user_id, body) VALUES ($1,$2,$3,$4,$5)',
    [a.tenantId, conv.id, conv.contact_id, a.userId, `Transferência: ${t.note}`],
  );
  if (t.departmentId && !t.userId) {
    await routeToDepartment(db, a.tenantId, conv, t.departmentId, a.userId, after, { transfer: true });
    return;
  }
  if (t.departmentId) {
    const d = (await db.query('SELECT id, name, active FROM departments WHERE id = $1', [t.departmentId])).rows[0];
    if (!d?.active) throw badRequest('Departamento inválido ou inativo.');
    await db.query('UPDATE conversations SET department_id = $2 WHERE id = $1', [conv.id, t.departmentId]);
  }
  if (!(await memberCanReply(db, a.tenantId, t.userId!))) throw badRequest('Esta pessoa não pode responder conversas.');
  await db.query('UPDATE conversations SET transferred_at = now() WHERE id = $1', [conv.id]);
  await addEvent(db, a.tenantId, conv.id, 'transferred', a.userId, { toUserId: t.userId, departmentId: t.departmentId ?? null, fromUserId: conv.assigned_user_id });
  await assignTo(db, a.tenantId, { ...conv, department_id: t.departmentId ?? conv.department_id }, t.userId!, a.userId, after, 'transfer');
}

export async function closeConversation(db: Db, a: Actor, conv: any, after: AfterCommit, sendClosingMessage = true): Promise<void> {
  if (conv.status === 'closed') return;
  if (conv.assigned_user_id && conv.assigned_user_id !== a.userId && !a.permissions.has('conversations.transfer')) {
    throw forbidden('Só o responsável (ou quem pode transferir) finaliza esta conversa.');
  }
  await cancelBotSession(db, conv.id, 'conversa finalizada');
  const { attendance } = await tenantAttendance(db, a.tenantId);
  if (sendClosingMessage && attendance.closingMessage) {
    await queueSystemMessage(db, a.tenantId, conv, renderTemplate(attendance.closingMessage, await templateValues(db, a.tenantId, conv.id, a.userId)), after);
  }
  await db.query(
    `UPDATE conversations SET status = 'closed', closed_at = now(), closed_by = $2, on_hold = false, transfer_pending = false, unread_count = 0 WHERE id = $1`,
    [conv.id, a.userId],
  );
  await addEvent(db, a.tenantId, conv.id, 'closed', a.userId);
}

export async function reopenConversation(db: Db, a: Actor, conv: any): Promise<void> {
  if (conv.status === 'open') return;
  const other = (await db.query(
    `SELECT id FROM conversations WHERE connection_id = $1 AND contact_id = $2 AND status = 'open' AND id <> $3`,
    [conv.connection_id, conv.contact_id, conv.id],
  )).rows[0];
  if (other) throw conflict('Este cliente já tem uma conversa aberta. Continue por ela.', 'already_open');
  await db.query(
    `UPDATE conversations SET status = 'open', closed_at = NULL, closed_by = NULL, assigned_user_id = $2, assigned_at = now(), handler = 'human' WHERE id = $1`,
    [conv.id, a.userId],
  );
  await addEvent(db, a.tenantId, conv.id, 'reopened', a.userId);
}

export async function setFlags(db: Db, a: Actor, conv: any, f: { priority?: boolean; onHold?: boolean; isPrivate?: boolean }): Promise<void> {
  if (f.isPrivate !== undefined && conv.assigned_user_id !== a.userId && !a.permissions.has('team.manage')) {
    throw forbidden('Só o responsável pode privar ou liberar a conversa.');
  }
  if (f.isPrivate && !conv.assigned_user_id) throw badRequest('Assuma a conversa antes de privar.');
  const changes: [string, string, boolean | undefined, boolean][] = [
    ['priority', 'priority', f.priority, conv.priority], ['on_hold', 'hold', f.onHold, conv.on_hold], ['is_private', 'private', f.isPrivate, conv.is_private],
  ];
  for (const [col, ev, value, current] of changes) {
    if (value === undefined || value === current) continue;
    await db.query(`UPDATE conversations SET ${col} = $2 WHERE id = $1`, [conv.id, value]);
    await addEvent(db, a.tenantId, conv.id, `${ev}_${value ? 'on' : 'off'}`, a.userId);
  }
}

export { contactDisplayName };
