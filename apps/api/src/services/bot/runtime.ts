import type { BotGraph, BusinessHours } from '@plataforma/shared';
import type { Db } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';
import {
  addEvent, assignTo, publishConversation, queueSystemMessage, routeToDepartment, templateValues, tenantAttendance, tryDistribute, type AfterCommit,
} from '../attendance.js';
import { setContactTags } from '../crm.js';
import { aiOnInbound, autoStartAgent, startAi } from '../ai/agent.js';
import { norm, runBot, startState, type BotEvent, type BotIO, type BotState, type ContactSnapshot, type RunResult } from './engine.js';

// Liga o motor ao banco e ao WhatsApp. Tudo roda dentro da transação de quem chamou
// (recebimento de mensagem, tarefa de tempo, ação do atendente) com a conversa travada:
// duas mensagens seguidas do cliente nunca executam o mesmo fluxo em paralelo.

const ACTIVE = ['running', 'waiting_input', 'waiting_timer'];

export async function loadContactSnapshot(db: Db, tenantId: string, contactId: string): Promise<ContactSnapshot> {
  const c = (await db.query('SELECT * FROM contacts WHERE id = $1 AND tenant_id = $2', [contactId, tenantId])).rows[0];
  const tags = (await db.query('SELECT tag_id FROM contact_tags WHERE contact_id = $1', [contactId])).rows.map(r => r.tag_id);
  const purchase = (await db.query(`SELECT 1 FROM deals WHERE contact_id = $1 AND status = 'won' LIMIT 1`, [contactId])).rowCount;
  return {
    name: c?.name || c?.push_name || '', phone: c?.phone ?? '', email: c?.email ?? '', company: c?.company ?? '', city: c?.city ?? '', state: c?.state ?? '',
    customFields: c?.custom_fields ?? {}, tagIds: tags, hasPurchase: !!purchase, isRegistered: !!(c?.name || c?.email),
  };
}

export async function loadPublishedFlow(db: Db, tenantId: string, chatbotId: string): Promise<{ graph: BotGraph; versionId: string } | null> {
  const r = (await db.query(
    `SELECT v.id, v.graph FROM chatbots b JOIN chatbot_versions v ON v.id = b.published_version_id WHERE b.id = $1 AND b.tenant_id = $2`, [chatbotId, tenantId],
  )).rows[0];
  return r ? { graph: r.graph, versionId: r.id } : null;
}

/** IO real: mensagens vão para a fila do WhatsApp; ações mexem na conversa/contato. */
function dbIO(db: Db, tenantId: string, conv: any, sessionId: string, timezone: string, after: AfterCommit, holidays: string[] = []): BotIO {
  return {
    timezone,
    holidays,
    now: () => new Date(),
    baseValues: () => templateValues(db, tenantId, conv.id, null),
    sendText: async text => { await queueSystemMessage(db, tenantId, conv, text, after, { senderType: 'bot' }); },
    sendMedia: async (mediaId, caption) => { await queueSystemMessage(db, tenantId, conv, caption ?? '', after, { senderType: 'bot', mediaId }); },
    addTag: async tagId => { if ((await db.query('SELECT 1 FROM tags WHERE id = $1 AND tenant_id = $2', [tagId, tenantId])).rowCount) await setContactTags(db, tenantId, conv.contact_id, [tagId], [], null); },
    removeTag: tagId => setContactTags(db, tenantId, conv.contact_id, [], [tagId], null),
    addNote: async text => {
      await db.query('INSERT INTO conversation_notes (tenant_id, conversation_id, contact_id, author_user_id, body) VALUES ($1,$2,$3,NULL,$4)', [tenantId, conv.id, conv.contact_id, `🤖 ${text}`]);
    },
    setPriority: async value => {
      await db.query('UPDATE conversations SET priority = $2 WHERE id = $1', [conv.id, value]);
      await addEvent(db, tenantId, conv.id, value ? 'priority_on' : 'priority_off', null, { by: 'bot' });
    },
    rate: async score => {
      await db.query(
        `INSERT INTO conversation_ratings (tenant_id, conversation_id, contact_id, agent_user_id, score)
         VALUES ($1,$2,$3,(SELECT COALESCE(assigned_user_id, closed_by) FROM conversations WHERE id = $2),$4)`, [tenantId, conv.id, conv.contact_id, score],
      );
    },
    transferDepartment: async (departmentId, message) => {
      if (message) await queueSystemMessage(db, tenantId, conv, message, after, { senderType: 'bot' });
      await routeToDepartment(db, tenantId, conv, departmentId, null, after, { transfer: !message });
    },
    transferAgent: async (userId, departmentId, message) => {
      if (message) await queueSystemMessage(db, tenantId, conv, message, after, { senderType: 'bot' });
      if (!userId) {
        if (!departmentId) throw new Error('Sem atendente nem departamento.');
        await routeToDepartment(db, tenantId, conv, departmentId, null, after, { transfer: !message });
        return;
      }
      const ok = (await db.query(`SELECT 1 FROM memberships WHERE tenant_id = $1 AND user_id = $2 AND status = 'active'`, [tenantId, userId])).rowCount;
      if (!ok) throw new Error('O atendente escolhido não está mais ativo.');
      if (departmentId) await db.query('UPDATE conversations SET department_id = $2 WHERE id = $1', [conv.id, departmentId]);
      await assignTo(db, tenantId, { ...conv, department_id: departmentId ?? conv.department_id }, userId, null, after, 'transfer');
    },
    transferAi: async (agentId, message) => {
      await startAi(db, tenantId, conv, agentId, null, after, { trigger: 'chatbot', message, respond: !message, fromBot: true });
    },
    close: async message => {
      if (message) await queueSystemMessage(db, tenantId, conv, message, after, { senderType: 'bot' });
      await db.query(`UPDATE conversations SET status = 'closed', closed_at = now(), handler = 'waiting', on_hold = false, transfer_pending = false WHERE id = $1`, [conv.id]);
      await addEvent(db, tenantId, conv.id, 'closed', null, { reason: 'bot' });
    },
    contact: () => loadContactSnapshot(db, tenantId, conv.contact_id),
    departmentHours: async id => ((await db.query('SELECT business_hours FROM departments WHERE id = $1 AND tenant_id = $2', [id, tenantId])).rows[0]?.business_hours as BusinessHours | null) ?? null,
    loadFlow: id => loadPublishedFlow(db, tenantId, id),
    log: async (node, outcome, detail = {}) => {
      await db.query('INSERT INTO bot_steps (tenant_id, session_id, node_id, node_type, outcome, detail) VALUES ($1,$2,$3,$4,$5,$6)',
        [tenantId, sessionId, node?.id ?? null, node?.type ?? null, outcome, JSON.stringify(detail)]);
    },
  };
}

/** Grava o resultado da execução e devolve a conversa às pessoas quando o robô termina. */
async function persist(db: Db, tenantId: string, conv: any, sessionId: string, r: RunResult, after: AfterCommit): Promise<void> {
  const status = r.status;
  const until = r.state.waiting?.until ?? null;
  await db.query(
    `UPDATE bot_sessions SET status = $2, state = $3, wait_until = $4, error = $5, steps = $6, chatbot_id = COALESCE($7, chatbot_id), version_id = COALESCE($8, version_id),
            finished_at = CASE WHEN $2 IN ('finished','transferred','closed','error') THEN now() ELSE NULL END
      WHERE id = $1`,
    [sessionId, status, JSON.stringify(r.state), until, r.error ?? null, r.state.steps, r.state.flow.chatbotId, r.state.flow.versionId],
  );
  if (status === 'finished' || status === 'error') {
    // Fim do fluxo sem transferir: a conversa vai para as pessoas (fila do departamento, se houver).
    await db.query(`UPDATE conversations SET handler = 'waiting', waiting_since = now() WHERE id = $1 AND handler = 'bot' AND status = 'open'`, [conv.id]);
    if (status === 'error') await addEvent(db, tenantId, conv.id, 'bot_error', null, { error: r.error });
    else await addEvent(db, tenantId, conv.id, 'bot_finished', null);
    const fresh = (await db.query('SELECT * FROM conversations WHERE id = $1', [conv.id])).rows[0];
    if (fresh?.status === 'open' && fresh.handler === 'waiting' && !fresh.assigned_user_id) {
      if (fresh.department_id) {
        const dept = (await db.query('SELECT * FROM departments WHERE id = $1', [fresh.department_id])).rows[0];
        if (dept?.active) await tryDistribute(db, tenantId, fresh, dept, after);
      } else {
        const { attendance } = await tenantAttendance(db, tenantId);
        if (attendance.defaultDepartmentId) await routeToDepartment(db, tenantId, fresh, attendance.defaultDepartmentId, null, after).catch(() => {});
      }
    }
  }
  after.push(() => publishConversation(tenantId, conv.id));
}

async function execute(db: Db, tenantId: string, conv: any, session: { id: string; state: BotState }, graph: BotGraph, event: BotEvent, after: AfterCommit) {
  const { timezone, attendance } = await tenantAttendance(db, tenantId);
  const io = dbIO(db, tenantId, conv, session.id, timezone, after, attendance.holidays.map(h => h.date));
  const r = await runBot(graph, session.state, event, io);
  await persist(db, tenantId, conv, session.id, r, after);
  return r;
}

/** Inicia um chatbot na conversa (gatilho, atendente, ou "devolver ao robô"). */
export async function startBot(db: Db, tenantId: string, conv: any, chatbotId: string, trigger: string, actorUserId: string | null, after: AfterCommit) {
  const flow = await loadPublishedFlow(db, tenantId, chatbotId);
  if (!flow) throw badRequest('Este chatbot ainda não foi publicado.');
  await db.query(`UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = 'substituído por outro fluxo' WHERE conversation_id = $1 AND status = ANY($2)`, [conv.id, ACTIVE]);
  await db.query(`UPDATE conversations SET handler = 'bot', ai_agent_id = NULL, assigned_user_id = NULL, assigned_at = NULL, waiting_since = NULL, transfer_pending = false WHERE id = $1`, [conv.id]);
  await db.query('DELETE FROM ai_pending WHERE conversation_id = $1', [conv.id]);
  const state = startState(flow.graph, { chatbotId, versionId: flow.versionId });
  const s = (await db.query(
    `INSERT INTO bot_sessions (tenant_id, conversation_id, chatbot_id, version_id, status, state, trigger) VALUES ($1,$2,$3,$4,'running',$5,$6) RETURNING id`,
    [tenantId, conv.id, chatbotId, flow.versionId, JSON.stringify(state), trigger],
  )).rows[0];
  await addEvent(db, tenantId, conv.id, 'bot_started', actorUserId, { chatbotId, trigger });
  return execute(db, tenantId, { ...conv, handler: 'bot' }, { id: s.id, state }, flow.graph, { type: 'start' }, after);
}

function triggerMatches(trigger: any, text: string): boolean {
  const kws = String(trigger.keywords ?? '').split(/[,;\n]/).map(norm).filter(Boolean);
  if (!kws.length) return false;
  const t = norm(text);
  return trigger.match === 'exact' ? kws.includes(t) : kws.some(k => (` ${t} `).includes(` ${k} `));
}

/**
 * Mensagem do cliente chegou. Se há robô esperando resposta, ele continua; senão,
 * vê se algum chatbot ativo deve começar. Retorna true se o robô assumiu a mensagem.
 */
export async function botOnInbound(db: Db, tenantId: string, conversationId: string, text: string, created: boolean, after: AfterCommit): Promise<boolean> {
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [conversationId, tenantId])).rows[0];
  if (!conv || conv.status !== 'open') return false;
  const session = (await db.query(`SELECT * FROM bot_sessions WHERE conversation_id = $1 AND status = ANY($2) FOR UPDATE`, [conv.id, ACTIVE])).rows[0];
  if (session) {
    if (conv.handler !== 'bot') {
      await db.query(`UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = 'conversa com atendente' WHERE id = $1`, [session.id]);
      return false;
    }
    const graph = (await db.query('SELECT graph FROM chatbot_versions WHERE id = $1', [session.version_id])).rows[0]?.graph
      ?? (session.state?.flow?.chatbotId ? (await loadPublishedFlow(db, tenantId, session.state.flow.chatbotId))?.graph : null);
    if (!graph) {
      await db.query(`UPDATE bot_sessions SET status = 'error', error = 'versão do fluxo não encontrada', finished_at = now() WHERE id = $1`, [session.id]);
      return false;
    }
    await execute(db, tenantId, conv, { id: session.id, state: session.state }, graph, { type: 'message', text: text || '[mídia]' }, after);
    return true;
  }
  // Conversa com agente de IA: ele responde (agrupando mensagens seguidas).
  if (conv.ai_agent_id && conv.handler === 'bot') {
    await aiOnInbound(db, tenantId, conv, text || '[mídia]', after);
    return true;
  }
  // Ninguém atendendo: algum chatbot deve começar?
  if (conv.handler === 'human' || conv.assigned_user_id) return false;
  const bots = (await db.query(
    `SELECT id, trigger FROM chatbots WHERE tenant_id = $1 AND active AND published_version_id IS NOT NULL
        AND (cardinality(connection_ids) = 0 OR $2 = ANY(connection_ids))
      ORDER BY priority, created_at`, [tenantId, conv.connection_id],
  )).rows;
  const hadBot = (await db.query('SELECT 1 FROM bot_sessions WHERE conversation_id = $1 LIMIT 1', [conv.id])).rowCount;
  for (const b of bots) {
    const type = b.trigger?.type;
    const fire = (type === 'new_conversation' && created)
      || (type === 'keyword' && triggerMatches(b.trigger, text))
      || (type === 'any_message' && !hadBot && conv.handler === 'waiting');
    if (fire) {
      await startBot(db, tenantId, conv, b.id, type, null, after);
      return true;
    }
  }
  // Conversa nova sem chatbot: agente de IA com "assumir conversas novas".
  if (created && conv.connection_id) {
    const agentId = await autoStartAgent(db, tenantId, conv.connection_id);
    if (agentId) {
      await startAi(db, tenantId, conv, agentId, null, after, { trigger: 'new_conversation', respond: true });
      return true;
    }
  }
  return false;
}

/** Atendente devolve a conversa ao robô: continua de onde parou ou inicia o fluxo escolhido. */
export async function resumeBot(db: Db, tenantId: string, conversationId: string, chatbotId: string | null, actorUserId: string, after: AfterCommit) {
  const conv = (await db.query('SELECT * FROM conversations WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [conversationId, tenantId])).rows[0];
  if (!conv || conv.status !== 'open') throw badRequest('Só conversas abertas podem voltar para o robô.');
  if (chatbotId) return startBot(db, tenantId, conv, chatbotId, 'manual', actorUserId, after);
  const last = (await db.query(`SELECT * FROM bot_sessions WHERE conversation_id = $1 AND status = 'cancelled' ORDER BY updated_at DESC LIMIT 1`, [conv.id])).rows[0];
  if (!last?.state?.nodeId || !last.version_id) throw badRequest('Não há um fluxo interrompido para continuar. Escolha qual chatbot iniciar.');
  const graph = (await db.query('SELECT graph FROM chatbot_versions WHERE id = $1', [last.version_id])).rows[0]?.graph as BotGraph | undefined;
  if (!graph) throw badRequest('A versão do fluxo não existe mais. Escolha qual chatbot iniciar.');
  await db.query(`UPDATE conversations SET handler = 'bot', ai_agent_id = NULL, assigned_user_id = NULL, assigned_at = NULL, waiting_since = NULL WHERE id = $1`, [conv.id]);
  await db.query('DELETE FROM ai_pending WHERE conversation_id = $1', [conv.id]);
  await db.query(`UPDATE bot_sessions SET status = 'running', finished_at = NULL, error = NULL WHERE id = $1`, [last.id]);
  await addEvent(db, tenantId, conv.id, 'bot_resumed', actorUserId, { chatbotId: last.chatbot_id });
  const state = last.state as BotState;
  if (state.waiting) {
    // Estava esperando o cliente: volta a esperar (o prazo recomeça).
    await db.query(`UPDATE bot_sessions SET status = $2, wait_until = $3 WHERE id = $1`, [last.id, state.waiting.kind === 'timer' ? 'waiting_timer' : 'waiting_input', state.waiting.until]);
    after.push(() => publishConversation(tenantId, conv.id));
    return null;
  }
  return execute(db, tenantId, { ...conv, handler: 'bot' }, { id: last.id, state }, graph, { type: 'resume' }, after);
}

/** Tarefa periódica: pausas que terminaram e perguntas sem resposta no prazo. */
export async function tickBotTimers(db: Db, after: AfterCommit): Promise<number> {
  const due = (await db.query(
    `SELECT s.* FROM bot_sessions s WHERE s.status IN ('waiting_input','waiting_timer') AND s.wait_until <= now()
      ORDER BY s.wait_until LIMIT 100 FOR UPDATE SKIP LOCKED`,
  )).rows;
  for (const s of due) {
    const conv = (await db.query('SELECT * FROM conversations WHERE id = $1 FOR UPDATE', [s.conversation_id])).rows[0];
    if (!conv || conv.status !== 'open' || conv.handler !== 'bot') {
      await db.query(`UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = 'conversa não está mais com o robô' WHERE id = $1`, [s.id]);
      continue;
    }
    const graph = (await db.query('SELECT graph FROM chatbot_versions WHERE id = $1', [s.version_id])).rows[0]?.graph;
    if (!graph) { await db.query(`UPDATE bot_sessions SET status = 'error', error = 'versão do fluxo não encontrada', finished_at = now() WHERE id = $1`, [s.id]); continue; }
    await execute(db, s.tenant_id, conv, { id: s.id, state: s.state }, graph, { type: 'timeout' }, after);
  }
  return due.length;
}

/** Pessoa respondeu pelo celular: o robô para naquela conversa. */
export async function pauseBotForHuman(db: Db, tenantId: string, conversationId: string): Promise<void> {
  const r = await db.query(`UPDATE conversations SET handler = 'human' WHERE id = $1 AND tenant_id = $2 AND handler = 'bot' RETURNING id`, [conversationId, tenantId]);
  if (r.rowCount) {
    await db.query(`UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = 'respondido pelo celular' WHERE conversation_id = $1 AND status = ANY($2)`, [conversationId, ACTIVE]);
    await addEvent(db, tenantId, conversationId, 'bot_paused', null, { reason: 'phone' });
  }
}
