import { emitWebhook } from './webhooks.js';
import { renderTemplate } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { mediaUrl } from '../lib/signed-url.js';
import { openConversation } from '../wa/ingest.js';
import { queueSystemMessage, templateValues, type AfterCommit } from './attendance.js';

// ============================================================ contatos

export const CONTACT_SELECT = `
  SELECT ct.*, u.name AS owner_name, d.name AS department_name,
         COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) ORDER BY t.name)
                     FROM contact_tags x JOIN tags t ON t.id = x.tag_id WHERE x.contact_id = ct.id), '[]') AS tags,
         (SELECT count(*)::int FROM deals dl WHERE dl.contact_id = ct.id AND dl.status = 'open') AS open_deals
    FROM contacts ct
    LEFT JOIN users u ON u.id = ct.owner_user_id
    LEFT JOIN departments d ON d.id = ct.department_id`;

export function contactDto(r: any) {
  return {
    id: r.id,
    name: r.name || r.push_name || (r.phone ? `+${r.phone}` : 'Contato sem número'),
    firstName: r.name, lastName: r.last_name, pushName: r.push_name,
    phone: r.phone, email: r.email, company: r.company, city: r.city, state: r.state,
    source: r.source, observations: r.observations,
    owner: r.owner_user_id ? { id: r.owner_user_id, name: r.owner_name } : null,
    department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
    customFields: r.custom_fields ?? {}, tags: r.tags ?? [], openDeals: r.open_deals ?? 0,
    optOut: r.opt_out, avatarUrl: r.avatar_media_id ? mediaUrl(r.tenant_id, r.avatar_media_id) : null,
    lastInteractionAt: r.last_interaction_at, createdAt: r.created_at,
  };
}

export async function contactEvent(db: Db, tenantId: string, contactId: string, type: string, actorUserId: string | null, data: object = {}) {
  await db.query('INSERT INTO contact_events (tenant_id, contact_id, type, actor_user_id, data) VALUES ($1,$2,$3,$4,$5)',
    [tenantId, contactId, type, actorUserId, JSON.stringify(data)]);
  if (type === 'created') await emitWebhook(db, tenantId, 'contact.created', () => contactPayload(db, contactId));
}

/** Formato do contato enviado nos webhooks e na API pública. */
export async function contactPayload(db: Db, contactId: string) {
  const c = (await db.query(
    `SELECT c.id, c.name, c.push_name, c.last_name, c.phone, c.email, c.company, c.city, c.state, c.source, c.custom_fields, c.opt_out, c.owner_user_id, c.created_at,
            COALESCE((SELECT array_agg(t.name ORDER BY t.name) FROM contact_tags ct JOIN tags t ON t.id = ct.tag_id WHERE ct.contact_id = c.id), '{}') AS tags
       FROM contacts c WHERE c.id = $1`, [contactId],
  )).rows[0];
  if (!c) return null;
  return {
    contact: {
      id: c.id, name: c.name ?? c.push_name, lastName: c.last_name, whatsappName: c.push_name, phone: c.phone, email: c.email, company: c.company, city: c.city, state: c.state,
      source: c.source, customFields: c.custom_fields, tags: c.tags, optOut: c.opt_out, ownerUserId: c.owner_user_id, createdAt: c.created_at,
    },
  };
}

/** Valida e converte campos personalizados conforme o tipo definido pela empresa. */
export async function cleanCustomFields(db: Db, entity: 'contact' | 'deal', input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const defs = (await db.query('SELECT key, label, type, options FROM custom_fields WHERE entity = $1', [entity])).rows;
  const byKey = new Map(defs.map(d => [d.key, d]));
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    const def = byKey.get(key);
    if (!def) throw badRequest(`Campo personalizado desconhecido: ${key}`);
    if (raw === null || raw === '' || raw === undefined) { out[key] = null; continue; }
    const v = String(raw).trim();
    if (def.type === 'number' || def.type === 'currency') {
      const n = Number(v.replace(/\./g, '').replace(',', '.'));
      if (!Number.isFinite(n)) throw badRequest(`${def.label}: número inválido.`);
      out[key] = n;
    } else if (def.type === 'date') {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) ?? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(v);
      if (!m) throw badRequest(`${def.label}: use a data no formato DD/MM/AAAA.`);
      out[key] = m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[2]}-${m[1]}`;
    } else if (def.type === 'boolean') {
      out[key] = ['true', '1', 'sim', 's', 'yes'].includes(v.toLowerCase());
    } else if (def.type === 'select') {
      if (!(def.options as string[]).includes(v)) throw badRequest(`${def.label}: opção inválida.`);
      out[key] = v;
    } else out[key] = v.slice(0, 1000);
  }
  return out;
}

export async function setContactTags(db: Db, tenantId: string, contactId: string, add: string[], remove: string[], actorUserId: string | null): Promise<void> {
  if (add.length) {
    const valid = (await db.query('SELECT id, name FROM tags WHERE id = ANY($1)', [add])).rows;
    if (valid.length !== new Set(add).size) throw badRequest('Etiqueta inválida.');
    for (const t of valid) {
      const r = await db.query('INSERT INTO contact_tags (contact_id, tag_id, tenant_id, added_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING', [contactId, t.id, tenantId, actorUserId]);
      if (r.rowCount) await contactEvent(db, tenantId, contactId, 'tag_added', actorUserId, { tagId: t.id, tag: t.name });
    }
  }
  if (remove.length) {
    const r = await db.query('DELETE FROM contact_tags x USING tags t WHERE t.id = x.tag_id AND x.contact_id = $1 AND x.tag_id = ANY($2) RETURNING t.id, t.name', [contactId, remove]);
    for (const t of r.rows) await contactEvent(db, tenantId, contactId, 'tag_removed', actorUserId, { tagId: t.id, tag: t.name });
  }
}

/**
 * Mescla o contato `mergeId` dentro de `keepId`: conversas, notas, oportunidades e
 * etiquetas passam para o que fica; campos vazios são completados; o outro é apagado.
 */
export async function mergeContacts(db: Db, tenantId: string, keepId: string, mergeId: string, actorUserId: string): Promise<void> {
  if (keepId === mergeId) throw badRequest('Escolha dois contatos diferentes.');
  const rows = (await db.query('SELECT * FROM contacts WHERE id = ANY($1) FOR UPDATE', [[keepId, mergeId]])).rows;
  const keep = rows.find(r => r.id === keepId);
  const merge = rows.find(r => r.id === mergeId);
  if (!keep || !merge) throw notFound('Contato não encontrado.');
  if (keep.phone && merge.phone && keep.phone !== merge.phone) {
    throw badRequest('Os dois contatos têm telefones diferentes. Mesclar juntaria duas pessoas distintas.');
  }
  // Se os dois têm conversa aberta no mesmo número, a do contato mesclado é finalizada.
  await db.query(
    `UPDATE conversations c SET status = 'closed', closed_at = now() WHERE c.contact_id = $2 AND c.status = 'open'
       AND EXISTS (SELECT 1 FROM conversations o WHERE o.contact_id = $1 AND o.status = 'open' AND o.connection_id = c.connection_id)`,
    [keepId, mergeId],
  );
  await db.query('UPDATE conversations SET contact_id = $1 WHERE contact_id = $2', [keepId, mergeId]);
  await db.query('UPDATE conversation_notes SET contact_id = $1 WHERE contact_id = $2', [keepId, mergeId]);
  await db.query('UPDATE deals SET contact_id = $1 WHERE contact_id = $2', [keepId, mergeId]);
  await db.query(
    `INSERT INTO contact_tags (contact_id, tag_id, tenant_id, added_by) SELECT $1, tag_id, tenant_id, added_by FROM contact_tags WHERE contact_id = $2 ON CONFLICT DO NOTHING`,
    [keepId, mergeId],
  );
  const fill = (a: unknown, b: unknown) => (a === null || a === undefined || a === '' ? b : a);
  const merged = {
    name: fill(keep.name, merge.name), last_name: fill(keep.last_name, merge.last_name), push_name: fill(keep.push_name, merge.push_name),
    email: fill(keep.email, merge.email), company: fill(keep.company, merge.company), city: fill(keep.city, merge.city),
    state: fill(keep.state, merge.state), lid: fill(keep.lid, merge.lid), owner_user_id: fill(keep.owner_user_id, merge.owner_user_id),
    observations: [keep.observations, merge.observations].filter(Boolean).join('\n\n') || null,
    custom_fields: { ...merge.custom_fields, ...keep.custom_fields },
    last_interaction_at: [keep.last_interaction_at, merge.last_interaction_at].filter(Boolean).sort().pop() ?? null,
  };
  // O apagado sai antes de gravar phone/lid no que fica (índices únicos).
  await db.query('DELETE FROM contacts WHERE id = $1', [mergeId]);
  await db.query(
    `UPDATE contacts SET name = $2, last_name = $3, push_name = $4, email = $5, company = $6, city = $7, state = $8,
            phone = COALESCE(phone, $9), lid = $10, owner_user_id = $11, observations = $12, custom_fields = $13, last_interaction_at = $14
      WHERE id = $1`,
    [keepId, merged.name, merged.last_name, merged.push_name, merged.email, merged.company, merged.city, merged.state,
      merge.phone, merged.lid, merged.owner_user_id, merged.observations, JSON.stringify(merged.custom_fields), merged.last_interaction_at],
  );
  await contactEvent(db, tenantId, keepId, 'merged', actorUserId, { mergedName: merge.name || merge.push_name, mergedPhone: merge.phone });
}

// ============================================================ pipelines

export const DEFAULT_STAGES: { name: string; kind: 'open' | 'won' | 'lost'; color: string }[] = [
  { name: 'Novo lead', kind: 'open', color: '#64748b' },
  { name: 'Primeiro contato', kind: 'open', color: '#0ea5e9' },
  { name: 'Interessado', kind: 'open', color: '#6366f1' },
  { name: 'Negociação', kind: 'open', color: '#8b5cf6' },
  { name: 'Aguardando pagamento', kind: 'open', color: '#f59e0b' },
  { name: 'Venda realizada', kind: 'won', color: '#10b981' },
  { name: 'Pós-venda', kind: 'won', color: '#14b8a6' },
  { name: 'Perdido', kind: 'lost', color: '#ef4444' },
];

/** Empresa sem pipeline ganha o pipeline de vendas padrão (editável). */
export async function ensureDefaultPipeline(db: Db, tenantId: string): Promise<void> {
  if ((await db.query('SELECT 1 FROM pipelines LIMIT 1')).rowCount) return;
  const p = (await db.query(`INSERT INTO pipelines (tenant_id, name) VALUES ($1, 'Vendas') ON CONFLICT DO NOTHING RETURNING id`, [tenantId])).rows[0];
  if (!p) return;
  for (const [i, s] of DEFAULT_STAGES.entries()) {
    await db.query('INSERT INTO pipeline_stages (tenant_id, pipeline_id, name, kind, color, sort_order) VALUES ($1,$2,$3,$4,$5,$6)', [tenantId, p.id, s.name, s.kind, s.color, i]);
  }
}

export async function dealEvent(db: Db, tenantId: string, dealId: string, type: string, actorUserId: string | null, data: object = {}) {
  await db.query('INSERT INTO deal_events (tenant_id, deal_id, type, actor_user_id, data) VALUES ($1,$2,$3,$4,$5)',
    [tenantId, dealId, type, actorUserId, JSON.stringify(data)]);
  const event = type === 'created' ? 'deal.created' : type === 'stage_changed' ? 'deal.stage_changed' : null;
  if (event) await emitWebhook(db, tenantId, event, async () => ({ ...(await dealPayload(db, dealId)), details: data }));
}

/** Formato da oportunidade enviado nos webhooks e na API pública. */
export async function dealPayload(db: Db, dealId: string) {
  const d = (await db.query(
    `SELECT d.id, d.title, d.value_cents, d.status, d.product, d.pipeline_id, p.name AS pipeline_name, d.stage_id, s.name AS stage_name, d.contact_id,
            COALESCE(c.name, c.push_name) AS contact_name, c.phone, d.owner_user_id, d.created_at, d.closed_at
       FROM deals d JOIN pipelines p ON p.id = d.pipeline_id JOIN pipeline_stages s ON s.id = d.stage_id JOIN contacts c ON c.id = d.contact_id WHERE d.id = $1`, [dealId],
  )).rows[0];
  if (!d) return null;
  return {
    deal: {
      id: d.id, title: d.title, value: Number(d.value_cents) / 100, status: d.status, product: d.product,
      pipeline: { id: d.pipeline_id, name: d.pipeline_name }, stage: { id: d.stage_id, name: d.stage_name }, ownerUserId: d.owner_user_id,
      createdAt: d.created_at, closedAt: d.closed_at,
    },
    contact: { id: d.contact_id, name: d.contact_name, phone: d.phone },
  };
}

/**
 * Automação da etapa: ao entrar, aplica etiquetas e (opcional) envia mensagem ao
 * cliente pela conversa dele (abre uma se a última estiver finalizada).
 */
export async function applyStageAutomation(db: Db, tenantId: string, deal: { id: string; contact_id: string }, stage: { name: string; automation: any }, actorUserId: string | null, after: AfterCommit): Promise<void> {
  const a = stage.automation ?? {};
  const add: string[] = Array.isArray(a.addTagIds) ? a.addTagIds : [];
  const remove: string[] = Array.isArray(a.removeTagIds) ? a.removeTagIds : [];
  if (add.length || remove.length) {
    const existing = (await db.query('SELECT id FROM tags WHERE id = ANY($1)', [[...add, ...remove]])).rows.map(r => r.id);
    await setContactTags(db, tenantId, deal.contact_id, add.filter(t => existing.includes(t)), remove.filter(t => existing.includes(t)), actorUserId);
  }
  if (typeof a.message === 'string' && a.message.trim()) {
    const last = (await db.query(
      `SELECT id, connection_id, status FROM conversations WHERE contact_id = $1 AND connection_id IS NOT NULL ORDER BY (status = 'open') DESC, last_message_at DESC NULLS LAST LIMIT 1`,
      [deal.contact_id],
    )).rows[0];
    if (!last) {
      await dealEvent(db, tenantId, deal.id, 'automation_skipped', null, { reason: 'Contato sem conversa de WhatsApp', stage: stage.name });
      return;
    }
    const conv = last.status === 'open' ? last : { id: (await openConversation(db, tenantId, last.connection_id, deal.contact_id)).id, connection_id: last.connection_id };
    await queueSystemMessage(db, tenantId, conv, renderTemplate(a.message, await templateValues(db, tenantId, conv.id, actorUserId)), after);
    await dealEvent(db, tenantId, deal.id, 'automation_message', null, { stage: stage.name });
  }
}

export const DEAL_SELECT = `
  SELECT dl.*, ct.name AS contact_name, ct.push_name, ct.phone, ct.avatar_media_id, u.name AS owner_name, d.name AS department_name,
         s.name AS stage_name, s.kind AS stage_kind,
         COALESCE((SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'color', t.color) ORDER BY t.name)
                     FROM deal_tags x JOIN tags t ON t.id = x.tag_id WHERE x.deal_id = dl.id), '[]') AS tags,
         (SELECT max(c.last_message_at) FROM conversations c WHERE c.contact_id = dl.contact_id) AS last_interaction_at
    FROM deals dl
    JOIN contacts ct ON ct.id = dl.contact_id
    JOIN pipeline_stages s ON s.id = dl.stage_id
    LEFT JOIN users u ON u.id = dl.owner_user_id
    LEFT JOIN departments d ON d.id = dl.department_id`;

export function dealDto(r: any) {
  return {
    id: r.id, pipelineId: r.pipeline_id, stageId: r.stage_id, stageName: r.stage_name, status: r.status,
    title: r.title, valueCents: Number(r.value_cents), product: r.product, notes: r.notes, customFields: r.custom_fields ?? {},
    contact: { id: r.contact_id, name: r.contact_name || r.push_name || (r.phone ? `+${r.phone}` : 'Contato'), phone: r.phone, avatarUrl: r.avatar_media_id ? mediaUrl(r.tenant_id, r.avatar_media_id) : null },
    owner: r.owner_user_id ? { id: r.owner_user_id, name: r.owner_name } : null,
    department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
    tags: r.tags ?? [], position: r.position, lostReason: r.lost_reason, closedAt: r.closed_at,
    lastInteractionAt: r.last_interaction_at, stageEnteredAt: r.stage_entered_at, createdAt: r.created_at,
  };
}
