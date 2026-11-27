import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BLOCKS, emptyGraph, validateGraph, type BotGraph, type BotNode, type BotNodeType } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { mediaUrl } from '../lib/signed-url.js';
import { audit } from '../lib/audit.js';
import { assertFeature, assertLimit } from '../services/limits.js';
import { saveMedia } from '../services/media.js';
import { runAfterCommit, tenantAttendance, type AfterCommit } from '../services/attendance.js';
import { runBot, startState, type BotEvent, type BotIO, type BotState } from '../services/bot/engine.js';
import { loadPublishedFlow, resumeBot } from '../services/bot/runtime.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });
const nodeTypes = Object.keys(BLOCKS) as [BotNodeType, ...BotNodeType[]];
const graphSchema = z.object({
  nodes: z.array(z.object({
    id: z.string().min(1).max(60), type: z.enum(nodeTypes),
    position: z.object({ x: z.number().finite(), y: z.number().finite() }),
    data: z.record(z.string(), z.unknown()).default({}),
  })).max(300),
  edges: z.array(z.object({ id: z.string().min(1).max(120), source: z.string().max(60), sourceHandle: z.string().max(60), target: z.string().max(60) })).max(600),
});
const triggerSchema = z.object({
  type: z.enum(['new_conversation', 'keyword', 'any_message', 'manual']),
  keywords: z.string().max(500).default(''),
  match: z.enum(['contains', 'exact']).default('contains'),
});
const metaSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(''),
  category: z.string().trim().max(60).default(''),
  trigger: triggerSchema.default({ type: 'manual', keywords: '', match: 'contains' }),
  connectionIds: z.array(z.string().uuid()).default([]),
  departmentId: z.string().uuid().nullable().default(null),
  priority: z.number().int().min(0).max(1000).default(100),
});

async function featureGuard(req: FastifyRequest) {
  const auth = tenantAuth(req);
  await tdb(req, db => assertFeature(db, auth.tenantId, 'chatbots'));
}

/** Referências do fluxo (etiquetas, departamentos, pessoas, arquivos, outros fluxos) precisam ser da própria empresa. */
async function checkReferences(db: Db, g: BotGraph, selfId: string | null): Promise<string[]> {
  const errs: string[] = [];
  const collect = (fn: (n: BotNode) => (string | null | undefined)[]) => [...new Set(g.nodes.flatMap(fn).filter((x): x is string => !!x))];
  const check = async (ids: string[], sql: string, label: string) => {
    if (!ids.length) return;
    const found = new Set((await db.query(sql, [ids])).rows.map(r => r.id));
    for (const id of ids) if (!found.has(id)) errs.push(`${label} usado no fluxo não existe mais.`);
  };
  await check(collect(n => [n.data.tagId as string]), 'SELECT id FROM tags WHERE id = ANY($1::uuid[])', 'Uma etiqueta');
  await check(collect(n => [n.data.departmentId as string]), 'SELECT id FROM departments WHERE id = ANY($1::uuid[])', 'Um departamento');
  await check(collect(n => [n.data.userId as string]), `SELECT user_id AS id FROM memberships WHERE status = 'active' AND user_id = ANY($1::uuid[])`, 'Um atendente');
  await check(collect(n => [n.data.mediaId as string]), 'SELECT id FROM media_files WHERE id = ANY($1::uuid[])', 'Um arquivo');
  await check(collect(n => (n.type === 'transfer_ai' ? [n.data.agentId as string] : [])), 'SELECT id FROM ai_agents WHERE active AND id = ANY($1::uuid[])', 'Um agente de IA (precisa estar ativo)');
  const flows = collect(n => [n.data.chatbotId as string]);
  if (selfId && flows.includes(selfId)) errs.push('Um fluxo não pode executar a si mesmo.');
  await check(flows.filter(f => f !== selfId), 'SELECT id FROM chatbots WHERE published_version_id IS NOT NULL AND id = ANY($1::uuid[])', 'Um fluxo chamado (precisa estar publicado)');
  return errs;
}

/** Links assinados dos arquivos usados no fluxo (para o editor mostrar as prévias). */
async function mediaMap(db: Db, tenantId: string, g: BotGraph) {
  const ids = [...new Set(g.nodes.map(n => n.data.mediaId as string).filter(Boolean))];
  if (!ids.length) return {};
  const rows = (await db.query('SELECT id, mime, filename FROM media_files WHERE id = ANY($1::uuid[])', [ids])).rows;
  return Object.fromEntries(rows.map(r => [r.id, { url: mediaUrl(tenantId, r.id), mime: r.mime, filename: r.filename }]));
}

function menuTemplate(): BotGraph {
  const opts = ['Comercial', 'Suporte', 'Financeiro', 'Falar com atendente'].map((label, i) => ({ id: `o${i + 1}`, label, keywords: '' }));
  return {
    nodes: [
      { id: 'start', type: 'start', position: { x: 40, y: 200 }, data: {} },
      { id: 'menu', type: 'menu', position: { x: 300, y: 160 }, data: { text: '{{saudacao}}, {{primeiro_nome}}! Como podemos ajudar?', options: opts, maxRetries: 2, invalidText: 'Não entendi. Responda com o número da opção, por favor.', timeoutMinutes: null, saveAs: 'assunto' } },
      { id: 'human', type: 'send_text', position: { x: 680, y: 380 }, data: { text: 'Certo! Já vou chamar um atendente para você. 😊' } },
    ],
    edges: [
      { id: 'e1', source: 'start', sourceHandle: 'next', target: 'menu' },
      { id: 'e2', source: 'menu', sourceHandle: 'o4', target: 'human' },
    ],
  };
}

export async function chatbotRoutes(app: FastifyInstance) {
  const guard = { preHandler: [requireTenant('chatbots.manage'), featureGuard] };

  app.get('/api/chatbots', { preHandler: requireTenant('conversations.view') }, async req => tdb(req, async db => ({
    chatbots: (await db.query(
      `SELECT b.id, b.name, b.description, b.category, b.active, b.trigger, b.connection_ids, b.department_id, b.priority,
              b.published_version_id IS NOT NULL AS published, b.draft_updated_at, b.updated_at, v.version AS published_version, v.created_at AS published_at,
              (b.draft_updated_at > COALESCE(v.created_at, 'epoch')) AS has_unpublished_changes,
              (SELECT count(*)::int FROM bot_sessions s WHERE s.chatbot_id = b.id AND s.started_at > now() - interval '7 days') AS runs_7d,
              (SELECT count(*)::int FROM bot_sessions s WHERE s.chatbot_id = b.id AND s.status = 'error' AND s.started_at > now() - interval '7 days') AS errors_7d,
              (SELECT count(*)::int FROM bot_sessions s WHERE s.chatbot_id = b.id AND s.status IN ('running','waiting_input','waiting_timer')) AS active_now
         FROM chatbots b LEFT JOIN chatbot_versions v ON v.id = b.published_version_id ORDER BY b.priority, b.name`,
    )).rows,
  })));

  app.post('/api/chatbots', guard, async (req, res) => {
    const b = parse(metaSchema.extend({ template: z.enum(['blank', 'menu']).default('menu') }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      await assertLimit(db, auth.tenantId, 'chatbots');
      const r = (await db.query(
        `INSERT INTO chatbots (tenant_id, name, description, category, trigger, connection_ids, department_id, priority, draft, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [auth.tenantId, b.name, b.description, b.category, JSON.stringify(b.trigger), b.connectionIds, b.departmentId, b.priority,
          JSON.stringify(b.template === 'menu' ? menuTemplate() : emptyGraph()), auth.userId],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'chatbot.created', targetType: 'chatbot', targetId: r.id, ...clientInfo(req), metadata: { name: b.name } });
      return { id: r.id };
    });
    return res.code(201).send(out);
  });

  app.get('/api/chatbots/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const b = (await db.query('SELECT * FROM chatbots WHERE id = $1', [id])).rows[0];
      if (!b) throw notFound('Chatbot não encontrado.');
      const versions = (await db.query(
        `SELECT v.id, v.version, v.note, v.created_at, u.name AS created_by FROM chatbot_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.chatbot_id = $1 ORDER BY v.version DESC LIMIT 50`, [id],
      )).rows;
      return { chatbot: b, versions, media: await mediaMap(db, auth.tenantId, b.draft) };
    });
  });

  app.put('/api/chatbots/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(metaSchema, req.body);
    if (b.trigger.type === 'keyword' && !b.trigger.keywords.trim()) throw badRequest('Informe as palavras-chave do gatilho.');
    return tdb(req, async db => {
      if (b.departmentId && !(await db.query('SELECT 1 FROM departments WHERE id = $1', [b.departmentId])).rowCount) throw badRequest('Departamento inválido.');
      if (b.connectionIds.length && (await db.query('SELECT count(*)::int AS n FROM wa_connections WHERE id = ANY($1)', [b.connectionIds])).rows[0].n !== b.connectionIds.length) throw badRequest('Número de WhatsApp inválido.');
      const r = await db.query(
        `UPDATE chatbots SET name = $2, description = $3, category = $4, trigger = $5, connection_ids = $6, department_id = $7, priority = $8 WHERE id = $1`,
        [id, b.name, b.description, b.category, JSON.stringify(b.trigger), b.connectionIds, b.departmentId, b.priority],
      );
      if (!r.rowCount) throw notFound();
      return { ok: true };
    });
  });

  // Rascunho: salvo a cada edição; não muda o que está rodando até publicar.
  app.put('/api/chatbots/:id/draft', { ...guard, bodyLimit: 2 * 1024 * 1024 }, async req => {
    const { id } = parse(idParam, req.params);
    const { graph } = parse(z.object({ graph: graphSchema }), req.body);
    return tdb(req, async db => {
      const r = await db.query('UPDATE chatbots SET draft = $2, draft_updated_at = now() WHERE id = $1', [id, JSON.stringify(graph)]);
      if (!r.rowCount) throw notFound();
      return { ok: true, validation: validateGraph(graph as BotGraph) };
    });
  });

  app.post('/api/chatbots/:id/publish', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { note } = parse(z.object({ note: z.string().trim().max(200).default('') }), req.body ?? {});
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const b = (await db.query('SELECT * FROM chatbots WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!b) throw notFound();
      const graph = graphSchema.parse(b.draft) as BotGraph;
      const v = validateGraph(graph);
      const refs = await checkReferences(db, graph, id);
      if (v.errors.length || refs.length) throw badRequest('O fluxo tem erros. Corrija antes de publicar.', { errors: [...v.errors, ...refs.map(message => ({ message }))], warnings: v.warnings });
      const next = (await db.query('SELECT COALESCE(max(version), 0) + 1 AS n FROM chatbot_versions WHERE chatbot_id = $1', [id])).rows[0].n;
      const ver = (await db.query(
        'INSERT INTO chatbot_versions (tenant_id, chatbot_id, version, graph, note, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [auth.tenantId, id, next, JSON.stringify(graph), note, auth.userId],
      )).rows[0];
      await db.query('UPDATE chatbots SET published_version_id = $2 WHERE id = $1', [id, ver.id]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'chatbot.published', targetType: 'chatbot', targetId: id, ...clientInfo(req), metadata: { version: next } });
      return { version: next, warnings: v.warnings };
    });
  });

  app.post('/api/chatbots/:id/active', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { active } = parse(z.object({ active: z.boolean() }), req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const b = (await db.query('SELECT published_version_id FROM chatbots WHERE id = $1', [id])).rows[0];
      if (!b) throw notFound();
      if (active && !b.published_version_id) throw badRequest('Publique o fluxo antes de ativar.');
      await db.query('UPDATE chatbots SET active = $2 WHERE id = $1', [id, active]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: active ? 'chatbot.activated' : 'chatbot.deactivated', targetType: 'chatbot', targetId: id, ...clientInfo(req) });
      return { ok: true };
    });
  });

  app.post('/api/chatbots/:id/versions/:versionId/restore', guard, async req => {
    const { id, versionId } = parse(z.object({ id: z.string().uuid(), versionId: z.string().uuid() }), req.params);
    return tdb(req, async db => {
      const v = (await db.query('SELECT graph FROM chatbot_versions WHERE id = $1 AND chatbot_id = $2', [versionId, id])).rows[0];
      if (!v) throw notFound('Versão não encontrada.');
      await db.query('UPDATE chatbots SET draft = $2, draft_updated_at = now() WHERE id = $1', [id, JSON.stringify(v.graph)]);
      return { ok: true };
    });
  });

  app.post('/api/chatbots/:id/clone', guard, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      await assertLimit(db, auth.tenantId, 'chatbots');
      const b = (await db.query('SELECT * FROM chatbots WHERE id = $1', [id])).rows[0];
      if (!b) throw notFound();
      const r = (await db.query(
        `INSERT INTO chatbots (tenant_id, name, description, category, trigger, connection_ids, department_id, priority, draft, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [auth.tenantId, `${b.name} (cópia)`.slice(0, 80), b.description, b.category, JSON.stringify({ ...b.trigger, type: 'manual' }), b.connection_ids, b.department_id, b.priority, JSON.stringify(b.draft), auth.userId],
      )).rows[0];
      return { id: r.id };
    });
    return res.code(201).send(out);
  });

  app.delete('/api/chatbots/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      if ((await db.query(`SELECT 1 FROM chatbots WHERE id <> $1 AND draft::text LIKE '%' || $1 || '%' LIMIT 1`, [id])).rowCount) {
        throw badRequest('Outro fluxo usa este chatbot ("Executar outro fluxo"). Tire a referência antes de excluir.');
      }
      // Conversas no meio deste fluxo vão para as pessoas.
      const active = (await db.query(`UPDATE bot_sessions SET status = 'cancelled', finished_at = now(), error = 'chatbot excluído' WHERE chatbot_id = $1 AND status IN ('running','waiting_input','waiting_timer') RETURNING conversation_id`, [id])).rows;
      if (active.length) await db.query(`UPDATE conversations SET handler = 'waiting', waiting_since = now() WHERE id = ANY($1) AND handler = 'bot'`, [active.map(a => a.conversation_id)]);
      const r = await db.query('DELETE FROM chatbots WHERE id = $1 RETURNING name', [id]);
      if (!r.rowCount) throw notFound();
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'chatbot.deleted', targetType: 'chatbot', targetId: id, ...clientInfo(req), metadata: { name: r.rows[0].name } });
      return { ok: true };
    });
  });

  // ---------------------------------------------------------------- execuções (histórico e erros)
  app.get('/api/chatbots/:id/sessions', guard, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ status: z.string().max(20).optional() }), req.query);
    return tdb(req, async db => ({
      sessions: (await db.query(
        `SELECT s.id, s.status, s.error, s.steps, s.trigger, s.started_at, s.finished_at, s.conversation_id, v.version,
                COALESCE(ct.name, ct.push_name, '+' || ct.phone) AS contact_name
           FROM bot_sessions s LEFT JOIN chatbot_versions v ON v.id = s.version_id
           JOIN conversations c ON c.id = s.conversation_id JOIN contacts ct ON ct.id = c.contact_id
          WHERE s.chatbot_id = $1 AND ($2::text IS NULL OR s.status = $2) ORDER BY s.started_at DESC LIMIT 100`, [id, q.status ?? null],
      )).rows,
    }));
  });

  app.get('/api/bot-sessions/:id/steps', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => ({ steps: (await db.query('SELECT id, node_id, node_type, outcome, detail, created_at FROM bot_steps WHERE session_id = $1 ORDER BY id', [id])).rows }));
  });

  // Arquivo para blocos de imagem/documento/áudio.
  app.post('/api/chatbots/media', { ...guard, bodyLimit: 17 * 1024 * 1024 }, async req => {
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

  // ---------------------------------------------------------------- simulador (não envia nada, não grava nada)
  app.post('/api/chatbots/simulate', guard, async req => {
    const b = parse(z.object({
      graph: graphSchema,
      state: z.any().optional(),
      event: z.discriminatedUnion('type', [z.object({ type: z.literal('start') }), z.object({ type: z.literal('message'), text: z.string().max(2000) }), z.object({ type: z.literal('timeout') })]),
      contact: z.object({ name: z.string().max(80).default('Cliente Teste'), tagIds: z.array(z.string().uuid()).default([]), hasPurchase: z.boolean().default(false) }).prefault({}),
      now: z.string().datetime().optional(),
    }), req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const outputs: { kind: string; text?: string; media?: unknown; label?: string }[] = [];
      const steps: { nodeId: string | null; outcome: string; detail?: unknown }[] = [];
      const { timezone, company, attendance } = await tenantAttendance(db, auth.tenantId);
      const media = await mediaMap(db, auth.tenantId, b.graph as BotGraph);
      const tagName = async (id: string) => (await db.query('SELECT name FROM tags WHERE id = $1', [id])).rows[0]?.name ?? 'etiqueta removida';
      const deptName = async (id: string) => (await db.query('SELECT name FROM departments WHERE id = $1', [id])).rows[0]?.name ?? 'departamento removido';
      const now = b.now ? new Date(b.now) : new Date();
      const { firstName, timeValues } = await import('@plataforma/shared');
      const io: BotIO = {
        timezone, now: () => now, holidays: attendance.holidays.map(h => h.date),
        baseValues: async () => ({ nome: b.contact.name, primeiro_nome: firstName(b.contact.name), telefone: '+55 11 90000-0000', atendente: '', departamento: '', empresa: company, ...timeValues(timezone, now) }),
        sendText: async text => { outputs.push({ kind: 'text', text }); },
        sendMedia: async (mediaId, caption) => { outputs.push({ kind: 'media', media: (media as any)[mediaId] ?? { missing: true }, text: caption }); },
        addTag: async id => { outputs.push({ kind: 'action', label: `Etiqueta adicionada: ${await tagName(id)}` }); },
        removeTag: async id => { outputs.push({ kind: 'action', label: `Etiqueta removida: ${await tagName(id)}` }); },
        addNote: async text => { outputs.push({ kind: 'action', label: `Nota interna: ${text}` }); },
        setPriority: async v => { outputs.push({ kind: 'action', label: v ? 'Marcada como prioritária' : 'Prioridade removida' }); },
        rate: async score => { outputs.push({ kind: 'action', label: `Avaliação registrada: ${score}` }); },
        transferDepartment: async (id, msg) => { if (msg) outputs.push({ kind: 'text', text: msg }); outputs.push({ kind: 'action', label: `Transferida para ${await deptName(id)}` }); },
        transferAgent: async (userId, deptId, msg) => {
          if (msg) outputs.push({ kind: 'text', text: msg });
          const who = userId ? (await db.query('SELECT name FROM users WHERE id = $1', [userId])).rows[0]?.name : deptId ? `próximo disponível de ${await deptName(deptId)}` : '';
          outputs.push({ kind: 'action', label: `Transferida para ${who || 'atendente'}` });
        },
        transferAi: async (agentId, msg) => {
          if (msg) outputs.push({ kind: 'text', text: msg });
          const name = (await db.query('SELECT name FROM ai_agents WHERE id = $1', [agentId])).rows[0]?.name ?? 'agente removido';
          outputs.push({ kind: 'action', label: `Agente de IA assume: ${name}` });
        },
        close: async msg => { if (msg) outputs.push({ kind: 'text', text: msg }); outputs.push({ kind: 'action', label: 'Atendimento encerrado' }); },
        contact: async () => ({ name: b.contact.name, phone: '5511900000000', email: '', company: '', city: '', state: '', customFields: {}, tagIds: b.contact.tagIds, hasPurchase: b.contact.hasPurchase, isRegistered: true }),
        departmentHours: async id => (await db.query('SELECT business_hours FROM departments WHERE id = $1', [id])).rows[0]?.business_hours ?? null,
        loadFlow: id => loadPublishedFlow(db, auth.tenantId, id),
        log: async (node, outcome, detail) => { steps.push({ nodeId: node?.id ?? null, outcome, detail }); },
      };
      const graph = b.graph as BotGraph;
      const state: BotState = b.event.type === 'start' || !b.state ? startState(graph, { chatbotId: null, versionId: null }) : b.state;
      const r = await runBot(graph, state, b.event as BotEvent, io);
      return { state: r.state, status: r.status, error: r.error, outputs, steps };
    });
  });

  // ---------------------------------------------------------------- devolver ao robô (atendimento)
  app.post('/api/conversations/:id/bot', { preHandler: requireTenant('conversations.view', 'conversations.reply') }, async req => {
    const { id } = parse(idParam, req.params);
    const { chatbotId } = parse(z.object({ chatbotId: z.string().uuid().nullable().default(null) }), req.body ?? {});
    const auth = tenantAuth(req);
    const after: AfterCommit = [];
    await tdb(req, async db => {
      const conv = (await db.query('SELECT assigned_user_id FROM conversations WHERE id = $1', [id])).rows[0];
      if (!conv) throw notFound('Conversa não encontrada.');
      if (conv.assigned_user_id && conv.assigned_user_id !== auth.userId && !auth.permissions.has('conversations.transfer')) {
        throw badRequest('Esta conversa está com outro atendente.');
      }
      await resumeBot(db, auth.tenantId, id, chatbotId, auth.userId, after);
    });
    await runAfterCommit(after);
    return { ok: true };
  });
}
