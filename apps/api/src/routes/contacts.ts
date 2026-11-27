import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { emailSchema, hexColor } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { storage } from '../lib/storage.js';
import { normKey, parseCsv, toCsv } from '../lib/csv.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { CONTACT_SELECT, cleanCustomFields, contactDto, contactEvent, mergeContacts, setContactTags } from '../services/crm.js';
import { normalizePhone } from './conversations.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });
const MAX_IMPORT_ROWS = 20_000;

// ---------------------------------------------------------------- filtros da lista
const listQuery = z.object({
  q: z.string().trim().max(100).optional(),
  tagIds: z.string().optional(),                  // ids separados por vírgula (o contato precisa ter TODAS)
  ownerId: z.union([z.string().uuid(), z.literal('none')]).optional(),
  source: z.string().max(60).optional(),
  createdFrom: z.string().date().optional(),
  createdTo: z.string().date().optional(),
  inactiveDays: z.coerce.number().int().min(1).max(3650).optional(),   // sem conversar há N dias
  hasOpenDeal: z.enum(['yes', 'no']).optional(),
  cf: z.string().optional(),                      // campo personalizado: "chave:valor"
  sort: z.enum(['recent', 'name', 'created']).default('recent'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
type ListQuery = z.infer<typeof listQuery>;

function contactWhere(q: ListQuery, params: unknown[]): string {
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const w: string[] = ['TRUE'];
  if (q.q) {
    const t = p(q.q);
    const digits = q.q.replace(/\D/g, '');
    w.push(`(ct.name ILIKE '%' || ${t} || '%' OR ct.last_name ILIKE '%' || ${t} || '%' OR ct.push_name ILIKE '%' || ${t} || '%'
      OR ct.email ILIKE '%' || ${t} || '%' OR ct.company ILIKE '%' || ${t} || '%'${digits.length >= 3 ? ` OR ct.phone LIKE '%' || ${p(digits)} || '%'` : ''})`);
  }
  const tags = (q.tagIds ?? '').split(',').filter(s => /^[0-9a-f-]{36}$/.test(s));
  if (tags.length) w.push(`(SELECT count(*) FROM contact_tags x WHERE x.contact_id = ct.id AND x.tag_id = ANY(${p(tags)}::uuid[])) = ${tags.length}`);
  if (q.ownerId === 'none') w.push('ct.owner_user_id IS NULL');
  else if (q.ownerId) w.push(`ct.owner_user_id = ${p(q.ownerId)}`);
  if (q.source) w.push(`ct.source = ${p(q.source)}`);
  if (q.createdFrom) w.push(`ct.created_at >= ${p(q.createdFrom)}::date`);
  if (q.createdTo) w.push(`ct.created_at < ${p(q.createdTo)}::date + 1`);
  if (q.inactiveDays) w.push(`(ct.last_interaction_at IS NULL OR ct.last_interaction_at < now() - make_interval(days => ${p(q.inactiveDays)}))`);
  if (q.hasOpenDeal) w.push(`${q.hasOpenDeal === 'yes' ? '' : 'NOT '}EXISTS (SELECT 1 FROM deals dl WHERE dl.contact_id = ct.id AND dl.status = 'open')`);
  if (q.cf) {
    const i = q.cf.indexOf(':');
    if (i > 0) w.push(`ct.custom_fields ->> ${p(q.cf.slice(0, i))} = ${p(q.cf.slice(i + 1))}`);
  }
  return w.join(' AND ');
}

const ORDER = { recent: 'ct.last_interaction_at DESC NULLS LAST, ct.created_at DESC', name: 'lower(coalesce(ct.name, ct.push_name, ct.phone)) ASC', created: 'ct.created_at DESC' };

const contactBody = z.object({
  name: z.string().trim().max(120).nullable().optional(),
  lastName: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  email: z.union([emailSchema, z.literal('')]).nullable().optional(),
  company: z.string().trim().max(120).nullable().optional(),
  city: z.string().trim().max(80).nullable().optional(),
  state: z.string().trim().max(40).nullable().optional(),
  source: z.string().trim().max(60).optional(),
  observations: z.string().trim().max(5000).nullable().optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  departmentId: z.string().uuid().nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  optOut: z.boolean().optional(),
  tagIds: z.array(z.string().uuid()).optional(),
});

async function checkRefs(db: Db, b: { ownerUserId?: string | null; departmentId?: string | null }) {
  if (b.ownerUserId && !(await db.query('SELECT 1 FROM memberships WHERE user_id = $1', [b.ownerUserId])).rowCount) throw badRequest('Responsável inválido.');
  if (b.departmentId && !(await db.query('SELECT 1 FROM departments WHERE id = $1', [b.departmentId])).rowCount) throw badRequest('Departamento inválido.');
}

/** Apaga o contato e tudo dele (LGPD): conversas, mensagens, arquivos, notas, oportunidades. */
async function deleteContact(db: Db, tenantId: string, id: string): Promise<boolean> {
  const files = (await db.query(
    `SELECT f.id, f.storage_key FROM media_files f WHERE f.id IN (
        SELECT m.media_id FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.contact_id = $1 AND m.media_id IS NOT NULL
        UNION SELECT avatar_media_id FROM contacts WHERE id = $1 AND avatar_media_id IS NOT NULL)`, [id],
  )).rows;
  await db.query('DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE contact_id = $1)', [id]);
  await db.query('DELETE FROM conversations WHERE contact_id = $1', [id]);
  const r = await db.query('DELETE FROM contacts WHERE id = $1', [id]);
  if (files.length) {
    await db.query('DELETE FROM media_files WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM quick_replies q WHERE q.media_id = media_files.id)', [files.map(f => f.id)]);
    for (const f of files) await storage.remove(tenantId, f.storage_key).catch(() => {});
  }
  return !!r.rowCount;
}

export async function contactRoutes(app: FastifyInstance) {
  const manage = { preHandler: requireTenant('contacts.manage') };
  // Etiquetas e campos: quem atende também lê (aparecem na conversa).
  const read = { preHandler: requireTenant('conversations.view') };

  // ================================================================ contatos
  app.get('/api/contacts', manage, async req => {
    const q = parse(listQuery, req.query);
    return tdb(req, async db => {
      const params: unknown[] = [];
      const where = contactWhere(q, params);
      const total = (await db.query(`SELECT count(*)::int AS n FROM contacts ct WHERE ${where}`, params)).rows[0].n;
      params.push(q.limit, q.offset);
      const rows = (await db.query(`${CONTACT_SELECT} WHERE ${where} ORDER BY ${ORDER[q.sort]} LIMIT $${params.length - 1} OFFSET $${params.length}`, params)).rows;
      return { contacts: rows.map(contactDto), total };
    });
  });

  app.get('/api/contacts/sources', manage, async req => tdb(req, async db => ({
    sources: (await db.query('SELECT source, count(*)::int AS n FROM contacts GROUP BY source ORDER BY n DESC')).rows,
  })));

  app.get('/api/contacts/:id', read, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const c = (await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [id])).rows[0];
      if (!c) throw notFound('Contato não encontrado.');
      const events = (await db.query(
        `SELECT e.id, e.type, e.data, e.created_at, u.name AS actor_name FROM contact_events e LEFT JOIN users u ON u.id = e.actor_user_id
          WHERE e.contact_id = $1 ORDER BY e.id DESC LIMIT 100`, [id],
      )).rows;
      const conversations = (await db.query(
        `SELECT c.id, c.status, c.created_at, c.closed_at, c.last_message_at, c.last_message_preview, u.name AS assigned_name, w.name AS connection_name,
                (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) AS messages
           FROM conversations c LEFT JOIN users u ON u.id = c.assigned_user_id LEFT JOIN wa_connections w ON w.id = c.connection_id
          WHERE c.contact_id = $1 ORDER BY c.created_at DESC LIMIT 50`, [id],
      )).rows;
      const deals = (await db.query(
        `SELECT dl.id, dl.title, dl.value_cents, dl.status, dl.closed_at, dl.created_at, s.name AS stage_name, p.name AS pipeline_name
           FROM deals dl JOIN pipeline_stages s ON s.id = dl.stage_id JOIN pipelines p ON p.id = dl.pipeline_id
          WHERE dl.contact_id = $1 ORDER BY dl.created_at DESC`, [id],
      )).rows;
      // Histórico de compras = oportunidades ganhas (pagamentos/integrações externas entram na Fase 9).
      const purchases = deals.filter(d => d.status === 'won').map(d => ({ id: d.id, title: d.title, valueCents: Number(d.value_cents), date: d.closed_at }));
      return { contact: contactDto(c), events, conversations, deals: deals.map(d => ({ ...d, value_cents: Number(d.value_cents) })), purchases };
    });
  });

  app.post('/api/contacts', manage, async (req, res) => {
    const b = parse(contactBody, req.body);
    const auth = tenantAuth(req);
    const phone = b.phone ? normalizePhone(b.phone) : null;
    if (b.phone && !phone) throw badRequest('Telefone inválido. Use DDD + número.');
    if (!phone && !b.email && !b.name) throw badRequest('Informe pelo menos nome, telefone ou e-mail.');
    const out = await tdb(req, async db => {
      await checkRefs(db, b);
      if (phone && (await db.query('SELECT 1 FROM contacts WHERE phone = $1', [phone])).rowCount) throw conflict('Já existe um contato com este telefone.', 'duplicate_phone');
      const cf = b.customFields ? await cleanCustomFields(db, 'contact', b.customFields) : {};
      const r = (await db.query(
        `INSERT INTO contacts (tenant_id, wa_id, phone, name, last_name, email, company, city, state, source, observations, owner_user_id, department_id, custom_fields, opt_out, opt_out_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, CASE WHEN $15 THEN now() END) RETURNING id`,
        [auth.tenantId, phone ?? `manual:${crypto.randomUUID()}`, phone, b.name ?? null, b.lastName ?? null, b.email || null, b.company ?? null,
          b.city ?? null, b.state ?? null, b.source ?? 'manual', b.observations ?? null, b.ownerUserId ?? null, b.departmentId ?? null, JSON.stringify(cf), b.optOut ?? false],
      )).rows[0];
      if (b.tagIds?.length) await setContactTags(db, auth.tenantId, r.id, b.tagIds, [], auth.userId);
      await contactEvent(db, auth.tenantId, r.id, 'created', auth.userId, { source: b.source ?? 'manual' });
      return contactDto((await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [r.id])).rows[0]);
    });
    return res.code(201).send(out);
  });

  app.patch('/api/contacts/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(contactBody, req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const cur = (await db.query('SELECT * FROM contacts WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!cur) throw notFound('Contato não encontrado.');
      await checkRefs(db, b);
      let phone = cur.phone;
      if (b.phone !== undefined) {
        phone = b.phone ? normalizePhone(b.phone) : null;
        if (b.phone && !phone) throw badRequest('Telefone inválido. Use DDD + número.');
        // O telefone de quem já conversou pelo WhatsApp não muda (é a identidade da conversa).
        if (cur.phone && phone !== cur.phone && (await db.query('SELECT 1 FROM conversations WHERE contact_id = $1', [id])).rowCount) {
          throw badRequest('Este contato já tem conversas pelo WhatsApp: o telefone não pode ser trocado. Crie outro contato.');
        }
        if (phone && phone !== cur.phone && (await db.query('SELECT 1 FROM contacts WHERE phone = $1 AND id <> $2', [phone, id])).rowCount) throw conflict('Já existe um contato com este telefone.', 'duplicate_phone');
      }
      const cf = b.customFields ? { ...cur.custom_fields, ...(await cleanCustomFields(db, 'contact', b.customFields)) } : cur.custom_fields;
      const pick = <T>(v: T | undefined, fallback: T) => (v === undefined ? fallback : v);
      await db.query(
        `UPDATE contacts SET name = $2, last_name = $3, phone = $4, wa_id = CASE WHEN $4::text IS NOT NULL AND wa_id LIKE 'manual:%' THEN $4 ELSE wa_id END,
                email = $5, company = $6, city = $7, state = $8, source = $9, observations = $10, owner_user_id = $11, department_id = $12,
                custom_fields = $13, opt_out = $14, opt_out_at = CASE WHEN $14 AND NOT opt_out THEN now() WHEN NOT $14 THEN NULL ELSE opt_out_at END
          WHERE id = $1`,
        [id, pick(b.name, cur.name), pick(b.lastName, cur.last_name), phone, b.email === undefined ? cur.email : (b.email || null), pick(b.company, cur.company),
          pick(b.city, cur.city), pick(b.state, cur.state), pick(b.source, cur.source), pick(b.observations, cur.observations),
          pick(b.ownerUserId, cur.owner_user_id), pick(b.departmentId, cur.department_id), JSON.stringify(cf), pick(b.optOut, cur.opt_out)],
      );
      if (b.tagIds) {
        const now = (await db.query('SELECT tag_id FROM contact_tags WHERE contact_id = $1', [id])).rows.map(r => r.tag_id);
        await setContactTags(db, auth.tenantId, id, b.tagIds.filter(t => !now.includes(t)), now.filter(t => !b.tagIds!.includes(t)), auth.userId);
      }
      const changed = Object.keys(b).filter(k => k !== 'tagIds');
      if (changed.length) await contactEvent(db, auth.tenantId, id, b.ownerUserId !== undefined && b.ownerUserId !== cur.owner_user_id ? 'owner_changed' : 'updated', auth.userId, { fields: changed });
      return contactDto((await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [id])).rows[0]);
    });
    await publishTenant(auth.tenantId, 'contact.updated', { id }, 'conversations');
    return out;
  });

  // Etiquetas de um contato: quem responde conversas também pode etiquetar pelo atendimento.
  app.put('/api/contacts/:id/tags', { preHandler: requireTenant('conversations.reply') }, async req => {
    const { id } = parse(idParam, req.params);
    const { add, remove } = parse(z.object({ add: z.array(z.string().uuid()).default([]), remove: z.array(z.string().uuid()).default([]) }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id = $1', [id])).rowCount) throw notFound('Contato não encontrado.');
      await setContactTags(db, auth.tenantId, id, add, remove, auth.userId);
      return contactDto((await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [id])).rows[0]);
    });
    await publishTenant(auth.tenantId, 'contact.updated', { id }, 'conversations');
    return out;
  });

  app.delete('/api/contacts/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const info = clientInfo(req);
    await tdb(req, async db => {
      const c = (await db.query('SELECT name, push_name, phone FROM contacts WHERE id = $1', [id])).rows[0];
      if (!c) throw notFound('Contato não encontrado.');
      if ((await db.query(`SELECT 1 FROM conversations WHERE contact_id = $1 AND status = 'open'`, [id])).rowCount) {
        throw conflict('Finalize a conversa aberta deste contato antes de excluir.');
      }
      await deleteContact(db, auth.tenantId, id);
      // Registro mínimo: quem excluiu e quando, sem guardar os dados pessoais apagados.
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.deleted', targetType: 'contact', targetId: id, ...info });
    });
    return { ok: true };
  });

  // LGPD: todos os dados de um contato em um arquivo.
  app.get('/api/contacts/:id/export', manage, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const data = await tdb(req, async db => {
      const contact = (await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [id])).rows[0];
      if (!contact) throw notFound('Contato não encontrado.');
      const conversations = (await db.query('SELECT id, status, created_at, closed_at FROM conversations WHERE contact_id = $1 ORDER BY created_at', [id])).rows;
      const messages = (await db.query(
        `SELECT m.conversation_id, m.direction, m.type, m.body, m.created_at FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.contact_id = $1 ORDER BY m.created_at`, [id],
      )).rows;
      const notes = (await db.query('SELECT body, created_at FROM conversation_notes WHERE contact_id = $1 AND deleted_at IS NULL ORDER BY created_at', [id])).rows;
      const deals = (await db.query('SELECT title, value_cents, status, created_at, closed_at FROM deals WHERE contact_id = $1', [id])).rows;
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.exported', targetType: 'contact', targetId: id, ...clientInfo(req) });
      return { exportedAt: new Date().toISOString(), contact: contactDto(contact), conversations, messages, notes, deals };
    });
    return res.header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="contato-${id}.json"`).send(JSON.stringify(data, null, 2));
  });

  // ---------------------------------------------------------------- ações em massa
  app.post('/api/contacts/bulk', manage, async req => {
    const b = parse(z.object({
      ids: z.array(z.string().uuid()).min(1).max(5000),
      action: z.enum(['add_tags', 'remove_tags', 'set_owner', 'delete']),
      tagIds: z.array(z.string().uuid()).optional(),
      ownerUserId: z.string().uuid().nullable().optional(),
    }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const ids = (await db.query('SELECT id FROM contacts WHERE id = ANY($1)', [b.ids])).rows.map(r => r.id);
      let done = 0, skipped = 0;
      if (b.action === 'set_owner') {
        await checkRefs(db, { ownerUserId: b.ownerUserId });
        done = (await db.query('UPDATE contacts SET owner_user_id = $2 WHERE id = ANY($1)', [ids, b.ownerUserId ?? null])).rowCount ?? 0;
        for (const id of ids) await contactEvent(db, auth.tenantId, id, 'owner_changed', auth.userId, { bulk: true });
      } else if (b.action === 'delete') {
        for (const id of ids) {
          if ((await db.query(`SELECT 1 FROM conversations WHERE contact_id = $1 AND status = 'open'`, [id])).rowCount) { skipped++; continue; }
          if (await deleteContact(db, auth.tenantId, id)) done++;
        }
        await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.bulk_deleted', ...clientInfo(req), metadata: { count: done } });
      } else {
        if (!b.tagIds?.length) throw badRequest('Escolha as etiquetas.');
        for (const id of ids) await setContactTags(db, auth.tenantId, id, b.action === 'add_tags' ? b.tagIds : [], b.action === 'remove_tags' ? b.tagIds : [], auth.userId);
        done = ids.length;
      }
      return { done, skipped };
    });
    return out;
  });

  // Transferir carteira: todos os contatos (e oportunidades abertas) de uma pessoa para outra.
  app.post('/api/contacts/transfer-portfolio', { preHandler: requireTenant('contacts.manage', 'team.manage') }, async req => {
    const b = parse(z.object({ fromUserId: z.string().uuid(), toUserId: z.string().uuid(), includeDeals: z.boolean().default(true) }), req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      await checkRefs(db, { ownerUserId: b.toUserId });
      const contacts = (await db.query('UPDATE contacts SET owner_user_id = $2 WHERE owner_user_id = $1 RETURNING id', [b.fromUserId, b.toUserId])).rows;
      const deals = b.includeDeals ? (await db.query(`UPDATE deals SET owner_user_id = $2 WHERE owner_user_id = $1 AND status = 'open'`, [b.fromUserId, b.toUserId])).rowCount : 0;
      for (const c of contacts) await contactEvent(db, auth.tenantId, c.id, 'owner_changed', auth.userId, { portfolio: true });
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.portfolio_transferred', ...clientInfo(req), metadata: { ...b, contacts: contacts.length, deals } });
      return { contacts: contacts.length, deals };
    });
  });

  // ---------------------------------------------------------------- CSV
  app.get('/api/contacts/export.csv', manage, async (req, res) => {
    const q = parse(listQuery, req.query);
    const auth = tenantAuth(req);
    const csv = await tdb(req, async db => {
      const params: unknown[] = [];
      const where = contactWhere(q, params);
      const rows = (await db.query(`${CONTACT_SELECT} WHERE ${where} ORDER BY ${ORDER[q.sort]} LIMIT 50000`, params)).rows.map(contactDto);
      const fields = (await db.query(`SELECT key, label FROM custom_fields WHERE entity = 'contact' ORDER BY sort_order, label`)).rows;
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.exported_csv', ...clientInfo(req), metadata: { count: rows.length } });
      return toCsv(
        ['nome', 'sobrenome', 'telefone', 'email', 'empresa', 'cidade', 'estado', 'origem', 'etiquetas', 'responsavel', 'observacoes', 'ultima_interacao', 'cadastro', ...fields.map(f => f.key)],
        rows.map(c => [c.firstName ?? c.pushName ?? '', c.lastName ?? '', c.phone ?? '', c.email ?? '', c.company ?? '', c.city ?? '', c.state ?? '', c.source,
          c.tags.map((t: any) => t.name).join(', '), c.owner?.name ?? '', c.observations ?? '', c.lastInteractionAt ? new Date(c.lastInteractionAt).toISOString() : '',
          new Date(c.createdAt).toISOString(), ...fields.map(f => c.customFields[f.key] ?? '')]),
      );
    });
    return res.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="contatos.csv"').send(csv);
  });

  // Importação: colunas reconhecidas pelo nome (nome, telefone, email, empresa, cidade, estado,
  // origem, etiquetas, observacoes + chaves dos campos personalizados). Telefone já existente = atualiza.
  app.post('/api/contacts/import', { ...manage, bodyLimit: 12 * 1024 * 1024 }, async req => {
    const file = await req.file({ limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 3 } });
    if (!file) throw badRequest('Envie o arquivo CSV.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw badRequest('O arquivo pode ter no máximo 10 MB.');
    const overwrite = (file.fields.overwrite as any)?.value === '1';
    const extraTag = String((file.fields.tagId as any)?.value ?? '');
    const text = buf.toString('utf8').includes('�') ? buf.toString('latin1') : buf.toString('utf8');   // planilhas antigas do Excel
    const rows = parseCsv(text);
    if (rows.length < 2) throw badRequest('O arquivo está vazio ou só tem o cabeçalho.');
    if (rows.length - 1 > MAX_IMPORT_ROWS) throw badRequest(`No máximo ${MAX_IMPORT_ROWS} linhas por importação.`);
    const header = rows[0].map(normKey);
    const ALIAS: Record<string, string> = { nome: 'name', name: 'name', primeiro_nome: 'name', sobrenome: 'lastName', telefone: 'phone', celular: 'phone', whatsapp: 'phone', phone: 'phone', fone: 'phone',
      email: 'email', e_mail: 'email', empresa: 'company', company: 'company', cidade: 'city', city: 'city', estado: 'state', uf: 'state', origem: 'source',
      etiquetas: 'tags', tags: 'tags', observacoes: 'observations', observacao: 'observations', obs: 'observations' };
    const auth = tenantAuth(req);
    const result = await tdb(req, async db => {
      const fieldKeys = new Set((await db.query(`SELECT key FROM custom_fields WHERE entity = 'contact'`)).rows.map(r => r.key));
      const cols = header.map(h => ALIAS[h] ?? (fieldKeys.has(h) ? `cf:${h}` : null));
      if (!cols.includes('phone') && !cols.includes('email') && !cols.includes('name')) throw badRequest('Não encontrei as colunas. Use cabeçalho com: nome, telefone, email…');
      const tagsByName = new Map((await db.query('SELECT id, lower(name) AS n FROM tags')).rows.map(r => [r.n, r.id]));
      if (extraTag && ![...tagsByName.values()].includes(extraTag)) throw badRequest('Etiqueta inválida.');
      let created = 0, updated = 0, skipped = 0;
      const errors: { line: number; error: string }[] = [];
      for (let i = 1; i < rows.length; i++) {
        const rec: Record<string, string> = {};
        const cf: Record<string, string> = {};
        rows[i].forEach((v, j) => { const k = cols[j]; if (!k) return; if (k.startsWith('cf:')) cf[k.slice(3)] = v.trim(); else rec[k] = v.trim(); });
        const phone = rec.phone ? normalizePhone(rec.phone) : null;
        if (rec.phone && !phone) { errors.push({ line: i + 1, error: `Telefone inválido: ${rec.phone}` }); skipped++; continue; }
        if (!phone && !rec.email && !rec.name) { skipped++; continue; }
        if (rec.email && !emailSchema.safeParse(rec.email).success) { errors.push({ line: i + 1, error: `E-mail inválido: ${rec.email}` }); rec.email = ''; }
        let cleanCf: Record<string, unknown> = {};
        try { cleanCf = await cleanCustomFields(db, 'contact', Object.fromEntries(Object.entries(cf).filter(([, v]) => v !== ''))); } catch (err) { errors.push({ line: i + 1, error: (err as Error).message }); }
        const existing = phone ? (await db.query('SELECT id FROM contacts WHERE phone = $1', [phone])).rows[0]
          : rec.email ? (await db.query('SELECT id FROM contacts WHERE email = $1', [rec.email])).rows[0] : null;
        let id: string;
        if (existing) {
          id = existing.id;
          await db.query(
            `UPDATE contacts SET
               name = ${overwrite ? 'COALESCE(NULLIF($2, \'\'), name)' : 'COALESCE(name, NULLIF($2, \'\'))'},
               last_name = ${overwrite ? 'COALESCE(NULLIF($3, \'\'), last_name)' : 'COALESCE(last_name, NULLIF($3, \'\'))'},
               email = ${overwrite ? 'COALESCE(NULLIF($4, \'\')::citext, email)' : 'COALESCE(email, NULLIF($4, \'\')::citext)'},
               company = ${overwrite ? 'COALESCE(NULLIF($5, \'\'), company)' : 'COALESCE(company, NULLIF($5, \'\'))'},
               city = ${overwrite ? 'COALESCE(NULLIF($6, \'\'), city)' : 'COALESCE(city, NULLIF($6, \'\'))'},
               state = ${overwrite ? 'COALESCE(NULLIF($7, \'\'), state)' : 'COALESCE(state, NULLIF($7, \'\'))'},
               observations = ${overwrite ? 'COALESCE(NULLIF($8, \'\'), observations)' : 'COALESCE(observations, NULLIF($8, \'\'))'},
               custom_fields = ${overwrite ? 'custom_fields || $9::jsonb' : '$9::jsonb || custom_fields'}
             WHERE id = $1`,
            [id, rec.name ?? '', rec.lastName ?? '', rec.email ?? '', rec.company ?? '', rec.city ?? '', rec.state ?? '', rec.observations ?? '', JSON.stringify(cleanCf)],
          );
          updated++;
        } else {
          id = (await db.query(
            `INSERT INTO contacts (tenant_id, wa_id, phone, name, last_name, email, company, city, state, source, observations, custom_fields)
             VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),NULLIF($6,'')::citext,NULLIF($7,''),NULLIF($8,''),NULLIF($9,''),$10,NULLIF($11,''),$12) RETURNING id`,
            [auth.tenantId, phone ?? `manual:${crypto.randomUUID()}`, phone, rec.name ?? '', rec.lastName ?? '', rec.email ?? '', rec.company ?? '', rec.city ?? '',
              rec.state ?? '', rec.source || 'importacao', rec.observations ?? '', JSON.stringify(cleanCf)],
          )).rows[0].id;
          await contactEvent(db, auth.tenantId, id, 'imported', auth.userId);
          created++;
        }
        const tagIds = (rec.tags ?? '').split(/[,;|]/).map(s => tagsByName.get(s.trim().toLowerCase())).filter((x): x is string => !!x);
        if (extraTag) tagIds.push(extraTag);
        if (tagIds.length) await setContactTags(db, auth.tenantId, id, [...new Set(tagIds)], [], auth.userId);
      }
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.imported', ...clientInfo(req), metadata: { created, updated, skipped } });
      return { created, updated, skipped, errors: errors.slice(0, 100) };
    });
    return result;
  });

  // ---------------------------------------------------------------- duplicados e mesclagem
  app.get('/api/contacts/duplicates', manage, async req => tdb(req, async db => {
    // Mesmo e-mail, ou mesmo nome sem telefone em comum (ex.: cadastro manual + conversa do WhatsApp).
    const groups = (await db.query(
      `SELECT 'email' AS reason, lower(email::text) AS key, array_agg(id ORDER BY created_at) AS ids FROM contacts WHERE email IS NOT NULL GROUP BY lower(email::text) HAVING count(*) > 1
       UNION ALL
       SELECT 'name', lower(trim(coalesce(name, push_name))), array_agg(id ORDER BY created_at) FROM contacts
        WHERE coalesce(name, push_name) IS NOT NULL AND length(trim(coalesce(name, push_name))) >= 4
        GROUP BY lower(trim(coalesce(name, push_name))) HAVING count(*) > 1 AND count(DISTINCT phone) <= 1
       LIMIT 200`,
    )).rows;
    const all = [...new Set(groups.flatMap(g => g.ids))];
    const contacts = new Map((await db.query(`${CONTACT_SELECT} WHERE ct.id = ANY($1)`, [all])).rows.map(r => [r.id, contactDto(r)]));
    return { groups: groups.map(g => ({ reason: g.reason, key: g.key, contacts: g.ids.map((id: string) => contacts.get(id)).filter(Boolean) })) };
  }));

  app.post('/api/contacts/merge', manage, async req => {
    const b = parse(z.object({ keepId: z.string().uuid(), mergeId: z.string().uuid() }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      await mergeContacts(db, auth.tenantId, b.keepId, b.mergeId, auth.userId);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'contact.merged', targetType: 'contact', targetId: b.keepId, ...clientInfo(req), metadata: b });
      return contactDto((await db.query(`${CONTACT_SELECT} WHERE ct.id = $1`, [b.keepId])).rows[0]);
    });
    await publishTenant(auth.tenantId, 'contact.updated', { id: b.keepId }, 'conversations');
    return out;
  });

  // ================================================================ etiquetas
  app.get('/api/tags', read, async req => tdb(req, async db => ({
    tags: (await db.query(`SELECT t.*, (SELECT count(*)::int FROM contact_tags x WHERE x.tag_id = t.id) AS contacts FROM tags t ORDER BY lower(t.name)`)).rows,
  })));
  const tagBody = z.object({ name: z.string().trim().min(1).max(40), color: hexColor.default('#6366f1'), description: z.string().trim().max(200).default('') });
  app.post('/api/tags', manage, async (req, res) => {
    const b = parse(tagBody, req.body);
    const auth = tenantAuth(req);
    const r = await tdb(req, async db => (await db.query('INSERT INTO tags (tenant_id, name, color, description) VALUES ($1,$2,$3,$4) RETURNING *', [auth.tenantId, b.name, b.color, b.description])
      .catch(err => { if (err.code === '23505') throw conflict('Já existe uma etiqueta com este nome.'); throw err; })).rows[0]);
    return res.code(201).send(r);
  });
  app.put('/api/tags/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(tagBody, req.body);
    return tdb(req, async db => {
      const r = await db.query('UPDATE tags SET name = $2, color = $3, description = $4 WHERE id = $1 RETURNING *', [id, b.name, b.color, b.description])
        .catch(err => { if (err.code === '23505') throw conflict('Já existe uma etiqueta com este nome.'); throw err; });
      if (!r.rowCount) throw notFound();
      return r.rows[0];
    });
  });
  app.delete('/api/tags/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      if (!(await db.query('DELETE FROM tags WHERE id = $1', [id])).rowCount) throw notFound();
      return { ok: true };
    });
  });

  // ================================================================ campos personalizados
  app.get('/api/custom-fields', read, async req => tdb(req, async db => ({
    fields: (await db.query('SELECT * FROM custom_fields ORDER BY entity, sort_order, label')).rows,
  })));
  const fieldBody = z.object({
    entity: z.enum(['contact', 'deal']),
    key: z.string().trim().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Identificador: letras minúsculas, números e _'),
    label: z.string().trim().min(1).max(60),
    type: z.enum(['text', 'number', 'currency', 'date', 'select', 'boolean']),
    options: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
    sortOrder: z.number().int().default(0),
  });
  app.post('/api/custom-fields', { preHandler: requireTenant('settings.manage') }, async (req, res) => {
    const b = parse(fieldBody, req.body);
    if (b.type === 'select' && b.options.length < 2) throw badRequest('Lista de opções precisa de pelo menos 2 opções.');
    const auth = tenantAuth(req);
    const r = await tdb(req, async db => (await db.query(
      'INSERT INTO custom_fields (tenant_id, entity, key, label, type, options, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [auth.tenantId, b.entity, b.key, b.label, b.type, JSON.stringify(b.options), b.sortOrder],
    ).catch(err => { if (err.code === '23505') throw conflict('Já existe um campo com este identificador.'); throw err; })).rows[0]);
    return res.code(201).send(r);
  });
  app.put('/api/custom-fields/:id', { preHandler: requireTenant('settings.manage') }, async req => {
    const { id } = parse(idParam, req.params);
    // Identificador e tipo não mudam (os valores já gravados dependem deles).
    const b = parse(fieldBody.pick({ label: true, options: true, sortOrder: true }), req.body);
    return tdb(req, async db => {
      const r = await db.query('UPDATE custom_fields SET label = $2, options = $3, sort_order = $4 WHERE id = $1 RETURNING *', [id, b.label, JSON.stringify(b.options), b.sortOrder]);
      if (!r.rowCount) throw notFound();
      return r.rows[0];
    });
  });
  app.delete('/api/custom-fields/:id', { preHandler: requireTenant('settings.manage') }, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const f = (await db.query('DELETE FROM custom_fields WHERE id = $1 RETURNING entity, key', [id])).rows[0];
      if (!f) throw notFound();
      // Remove os valores guardados desse campo.
      await db.query(`UPDATE ${f.entity === 'contact' ? 'contacts' : 'deals'} SET custom_fields = custom_fields - $1 WHERE custom_fields ? $1`, [f.key]);
      return { ok: true };
    });
  });
}
