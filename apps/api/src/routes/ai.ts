import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { encryptSecret } from '../lib/crypto.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';
import { assertPublicUrl, fetchPublicText } from '../lib/safe-fetch.js';
import { runAfterCommit, type AfterCommit } from '../services/attendance.js';
import { assertFeature, assertLimit, effectivePlan, usageOf } from '../services/limits.js';
import { aiAllowed, generate, loadProvider, logUsage, providerAad, startAi, type AgentRow } from '../services/ai/agent.js';
import { extractFileText, htmlToText, indexDocument, MAX_DOC_CHARS, searchKnowledge, titleFromHtml } from '../services/ai/knowledge.js';
import { PROVIDER_PRESETS, ProviderError, chat, type ProviderType } from '../services/ai/providers.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });
const providerTypes = ['gemini', 'openai_compat', 'anthropic', 'mock'] as const;

async function featureGuard(req: FastifyRequest) {
  const auth = tenantAuth(req);
  await tdb(req, db => assertFeature(db, auth.tenantId, 'ai'));
}
const guard = { preHandler: [requireTenant('ai.manage'), featureGuard] };

const providerDto = (r: any) => ({
  id: r.id, name: r.name, type: r.type, baseUrl: r.base_url, defaultModel: r.default_model, hasKey: !!r.api_key_enc, keyHint: r.key_hint,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

const handoffSchema = z.object({
  keywords: z.string().max(500).default('atendente, humano, pessoa'),
  departmentId: z.string().uuid().nullable().default(null),
  userId: z.string().uuid().nullable().default(null),
  message: z.string().max(1000).default(''),
  onUnknown: z.boolean().default(true),
});
const hoursSchema = z.partialRecord(z.enum(['0', '1', '2', '3', '4', '5', '6']), z.array(z.tuple([z.string().regex(/^\d\d:\d\d$/), z.string().regex(/^\d\d:\d\d$/)])).max(4));
const agentSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).default(''),
  active: z.boolean().default(true),
  providerId: z.string().uuid().nullable().default(null),
  model: z.string().trim().max(120).default(''),
  temperature: z.number().min(0).max(2).default(0.4),
  maxOutputTokens: z.number().int().min(100).max(4000).default(600),
  personality: z.string().max(1000).default(''),
  tone: z.string().max(100).default('cordial'),
  language: z.string().max(60).default('português do Brasil'),
  objective: z.string().max(1000).default(''),
  instructions: z.string().max(8000).default(''),
  restrictions: z.string().max(3000).default(''),
  maxReplies: z.number().int().min(1).max(200).default(20),
  replyDelaySeconds: z.number().int().min(0).max(60).default(4),
  hoursMode: z.enum(['always', 'inside', 'outside']).default('always'),
  businessHours: hoursSchema.nullable().default(null),
  knowledgeBaseIds: z.array(z.string().uuid()).max(10).default([]),
  handoff: handoffSchema.prefault({}),
  autoStart: z.boolean().default(false),
  connectionIds: z.array(z.string().uuid()).default([]),
});

const agentDto = (r: any) => ({
  id: r.id, name: r.name, description: r.description, active: r.active, providerId: r.provider_id, providerName: r.provider_name ?? null,
  model: r.model, temperature: Number(r.temperature), maxOutputTokens: r.max_output_tokens, personality: r.personality, tone: r.tone,
  language: r.language, objective: r.objective, instructions: r.instructions, restrictions: r.restrictions, maxReplies: r.max_replies,
  replyDelaySeconds: r.reply_delay_seconds, hoursMode: r.hours_mode, businessHours: r.business_hours, knowledgeBaseIds: r.knowledge_base_ids,
  handoff: r.handoff, autoStart: r.auto_start, connectionIds: r.connection_ids, activeConversations: r.active_conversations ?? 0,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

/** Referências do agente precisam ser da própria empresa (RLS já filtra; aqui a mensagem fica clara). */
async function checkAgentRefs(db: Db, b: z.infer<typeof agentSchema>): Promise<void> {
  if (b.providerId && !(await db.query('SELECT 1 FROM ai_providers WHERE id = $1', [b.providerId])).rowCount) throw badRequest('Provedor de IA não encontrado.');
  if (b.knowledgeBaseIds.length) {
    const n = (await db.query('SELECT count(*)::int AS n FROM ai_knowledge_bases WHERE id = ANY($1::uuid[])', [b.knowledgeBaseIds])).rows[0].n;
    if (n !== new Set(b.knowledgeBaseIds).size) throw badRequest('Uma base de conhecimento escolhida não existe.');
  }
  if (b.handoff.departmentId && !(await db.query('SELECT 1 FROM departments WHERE id = $1', [b.handoff.departmentId])).rowCount) throw badRequest('Departamento de transferência não encontrado.');
  if (b.handoff.userId && !(await db.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND status = 'active'`, [b.handoff.userId])).rowCount) throw badRequest('Atendente de transferência não encontrado.');
  if (b.connectionIds.length) {
    const n = (await db.query('SELECT count(*)::int AS n FROM wa_connections WHERE id = ANY($1::uuid[])', [b.connectionIds])).rows[0].n;
    if (n !== new Set(b.connectionIds).size) throw badRequest('Um número de WhatsApp escolhido não existe.');
  }
  if (b.hoursMode !== 'always' && !b.businessHours) throw badRequest('Defina o horário de funcionamento do agente.');
}

const agentParams = (b: z.infer<typeof agentSchema>) => [
  b.name, b.description, b.active, b.providerId, b.model, b.temperature, b.maxOutputTokens, b.personality, b.tone, b.language, b.objective,
  b.instructions, b.restrictions, b.maxReplies, b.replyDelaySeconds, b.hoursMode, b.businessHours ? JSON.stringify(b.businessHours) : null,
  b.knowledgeBaseIds, JSON.stringify(b.handoff), b.autoStart, b.connectionIds,
];

async function saveDocument(db: Db, tenantId: string, userId: string, kbId: string, doc: { kind: string; title: string; source: string | null; content: string }) {
  if (!(await db.query('SELECT 1 FROM ai_knowledge_bases WHERE id = $1', [kbId])).rowCount) throw notFound('Base de conhecimento não encontrada.');
  const content = doc.content.replace(/\u0000/g, '').trim();
  if (!content) throw badRequest('Não encontramos texto neste conteúdo.');
  if (content.length > MAX_DOC_CHARS) throw badRequest(`Conteúdo grande demais (máximo ${MAX_DOC_CHARS.toLocaleString('pt-BR')} caracteres). Divida em partes.`);
  const count = (await db.query('SELECT count(*)::int AS n FROM ai_documents WHERE kb_id = $1', [kbId])).rows[0].n;
  if (count >= 500) throw badRequest('Esta base já tem 500 documentos (máximo).');
  const d = (await db.query(
    `INSERT INTO ai_documents (tenant_id, kb_id, kind, title, source, content, chars, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [tenantId, kbId, doc.kind, doc.title.slice(0, 200), doc.source, content, content.length, userId],
  )).rows[0];
  const chunks = await indexDocument(db, tenantId, d.id, kbId, content);
  return { id: d.id as string, chunks, chars: content.length };
}

export async function aiRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- catálogo de provedores
  app.get('/api/ai/catalog', { preHandler: requireTenant('ai.manage') }, async () => ({
    providers: Object.entries(PROVIDER_PRESETS)
      .filter(([k]) => k !== 'mock' || config.aiMockAllowed)
      .map(([type, p]) => ({ type, label: p.label, defaultModel: p.defaultModel, models: p.models, baseUrl: p.baseUrl ?? null, needsKey: p.needsKey })),
  }));

  // ---------------------------------------------------------------- provedores (chave da empresa)
  app.get('/api/ai/providers', guard, async req => tdb(req, async db => ({
    providers: (await db.query('SELECT * FROM ai_providers ORDER BY created_at')).rows.map(providerDto),
  })));

  const providerBody = z.object({
    name: z.string().trim().min(2).max(80),
    type: z.enum(providerTypes),
    baseUrl: z.string().trim().max(300).nullable().default(null),
    apiKey: z.string().trim().max(400).optional(),     // ausente = mantém a atual
    defaultModel: z.string().trim().max(120).default(''),
  });

  async function validateProvider(b: z.infer<typeof providerBody>) {
    if (b.type === 'mock' && !config.aiMockAllowed) throw badRequest('O provedor de teste não pode ser usado em produção.');
    if (b.type === 'openai_compat') {
      if (!b.baseUrl) throw badRequest('Informe o endereço da API (ex.: https://api.groq.com/openai/v1).');
      await assertPublicUrl(b.baseUrl);
    } else b.baseUrl = null;
  }

  app.post('/api/ai/providers', guard, async (req, res) => {
    const b = parse(providerBody, req.body);
    await validateProvider(b);
    if (PROVIDER_PRESETS[b.type].needsKey && !b.apiKey) throw badRequest('Informe a chave de API.');
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const id = randomUUID();
      await db.query(
        `INSERT INTO ai_providers (id, tenant_id, name, type, base_url, api_key_enc, key_hint, default_model) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, auth.tenantId, b.name, b.type, b.baseUrl, b.apiKey ? encryptSecret(b.apiKey, providerAad(auth.tenantId, id)) : null,
          b.apiKey ? `…${b.apiKey.slice(-4)}` : null, b.defaultModel || PROVIDER_PRESETS[b.type].defaultModel],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.provider_created', targetType: 'ai_provider', targetId: id, ...clientInfo(req), metadata: { type: b.type } });
      return { id };
    });
    return res.code(201).send(out);
  });

  app.put('/api/ai/providers/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(providerBody, req.body);
    await validateProvider(b);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const cur = (await db.query('SELECT * FROM ai_providers WHERE id = $1', [id])).rows[0];
      if (!cur) throw notFound('Provedor não encontrado.');
      if (cur.type !== b.type && PROVIDER_PRESETS[b.type].needsKey && !b.apiKey) throw badRequest('Ao trocar o tipo, informe a nova chave.');
      const keyChange = b.apiKey !== undefined;
      await db.query(
        `UPDATE ai_providers SET name = $2, type = $3, base_url = $4, default_model = $5,
                api_key_enc = CASE WHEN $6 THEN $7 ELSE api_key_enc END, key_hint = CASE WHEN $6 THEN $8 ELSE key_hint END WHERE id = $1`,
        [id, b.name, b.type, b.baseUrl, b.defaultModel || PROVIDER_PRESETS[b.type].defaultModel, keyChange,
          b.apiKey ? encryptSecret(b.apiKey, providerAad(auth.tenantId, id)) : null, b.apiKey ? `…${b.apiKey.slice(-4)}` : null],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.provider_updated', targetType: 'ai_provider', targetId: id, ...clientInfo(req), metadata: { keyChanged: keyChange } });
      return { ok: true };
    });
  });

  app.delete('/api/ai/providers/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query('DELETE FROM ai_providers WHERE id = $1 RETURNING id', [id]);
      if (!r.rowCount) throw notFound('Provedor não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.provider_deleted', targetType: 'ai_provider', targetId: id, ...clientInfo(req) });
      return { ok: true };
    });
  });

  // Teste de conexão: pergunta curta ao provedor com a chave salva.
  app.post('/api/ai/providers/:id/test', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const cfg = await tdb(req, db => loadProvider(db, auth.tenantId, id));
    if (!cfg) throw notFound('Provedor não encontrado.');
    const started = Date.now();
    try {
      const r = await chat(cfg, {
        system: 'Responda somente com JSON {"reply": "...", "action": "none", "reason": ""}.', model: cfg.defaultModel, temperature: 0, maxTokens: 100,
        messages: [{ role: 'user', content: 'Diga "ok" para testar a conexão.' }],
        schema: { type: 'object', properties: { reply: { type: 'string' }, action: { type: 'string' }, reason: { type: 'string' } }, required: ['reply', 'action', 'reason'], additionalProperties: false },
      });
      await tdb(req, db => logUsage(db, { tenantId: auth.tenantId, agentId: null, conversationId: null, providerType: cfg.type, model: r.model, kind: 'test', inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: Date.now() - started, status: 'ok' }));
      return { ok: true, model: r.model, latencyMs: Date.now() - started };
    } catch (err) {
      const msg = err instanceof ProviderError ? err.message : `Falha: ${(err as Error).message}`;
      return { ok: false, error: msg };
    }
  });

  // ---------------------------------------------------------------- base de conhecimento
  app.get('/api/ai/knowledge-bases', guard, async req => tdb(req, async db => ({
    knowledgeBases: (await db.query(
      `SELECT k.*, (SELECT count(*)::int FROM ai_documents d WHERE d.kb_id = k.id) AS documents,
              (SELECT COALESCE(sum(chars), 0)::int FROM ai_documents d WHERE d.kb_id = k.id) AS chars
         FROM ai_knowledge_bases k ORDER BY k.name`,
    )).rows.map(r => ({ id: r.id, name: r.name, description: r.description, documents: r.documents, chars: r.chars, updatedAt: r.updated_at })),
  })));

  const kbBody = z.object({ name: z.string().trim().min(2).max(80), description: z.string().trim().max(300).default('') });
  app.post('/api/ai/knowledge-bases', guard, async (req, res) => {
    const b = parse(kbBody, req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      if ((await db.query('SELECT count(*)::int AS n FROM ai_knowledge_bases')).rows[0].n >= 50) throw badRequest('Máximo de 50 bases de conhecimento.');
      return (await db.query('INSERT INTO ai_knowledge_bases (tenant_id, name, description) VALUES ($1,$2,$3) RETURNING id', [auth.tenantId, b.name, b.description])).rows[0];
    });
    return res.code(201).send(out);
  });
  app.put('/api/ai/knowledge-bases/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(kbBody, req.body);
    return tdb(req, async db => {
      const r = await db.query('UPDATE ai_knowledge_bases SET name = $2, description = $3 WHERE id = $1', [id, b.name, b.description]);
      if (!r.rowCount) throw notFound('Base não encontrada.');
      return { ok: true };
    });
  });
  app.delete('/api/ai/knowledge-bases/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const r = await db.query('DELETE FROM ai_knowledge_bases WHERE id = $1 RETURNING name', [id]);
      if (!r.rowCount) throw notFound('Base não encontrada.');
      await db.query('UPDATE ai_agents SET knowledge_base_ids = array_remove(knowledge_base_ids, $1::uuid)', [id]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.kb_deleted', targetType: 'ai_knowledge_base', targetId: id, ...clientInfo(req), metadata: { name: r.rows[0].name } });
      return { ok: true };
    });
  });

  app.get('/api/ai/knowledge-bases/:id/documents', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM ai_knowledge_bases WHERE id = $1', [id])).rowCount) throw notFound('Base de conhecimento não encontrada.');   // F-13
      return ({
      documents: (await db.query(
        `SELECT d.id, d.kind, d.title, d.source, d.chars, d.status, d.error, d.created_at, d.updated_at,
                (SELECT count(*)::int FROM ai_chunks c WHERE c.document_id = d.id) AS chunks
           FROM ai_documents d WHERE d.kb_id = $1 ORDER BY d.created_at DESC`, [id],
      )).rows.map(r => ({ id: r.id, kind: r.kind, title: r.title, source: r.source, chars: r.chars, chunks: r.chunks, status: r.status, error: r.error, createdAt: r.created_at, updatedAt: r.updated_at })),
      });
    });
  });

  app.get('/api/ai/documents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const d = (await db.query('SELECT id, kb_id, kind, title, source, content FROM ai_documents WHERE id = $1', [id])).rows[0];
      if (!d) throw notFound('Documento não encontrado.');
      return { id: d.id, kbId: d.kb_id, kind: d.kind, title: d.title, source: d.source, content: d.content };
    });
  });

  const docBody = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('text'), title: z.string().trim().min(1).max(200), content: z.string().min(1).max(MAX_DOC_CHARS) }),
    z.object({ kind: z.literal('qa'), items: z.array(z.object({ question: z.string().trim().min(1).max(1000), answer: z.string().trim().min(1).max(5000) })).min(1).max(300), title: z.string().trim().max(200).default('Perguntas e respostas') }),
    z.object({ kind: z.literal('url'), url: z.string().trim().url().max(500) }),
  ]);
  app.post('/api/ai/knowledge-bases/:id/documents', guard, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const b = parse(docBody, req.body);
    const auth = tenantAuth(req);
    let doc: { kind: string; title: string; source: string | null; content: string };
    if (b.kind === 'text') doc = { kind: 'text', title: b.title, source: null, content: b.content };
    else if (b.kind === 'qa') doc = { kind: 'qa', title: b.title, source: null, content: b.items.map(i => `Pergunta: ${i.question}\nResposta: ${i.answer}`).join('\n\n') };
    else {
      const page = await fetchPublicText(b.url);
      const isHtml = /html/.test(page.contentType);
      doc = { kind: 'url', title: (isHtml && titleFromHtml(page.text)) || page.finalUrl, source: page.finalUrl, content: isHtml ? htmlToText(page.text) : page.text };
    }
    const out = await tdb(req, db => saveDocument(db, auth.tenantId, auth.userId, id, doc));
    return res.code(201).send(out);
  });

  app.post('/api/ai/knowledge-bases/:id/upload', { ...guard, bodyLimit: 11 * 1024 * 1024 }, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const file = await req.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
    if (!file) throw badRequest('Envie o arquivo.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw badRequest('O arquivo pode ter no máximo 10 MB.');
    const auth = tenantAuth(req);
    let text: string;
    try { text = await extractFileText(buf, file.mimetype.split(';')[0].toLowerCase(), file.filename); } catch (err) {
      if (err instanceof AppError) throw err;
      throw badRequest(`Não foi possível ler o arquivo: ${(err as Error).message}`);
    }
    const out = await tdb(req, db => saveDocument(db, auth.tenantId, auth.userId, id, { kind: 'file', title: file.filename.replace(/\.[^.]+$/, ''), source: file.filename, content: text }));
    return res.code(201).send(out);
  });

  app.put('/api/ai/documents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ title: z.string().trim().min(1).max(200), content: z.string().min(1).max(MAX_DOC_CHARS) }), req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const d = (await db.query('UPDATE ai_documents SET title = $2, content = $3, chars = $4 WHERE id = $1 RETURNING kb_id', [id, b.title, b.content.trim(), b.content.trim().length])).rows[0];
      if (!d) throw notFound('Documento não encontrado.');
      return { ok: true, chunks: await indexDocument(db, auth.tenantId, id, d.kb_id, b.content) };
    });
  });

  app.delete('/api/ai/documents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const r = await db.query('DELETE FROM ai_documents WHERE id = $1', [id]);
      if (!r.rowCount) throw notFound('Documento não encontrado.');
      return { ok: true };
    });
  });

  // Testar a busca: mostra quais trechos o agente receberia para esta pergunta.
  app.get('/api/ai/knowledge-bases/:id/search', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(500) }), req.query);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      // F-13: base de outra empresa (ou inexistente) = 404, não lista vazia.
      if (!(await db.query('SELECT 1 FROM ai_knowledge_bases WHERE id = $1', [id])).rowCount) throw notFound('Base de conhecimento não encontrada.');
      return { results: await searchKnowledge(db, auth.tenantId, [id], q, 8, 12000) };
    });
  });

  // ---------------------------------------------------------------- agentes
  const AGENT_SELECT = `SELECT a.*, p.name AS provider_name,
      (SELECT count(*)::int FROM conversations c WHERE c.ai_agent_id = a.id AND c.status = 'open' AND c.handler = 'bot') AS active_conversations
      FROM ai_agents a LEFT JOIN ai_providers p ON p.id = a.provider_id`;

  app.get('/api/ai/agents', guard, async req => tdb(req, async db => ({
    agents: (await db.query(`${AGENT_SELECT} ORDER BY a.name`)).rows.map(agentDto),
  })));

  // Lista curta para escolher agente (chatbots, "passar para IA" no atendimento).
  app.get('/api/ai/agents/options', { preHandler: requireTenant('conversations.view') }, async req => {
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const plan = await effectivePlan(db, auth.tenantId);
      if (!plan?.features.ai) return { agents: [], enabled: false };
      return { enabled: true, agents: (await db.query('SELECT id, name, active FROM ai_agents ORDER BY name')).rows };
    });
  });

  app.get('/api/ai/agents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const r = (await db.query(`${AGENT_SELECT} WHERE a.id = $1`, [id])).rows[0];
      if (!r) throw notFound('Agente não encontrado.');
      return agentDto(r);
    });
  });

  app.post('/api/ai/agents', guard, async (req, res) => {
    const b = parse(agentSchema, req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      await assertLimit(db, auth.tenantId, 'ai_agents');
      await checkAgentRefs(db, b);
      const r = (await db.query(
        `INSERT INTO ai_agents (tenant_id, name, description, active, provider_id, model, temperature, max_output_tokens, personality, tone, language, objective,
                                instructions, restrictions, max_replies, reply_delay_seconds, hours_mode, business_hours, knowledge_base_ids, handoff, auto_start, connection_ids, created_by)
         VALUES ($22,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$23) RETURNING id`,
        [...agentParams(b), auth.tenantId, auth.userId],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.agent_created', targetType: 'ai_agent', targetId: r.id, ...clientInfo(req), metadata: { name: b.name } });
      return { id: r.id };
    });
    return res.code(201).send(out);
  });

  app.put('/api/ai/agents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(agentSchema, req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      await checkAgentRefs(db, b);
      const r = await db.query(
        `UPDATE ai_agents SET name = $1, description = $2, active = $3, provider_id = $4, model = $5, temperature = $6, max_output_tokens = $7, personality = $8,
                tone = $9, language = $10, objective = $11, instructions = $12, restrictions = $13, max_replies = $14, reply_delay_seconds = $15, hours_mode = $16,
                business_hours = $17, knowledge_base_ids = $18, handoff = $19, auto_start = $20, connection_ids = $21
          WHERE id = $22`, [...agentParams(b), id],
      );
      if (!r.rowCount) throw notFound('Agente não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.agent_updated', targetType: 'ai_agent', targetId: id, ...clientInfo(req) });
      return { ok: true };
    });
  });

  app.delete('/api/ai/agents/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      // Conversas com este agente voltam para a fila das pessoas.
      await db.query(`UPDATE conversations SET handler = 'waiting', waiting_since = COALESCE(waiting_since, now()) WHERE ai_agent_id = $1 AND status = 'open' AND handler = 'bot'`, [id]);
      const r = await db.query('DELETE FROM ai_agents WHERE id = $1 RETURNING name', [id]);
      if (!r.rowCount) throw notFound('Agente não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'ai.agent_deleted', targetType: 'ai_agent', targetId: id, ...clientInfo(req), metadata: { name: r.rows[0].name } });
      return { ok: true };
    });
  });

  // Testar o agente: conversa de teste (não envia nada ao WhatsApp; conta tokens).
  app.post('/api/ai/agents/:id/test', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({
      messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(4000) })).min(1).max(40),
      draft: agentSchema.optional(),   // testar alterações antes de salvar
    }), req.body);
    if (b.messages.at(-1)!.role !== 'user') throw badRequest('A última mensagem precisa ser do cliente.');
    const auth = tenantAuth(req);
    const setup = await tdb(req, async db => {
      const allowed = await aiAllowed(db, auth.tenantId);
      if (!allowed.ok) throw badRequest(`IA indisponível: ${allowed.reason}.`);
      const row = (await db.query('SELECT * FROM ai_agents WHERE id = $1', [id])).rows[0] as AgentRow | undefined;
      if (!row) throw notFound('Agente não encontrado.');
      const agent: AgentRow = b.draft ? {
        ...row, name: b.draft.name, description: b.draft.description, provider_id: b.draft.providerId, model: b.draft.model, temperature: b.draft.temperature,
        max_output_tokens: b.draft.maxOutputTokens, personality: b.draft.personality, tone: b.draft.tone, language: b.draft.language, objective: b.draft.objective,
        instructions: b.draft.instructions, restrictions: b.draft.restrictions, knowledge_base_ids: b.draft.knowledgeBaseIds, handoff: b.draft.handoff,
      } : row;
      if (b.draft) await checkAgentRefs(db, b.draft);
      const provider = await loadProvider(db, auth.tenantId, agent.provider_id);
      if (!provider) throw badRequest('Escolha um provedor de IA para o agente.');
      return { agent, provider };
    });
    const lastUser = b.messages.filter(m => m.role === 'user').slice(-2).map(m => m.content).join('\n');
    try {
      const g = await tdb(req, db => generate(db, auth.tenantId, setup.agent, setup.provider, b.messages, lastUser, 'Cliente Teste'));
      await tdb(req, db => logUsage(db, { tenantId: auth.tenantId, agentId: id, conversationId: null, providerType: setup.provider.type, model: g.model, kind: 'test', inputTokens: g.inputTokens, outputTokens: g.outputTokens, latencyMs: g.latencyMs, status: 'ok', action: g.refused ? 'refused' : g.reply.action }));
      return { ...g.reply, refused: g.refused, model: g.model, latencyMs: g.latencyMs, usage: { input: g.inputTokens, output: g.outputTokens }, sources: g.snippets.map(s => ({ title: s.title, excerpt: s.content.slice(0, 240) })) };
    } catch (err) {
      await tdb(req, db => logUsage(db, { tenantId: auth.tenantId, agentId: id, conversationId: null, providerType: setup.provider.type, model: setup.agent.model || setup.provider.defaultModel, kind: 'test', status: 'error', error: (err as Error).message }));
      if (err instanceof ProviderError) throw badRequest(err.message);
      throw err;
    }
  });

  // ---------------------------------------------------------------- consumo
  app.get('/api/ai/usage', guard, async req => {
    const { days } = parse(z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }), req.query);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const plan = await effectivePlan(db, auth.tenantId);
      const month = (await usageOf(db, auth.tenantId, 'ai_tokens_month')) ?? 0;
      const byDay = (await db.query(
        `SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM-DD') AS day,
                sum(input_tokens)::int AS input, sum(output_tokens)::int AS output, count(*)::int AS calls,
                count(*) FILTER (WHERE status = 'error')::int AS errors
           FROM ai_usage WHERE created_at >= now() - make_interval(days => $1) GROUP BY 1 ORDER BY 1`, [days],
      )).rows;
      const byAgent = (await db.query(
        `SELECT u.agent_id, a.name, sum(u.input_tokens + u.output_tokens)::int AS tokens, count(*)::int AS calls,
                count(*) FILTER (WHERE u.kind = 'reply' AND u.status = 'ok')::int AS replies,
                count(*) FILTER (WHERE u.action = 'transfer')::int AS transfers,
                count(*) FILTER (WHERE u.status = 'error')::int AS errors,
                round(avg(u.latency_ms) FILTER (WHERE u.status = 'ok'))::int AS avg_latency_ms
           FROM ai_usage u LEFT JOIN ai_agents a ON a.id = u.agent_id
          WHERE u.created_at >= now() - make_interval(days => $1) GROUP BY 1, 2 ORDER BY tokens DESC`, [days],
      )).rows.map(r => ({ agentId: r.agent_id, name: r.name ?? (r.agent_id ? 'Agente removido' : 'Testes de provedor'), tokens: r.tokens, calls: r.calls, replies: r.replies, transfers: r.transfers, errors: r.errors, avgLatencyMs: r.avg_latency_ms }));
      const recentErrors = (await db.query(
        `SELECT u.created_at, u.error, a.name FROM ai_usage u LEFT JOIN ai_agents a ON a.id = u.agent_id WHERE u.status = 'error' ORDER BY u.created_at DESC LIMIT 10`,
      )).rows.map(r => ({ at: r.created_at, error: r.error, agent: r.name }));
      return { monthTokens: month, monthLimit: plan?.limits.ai_tokens_month ?? null, byDay, byAgent, recentErrors };
    });
  });

  // ---------------------------------------------------------------- atendimento: passar conversa para a IA
  app.post('/api/conversations/:id/ai', { preHandler: requireTenant('conversations.view', 'conversations.reply') }, async req => {
    const { id } = parse(idParam, req.params);
    const { agentId } = parse(z.object({ agentId: z.string().uuid() }), req.body);
    const auth = tenantAuth(req);
    const after: AfterCommit = [];
    await tdb(req, async db => {
      const allowed = await aiAllowed(db, auth.tenantId);
      if (!allowed.ok) throw badRequest(`IA indisponível: ${allowed.reason}.`);
      const conv = (await db.query('SELECT * FROM conversations WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!conv) throw notFound('Conversa não encontrada.');
      if (conv.status !== 'open') throw badRequest('Só conversas abertas podem ir para a IA.');
      if (conv.assigned_user_id && conv.assigned_user_id !== auth.userId && !auth.permissions.has('conversations.transfer')) throw badRequest('Esta conversa está com outro atendente.');
      const lastIn = (await db.query(`SELECT direction FROM messages WHERE conversation_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`, [id])).rows[0];
      await startAi(db, auth.tenantId, conv, agentId, auth.userId, after, { trigger: 'manual', respond: lastIn?.direction === 'in' });
    });
    await runAfterCommit(after);
    return { ok: true };
  });
}
