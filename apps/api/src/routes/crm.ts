import { patchSchema } from '../lib/zod.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hexColor } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { assertFeature } from '../services/limits.js';
import { runAfterCommit, type AfterCommit } from '../services/attendance.js';
import { DEAL_SELECT, applyStageAutomation, cleanCustomFields, dealDto, dealEvent, ensureDefaultPipeline } from '../services/crm.js';
import { parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });

const stageBody = z.object({
  id: z.string().uuid().optional(),               // presente = etapa existente
  name: z.string().trim().min(1).max(60),
  color: hexColor.default('#64748b'),
  kind: z.enum(['open', 'won', 'lost']).default('open'),
  automation: z.object({
    addTagIds: z.array(z.string().uuid()).max(20).default([]),
    removeTagIds: z.array(z.string().uuid()).max(20).default([]),
    message: z.string().trim().max(2000).default(''),
  }).prefault({}),
});

const dealBody = z.object({
  pipelineId: z.string().uuid(),
  stageId: z.string().uuid().optional(),
  contactId: z.string().uuid(),
  title: z.string().trim().min(1).max(160),
  valueCents: z.number().int().min(0).max(1e12).default(0),
  product: z.string().trim().max(160).nullable().optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  departmentId: z.string().uuid().nullable().optional(),
  notes: z.string().trim().max(5000).nullable().optional(),
  customFields: z.record(z.string(), z.unknown()).optional(),
  tagIds: z.array(z.string().uuid()).optional(),
});

async function crmGuard(req: FastifyRequest) {
  const auth = tenantAuth(req);
  await tdb(req, db => assertFeature(db, auth.tenantId, 'crm'));
}

async function loadDeal(db: Db, id: string) {
  const r = (await db.query(`${DEAL_SELECT} WHERE dl.id = $1`, [id])).rows[0];
  if (!r) throw notFound('Oportunidade não encontrada.');
  return r;
}

async function setDealTags(db: Db, tenantId: string, dealId: string, tagIds: string[]) {
  const valid = (await db.query('SELECT id FROM tags WHERE id = ANY($1)', [tagIds])).rows.map(r => r.id);
  if (valid.length !== new Set(tagIds).size) throw badRequest('Etiqueta inválida.');
  await db.query('DELETE FROM deal_tags WHERE deal_id = $1 AND NOT tag_id = ANY($2)', [dealId, valid]);
  for (const t of valid) await db.query('INSERT INTO deal_tags (deal_id, tag_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [dealId, t, tenantId]);
}

/** Muda a etapa: atualiza status (ganho/perdido), registra e roda a automação da etapa. */
async function moveDeal(db: Db, tenantId: string, actorUserId: string, deal: any, stageId: string, position: number | null, lostReason: string | null, after: AfterCommit) {
  const stage = (await db.query('SELECT * FROM pipeline_stages WHERE id = $1 AND pipeline_id = $2', [stageId, deal.pipeline_id])).rows[0];
  if (!stage) throw badRequest('Etapa inválida para este pipeline.');
  const changed = stage.id !== deal.stage_id;
  await db.query(
    `UPDATE deals SET stage_id = $2, status = $3, position = COALESCE($4, position),
            closed_at = CASE WHEN $3 = 'open' THEN NULL WHEN status <> $3 THEN now() ELSE closed_at END,
            lost_reason = CASE WHEN $3 = 'lost' THEN COALESCE($5, lost_reason) ELSE NULL END,
            stage_entered_at = CASE WHEN $6 THEN now() ELSE stage_entered_at END
      WHERE id = $1`,
    [deal.id, stage.id, stage.kind, position, lostReason, changed],
  );
  if (changed) {
    await dealEvent(db, tenantId, deal.id, 'stage_changed', actorUserId, { from: deal.stage_name, to: stage.name, kind: stage.kind, lostReason });
    await applyStageAutomation(db, tenantId, deal, stage, actorUserId, after);
  }
}

export async function crmRoutes(app: FastifyInstance) {
  const crm = { preHandler: [requireTenant('crm.manage'), crmGuard] };

  // ================================================================ pipelines
  app.get('/api/pipelines', crm, async req => tdb(req, async (db, auth) => {
    await ensureDefaultPipeline(db, auth.tenantId);
    const pipelines = (await db.query('SELECT * FROM pipelines ORDER BY sort_order, created_at')).rows;
    const stages = (await db.query('SELECT * FROM pipeline_stages ORDER BY sort_order')).rows;
    return { pipelines: pipelines.map(p => ({ ...p, stages: stages.filter(s => s.pipeline_id === p.id) })) };
  }));

  const pipelineBody = z.object({ name: z.string().trim().min(2).max(60), description: z.string().trim().max(300).default(''), stages: z.array(stageBody).min(2).max(20) });

  async function saveStages(db: Db, tenantId: string, pipelineId: string, stages: z.infer<typeof stageBody>[]) {
    if (!stages.some(s => s.kind === 'open')) throw badRequest('O pipeline precisa de pelo menos uma etapa em andamento.');
    const existing = (await db.query('SELECT id FROM pipeline_stages WHERE pipeline_id = $1', [pipelineId])).rows.map(r => r.id);
    const keep = stages.filter(s => s.id).map(s => s.id!);
    if (keep.some(id => !existing.includes(id))) throw badRequest('Etapa inválida.');
    const removed = existing.filter(id => !keep.includes(id));
    if (removed.length && (await db.query('SELECT 1 FROM deals WHERE stage_id = ANY($1) LIMIT 1', [removed])).rowCount) {
      throw conflict('Há oportunidades em uma etapa que você removeu. Mova-as antes.');
    }
    await db.query('DELETE FROM pipeline_stages WHERE id = ANY($1)', [removed]);
    for (const [i, s] of stages.entries()) {
      if (s.id) await db.query('UPDATE pipeline_stages SET name = $2, color = $3, kind = $4, automation = $5, sort_order = $6 WHERE id = $1', [s.id, s.name, s.color, s.kind, JSON.stringify(s.automation), i]);
      else await db.query('INSERT INTO pipeline_stages (tenant_id, pipeline_id, name, color, kind, automation, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7)', [tenantId, pipelineId, s.name, s.color, s.kind, JSON.stringify(s.automation), i]);
    }
    // Oportunidades que estão em etapas que mudaram de tipo acompanham o novo status.
    await db.query(`UPDATE deals d SET status = s.kind, closed_at = CASE WHEN s.kind = 'open' THEN NULL ELSE COALESCE(d.closed_at, now()) END
                      FROM pipeline_stages s WHERE s.id = d.stage_id AND d.pipeline_id = $1 AND d.status <> s.kind`, [pipelineId]);
  }

  app.post('/api/pipelines', crm, async (req, res) => {
    const b = parse(pipelineBody, req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const p = (await db.query('INSERT INTO pipelines (tenant_id, name, description) VALUES ($1,$2,$3) RETURNING id', [auth.tenantId, b.name, b.description])
        .catch(err => { if (err.code === '23505') throw conflict('Já existe um pipeline com este nome.'); throw err; })).rows[0];
      await saveStages(db, auth.tenantId, p.id, b.stages.map(s => ({ ...s, id: undefined })));
      return { id: p.id };
    });
    return res.code(201).send(out);
  });

  app.put('/api/pipelines/:id', crm, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(pipelineBody, req.body);
    const auth = tenantAuth(req);
    await tdb(req, async db => {
      const r = await db.query('UPDATE pipelines SET name = $2, description = $3 WHERE id = $1', [id, b.name, b.description])
        .catch(err => { if (err.code === '23505') throw conflict('Já existe um pipeline com este nome.'); throw err; });
      if (!r.rowCount) throw notFound('Pipeline não encontrado.');
      await saveStages(db, auth.tenantId, id, b.stages);
    });
    await publishTenant(auth.tenantId, 'crm.changed', { pipelineId: id }, 'tenant');
    return { ok: true };
  });

  app.delete('/api/pipelines/:id', crm, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      if ((await db.query('SELECT 1 FROM deals WHERE pipeline_id = $1 LIMIT 1', [id])).rowCount) throw conflict('Este pipeline tem oportunidades. Mova ou exclua antes.');
      if ((await db.query('SELECT count(*)::int AS n FROM pipelines')).rows[0].n <= 1) throw badRequest('É preciso manter pelo menos um pipeline.');
      if (!(await db.query('DELETE FROM pipelines WHERE id = $1', [id])).rowCount) throw notFound();
      return { ok: true };
    });
  });

  // ================================================================ quadro (Kanban)
  app.get('/api/pipelines/:id/board', crm, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ q: z.string().trim().max(100).optional(), ownerId: z.string().uuid().optional(), departmentId: z.string().uuid().optional() }), req.query);
    return tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM pipelines WHERE id = $1', [id])).rowCount) throw notFound('Pipeline não encontrado.');
      const params: unknown[] = [id];
      const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
      const w = ['dl.pipeline_id = $1',
        // Fechadas há mais de 30 dias saem do quadro (continuam nos relatórios e na ficha do contato).
        `(dl.status = 'open' OR dl.closed_at > now() - interval '30 days')`];
      if (q.q) w.push(`(dl.title ILIKE '%' || ${p(q.q)} || '%' OR ct.name ILIKE '%' || $${params.length} || '%' OR ct.push_name ILIKE '%' || $${params.length} || '%' OR dl.product ILIKE '%' || $${params.length} || '%')`);
      if (q.ownerId) w.push(`dl.owner_user_id = ${p(q.ownerId)}`);
      if (q.departmentId) w.push(`dl.department_id = ${p(q.departmentId)}`);
      const deals = (await db.query(`${DEAL_SELECT} WHERE ${w.join(' AND ')} ORDER BY dl.position, dl.created_at LIMIT 2000`, params)).rows.map(dealDto);
      return { deals };
    });
  });

  // Indicadores do pipeline (período = oportunidades fechadas/criadas no intervalo).
  app.get('/api/pipelines/:id/stats', crm, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ from: z.string().date().optional(), to: z.string().date().optional() }), req.query);
    return tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM pipelines WHERE id = $1', [id])).rowCount) throw notFound('Pipeline não encontrado.');   // F-13
      const from = q.from ?? new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
      const to = q.to ?? new Date().toISOString().slice(0, 10);
      const params = [id, from, to];
      const totals = (await db.query(
        `SELECT count(*) FILTER (WHERE status = 'open')::int AS open_count,
                COALESCE(sum(value_cents) FILTER (WHERE status = 'open'), 0)::bigint AS open_value,
                count(*) FILTER (WHERE status = 'won' AND closed_at >= $2::date AND closed_at < $3::date + 1)::int AS won_count,
                COALESCE(sum(value_cents) FILTER (WHERE status = 'won' AND closed_at >= $2::date AND closed_at < $3::date + 1), 0)::bigint AS won_value,
                count(*) FILTER (WHERE status = 'lost' AND closed_at >= $2::date AND closed_at < $3::date + 1)::int AS lost_count,
                count(*) FILTER (WHERE created_at >= $2::date AND created_at < $3::date + 1)::int AS created_count
           FROM deals WHERE pipeline_id = $1`, params,
      )).rows[0];
      const by = (col: string, nameSql: string, join: string) => db.query(
        `SELECT ${col} AS id, ${nameSql} AS name,
                count(*) FILTER (WHERE dl.status = 'open')::int AS open_count,
                count(*) FILTER (WHERE dl.status = 'won' AND dl.closed_at >= $2::date AND dl.closed_at < $3::date + 1)::int AS won_count,
                COALESCE(sum(dl.value_cents) FILTER (WHERE dl.status = 'won' AND dl.closed_at >= $2::date AND dl.closed_at < $3::date + 1), 0)::bigint AS won_value,
                count(*) FILTER (WHERE dl.status = 'lost' AND dl.closed_at >= $2::date AND dl.closed_at < $3::date + 1)::int AS lost_count
           FROM deals dl ${join} WHERE dl.pipeline_id = $1 GROUP BY 1, 2 ORDER BY won_value DESC, open_count DESC`, params,
      ).then(r => r.rows.map(x => ({ ...x, won_value: Number(x.won_value) })));
      const closed = totals.won_count + totals.lost_count;
      return {
        period: { from, to },
        openCount: totals.open_count, openValueCents: Number(totals.open_value),
        wonCount: totals.won_count, wonValueCents: Number(totals.won_value), lostCount: totals.lost_count, createdCount: totals.created_count,
        conversionRate: closed ? totals.won_count / closed : null,
        byOwner: await by('dl.owner_user_id', `COALESCE(u.name, 'Sem responsável')`, 'LEFT JOIN users u ON u.id = dl.owner_user_id'),
        byDepartment: await by('dl.department_id', `COALESCE(d.name, 'Sem departamento')`, 'LEFT JOIN departments d ON d.id = dl.department_id'),
      };
    });
  });

  // ================================================================ oportunidades
  app.get('/api/deals/:id', crm, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const deal = dealDto(await loadDeal(db, id));
      const events = (await db.query(
        `SELECT e.id, e.type, e.data, e.created_at, u.name AS actor_name FROM deal_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.deal_id = $1 ORDER BY e.id DESC`, [id],
      )).rows;
      return { deal, events };
    });
  });

  // Oportunidades de um contato (painel do atendimento).
  app.get('/api/contacts/:id/deals', { preHandler: requireTenant('conversations.view') }, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => ({ deals: (await db.query(`${DEAL_SELECT} WHERE dl.contact_id = $1 ORDER BY dl.status = 'open' DESC, dl.created_at DESC`, [id])).rows.map(dealDto) }));
  });

  app.post('/api/deals', crm, async (req, res) => {
    const b = parse(dealBody, req.body);
    const auth = tenantAuth(req);
    const after: AfterCommit = [];
    const out = await tdb(req, async db => {
      if (!(await db.query('SELECT 1 FROM contacts WHERE id = $1', [b.contactId])).rowCount) throw badRequest('Contato inválido.');
      const stage = b.stageId
        ? (await db.query('SELECT * FROM pipeline_stages WHERE id = $1 AND pipeline_id = $2', [b.stageId, b.pipelineId])).rows[0]
        : (await db.query(`SELECT * FROM pipeline_stages WHERE pipeline_id = $1 AND kind = 'open' ORDER BY sort_order LIMIT 1`, [b.pipelineId])).rows[0];
      if (!stage) throw badRequest('Pipeline ou etapa inválidos.');
      if (b.ownerUserId && !(await db.query('SELECT 1 FROM memberships WHERE user_id = $1', [b.ownerUserId])).rowCount) throw badRequest('Responsável inválido.');
      const cf = b.customFields ? await cleanCustomFields(db, 'deal', b.customFields) : {};
      const pos = (await db.query('SELECT COALESCE(min(position), 1000) - 1 AS p FROM deals WHERE stage_id = $1', [stage.id])).rows[0].p;
      const d = (await db.query(
        `INSERT INTO deals (tenant_id, pipeline_id, stage_id, contact_id, title, value_cents, product, owner_user_id, department_id, notes, custom_fields, status, position, created_by, closed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, CASE WHEN $12 <> 'open' THEN now() END) RETURNING id, contact_id`,
        [auth.tenantId, b.pipelineId, stage.id, b.contactId, b.title, b.valueCents, b.product ?? null, b.ownerUserId === undefined ? auth.userId : b.ownerUserId,
          b.departmentId ?? null, b.notes ?? null, JSON.stringify(cf), stage.kind, pos, auth.userId],
      )).rows[0];
      if (b.tagIds?.length) await setDealTags(db, auth.tenantId, d.id, b.tagIds);
      await dealEvent(db, auth.tenantId, d.id, 'created', auth.userId, { stage: stage.name });
      await applyStageAutomation(db, auth.tenantId, d, stage, auth.userId, after);
      return dealDto(await loadDeal(db, d.id));
    });
    await runAfterCommit(after);
    await publishTenant(auth.tenantId, 'crm.changed', { pipelineId: out.pipelineId }, 'tenant');
    return res.code(201).send(out);
  });

  app.patch('/api/deals/:id', crm, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(patchSchema(dealBody.omit({ pipelineId: true, contactId: true })).extend({
      position: z.number().finite().optional(),
      lostReason: z.string().trim().max(300).nullable().optional(),
    }), req.body);
    const auth = tenantAuth(req);
    const after: AfterCommit = [];
    const out = await tdb(req, async db => {
      const cur = await loadDeal(db, id);
      if (b.ownerUserId && !(await db.query('SELECT 1 FROM memberships WHERE user_id = $1', [b.ownerUserId])).rowCount) throw badRequest('Responsável inválido.');
      const cf = b.customFields ? { ...cur.custom_fields, ...(await cleanCustomFields(db, 'deal', b.customFields)) } : cur.custom_fields;
      const pick = <T>(v: T | undefined, fallback: T) => (v === undefined ? fallback : v);
      await db.query(
        `UPDATE deals SET title = $2, value_cents = $3, product = $4, owner_user_id = $5, department_id = $6, notes = $7, custom_fields = $8 WHERE id = $1`,
        [id, pick(b.title, cur.title), pick(b.valueCents, Number(cur.value_cents)), pick(b.product, cur.product), pick(b.ownerUserId, cur.owner_user_id),
          pick(b.departmentId, cur.department_id), pick(b.notes, cur.notes), JSON.stringify(cf)],
      );
      if (b.tagIds) await setDealTags(db, auth.tenantId, id, b.tagIds);
      if (b.stageId || b.position !== undefined) {
        await moveDeal(db, auth.tenantId, auth.userId, cur, b.stageId ?? cur.stage_id, b.position ?? null, b.lostReason ?? null, after);
      }
      const edited = Object.keys(b).filter(k => !['stageId', 'position', 'lostReason'].includes(k));
      if (edited.length) await dealEvent(db, auth.tenantId, id, 'updated', auth.userId, { fields: edited });
      return dealDto(await loadDeal(db, id));
    });
    await runAfterCommit(after);
    await publishTenant(auth.tenantId, 'crm.changed', { pipelineId: out.pipelineId }, 'tenant');
    return out;
  });

  app.delete('/api/deals/:id', crm, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const pipelineId = await tdb(req, async db => {
      const r = (await db.query('DELETE FROM deals WHERE id = $1 RETURNING pipeline_id', [id])).rows[0];
      if (!r) throw notFound();
      return r.pipeline_id;
    });
    await publishTenant(auth.tenantId, 'crm.changed', { pipelineId }, 'tenant');
    return { ok: true };
  });
}
