import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { toCsv } from '../lib/csv.js';
import { badRequest } from '../lib/errors.js';
import { assertFeature } from '../services/limits.js';
import { tenantAttendance } from '../services/attendance.js';
import { parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

// Relatórios. O período é em datas locais da empresa (fuso das configurações); "até" inclui o dia inteiro.
// Filtros opcionais: departamento, atendente e número de WhatsApp.

const filterSchema = z.object({
  from: z.string().date(),
  to: z.string().date(),
  departmentId: z.string().uuid().optional(),
  userId: z.string().uuid().optional(),
  connectionId: z.string().uuid().optional(),
});
type Filter = z.infer<typeof filterSchema>;

async function ctx(db: Db, tenantId: string, f: Filter) {
  if (f.from > f.to) throw badRequest('A data inicial é depois da final.');
  if ((Date.parse(f.to) - Date.parse(f.from)) / 86400_000 > 366) throw badRequest('Período máximo de 1 ano.');
  const { timezone } = await tenantAttendance(db, tenantId);
  // Fuso vem das configurações: só nomes IANA válidos entram na SQL (como texto literal).
  if (!/^[A-Za-z0-9_+\-/]+$/.test(timezone)) throw badRequest('Fuso horário inválido nas configurações.');
  const tz = `'${timezone}'`;
  // Limites do período convertidos para instantes (meia-noite local).
  const r = (await db.query(
    `SELECT ($1::date)::timestamp AT TIME ZONE ${tz} AS start, ($2::date + 1)::timestamp AT TIME ZONE ${tz} AS stop`, [f.from, f.to],
  )).rows[0];
  // Filtro de conversa reutilizado ($1 = início, $2 = fim, $3.. = filtros). Parâmetro sem uso quebra a consulta,
  // por isso o fuso não é parâmetro.
  const params: unknown[] = [r.start, r.stop];
  const conv: string[] = [];
  if (f.departmentId) { params.push(f.departmentId); conv.push(`c.department_id = $${params.length}`); }
  if (f.userId) { params.push(f.userId); conv.push(`c.assigned_user_id = $${params.length}`); }
  if (f.connectionId) { params.push(f.connectionId); conv.push(`c.connection_id = $${params.length}`); }
  return { params, convFilter: conv.length ? ` AND ${conv.join(' AND ')}` : '', tz };
}

async function overview(db: Db, tenantId: string, f: Filter) {
  const { params, convFilter, tz } = await ctx(db, tenantId, f);
  const one = async (sql: string) => (await db.query(sql, params)).rows[0];
  const totals = await one(
    `SELECT
       (SELECT count(*)::int FROM conversations c WHERE c.created_at >= $1 AND c.created_at < $2 ${convFilter}) AS created,
       (SELECT count(*)::int FROM conversations c WHERE c.closed_at >= $1 AND c.closed_at < $2 ${convFilter}) AS closed,
       (SELECT round(extract(epoch FROM avg(c.first_response_at - c.created_at)))::int FROM conversations c
         WHERE c.created_at >= $1 AND c.created_at < $2 AND c.first_response_at IS NOT NULL ${convFilter}) AS avg_first_response_sec,
       (SELECT round(extract(epoch FROM avg(c.closed_at - c.created_at)))::int FROM conversations c
         WHERE c.closed_at >= $1 AND c.closed_at < $2 AND c.first_response_at IS NOT NULL ${convFilter}) AS avg_resolution_sec,
       (SELECT round(extract(epoch FROM avg(c.assigned_at - c.created_at)))::int FROM conversations c
         WHERE c.created_at >= $1 AND c.created_at < $2 AND c.assigned_at IS NOT NULL ${convFilter}) AS avg_wait_sec,
       (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.direction = 'in' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter}) AS messages_in,
       (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.direction = 'out' AND m.sender_type <> 'phone' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter}) AS messages_out,
       (SELECT count(*)::int FROM conversations c WHERE c.status = 'open' ${convFilter}) AS open_now,
       (SELECT count(*)::int FROM conversations c WHERE c.status = 'open' AND c.handler = 'waiting' ${convFilter}) AS waiting_now,
       (SELECT count(*)::int FROM conversations c WHERE c.status = 'open' AND c.handler = 'bot' ${convFilter}) AS with_bot_now`,
  );
  const byOrigin = await one(
    `SELECT count(*) FILTER (WHERE m.sender_type = 'agent')::int AS agent, count(*) FILTER (WHERE m.sender_type = 'bot' AND m.metadata ? 'aiAgent')::int AS ai,
            count(*) FILTER (WHERE m.sender_type = 'bot' AND NOT m.metadata ? 'aiAgent')::int AS bot, count(*) FILTER (WHERE m.sender_type = 'campaign')::int AS campaign,
            count(*) FILTER (WHERE m.sender_type = 'system')::int AS system
       FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.direction = 'out' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter}`,
  );
  const ratings = (await db.query(
    `SELECT r.score, count(*)::int AS n FROM conversation_ratings r JOIN conversations c ON c.id = r.conversation_id
      WHERE r.created_at >= $1 AND r.created_at < $2 ${convFilter} GROUP BY r.score ORDER BY r.score`, params,
  )).rows;
  const ratingCount = ratings.reduce((a, r) => a + r.n, 0);
  const automation = await one(
    `SELECT (SELECT count(*)::int FROM bot_sessions s JOIN conversations c ON c.id = s.conversation_id WHERE s.started_at >= $1 AND s.started_at < $2 ${convFilter}) AS bot_sessions,
            (SELECT count(*)::int FROM bot_sessions s JOIN conversations c ON c.id = s.conversation_id WHERE s.started_at >= $1 AND s.started_at < $2 AND s.status = 'transferred' ${convFilter}) AS bot_transferred,
            (SELECT count(*)::int FROM conversation_events e JOIN conversations c ON c.id = e.conversation_id WHERE e.type = 'ai_started' AND e.created_at >= $1 AND e.created_at < $2 ${convFilter}) AS ai_conversations,
            (SELECT count(*)::int FROM conversation_events e JOIN conversations c ON c.id = e.conversation_id WHERE e.type = 'ai_handoff' AND e.created_at >= $1 AND e.created_at < $2 ${convFilter}) AS ai_handoffs`,
  );
  const daily = (await db.query(
    `WITH days AS (SELECT generate_series(($1::timestamptz AT TIME ZONE ${tz})::date, (($2::timestamptz AT TIME ZONE ${tz}) - interval '1 second')::date, interval '1 day')::date AS day)
        , cr AS (SELECT (c.created_at AT TIME ZONE ${tz})::date AS day, count(*)::int AS n FROM conversations c WHERE c.created_at >= $1 AND c.created_at < $2 ${convFilter} GROUP BY 1)
        , cl AS (SELECT (c.closed_at AT TIME ZONE ${tz})::date AS day, count(*)::int AS n FROM conversations c WHERE c.closed_at >= $1 AND c.closed_at < $2 ${convFilter} GROUP BY 1)
        , mi AS (SELECT (m.created_at AT TIME ZONE ${tz})::date AS day, count(*)::int AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id
                  WHERE m.direction = 'in' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter} GROUP BY 1)
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(cr.n, 0) AS created, COALESCE(cl.n, 0) AS closed, COALESCE(mi.n, 0) AS messages_in
       FROM days d LEFT JOIN cr ON cr.day = d.day LEFT JOIN cl ON cl.day = d.day LEFT JOIN mi ON mi.day = d.day ORDER BY d.day`, params,
  )).rows;
  const byHour = (await db.query(
    `SELECT extract(hour FROM m.created_at AT TIME ZONE ${tz})::int AS hour, count(*)::int AS n
       FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.direction = 'in' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter}
      GROUP BY 1 ORDER BY 1`, params,
  )).rows;
  return {
    totals, byOrigin, automation, daily,
    byHour: Array.from({ length: 24 }, (_, h) => byHour.find(r => r.hour === h)?.n ?? 0),
    ratings: { count: ratingCount, average: ratingCount ? Math.round((ratings.reduce((a, r) => a + r.score * r.n, 0) / ratingCount) * 10) / 10 : null, distribution: [1, 2, 3, 4, 5].map(s => ratings.find(r => r.score === s)?.n ?? 0) },
  };
}

async function agentsReport(db: Db, tenantId: string, f: Filter) {
  const { params, convFilter, tz } = await ctx(db, tenantId, f);
  return (await db.query(
    `SELECT u.id, u.name,
            (SELECT count(DISTINCT e.conversation_id)::int FROM conversation_events e JOIN conversations c ON c.id = e.conversation_id
              WHERE e.type = 'assigned' AND (e.data->>'userId')::uuid = u.id AND e.created_at >= $1 AND e.created_at < $2 ${convFilter}) AS assigned,
            (SELECT count(*)::int FROM conversations c WHERE c.closed_by = u.id AND c.closed_at >= $1 AND c.closed_at < $2 ${convFilter}) AS closed,
            (SELECT count(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.sender_user_id = u.id AND m.sender_type = 'agent' AND m.created_at >= $1 AND m.created_at < $2 ${convFilter}) AS messages,
            (SELECT round(extract(epoch FROM avg(c.first_response_at - COALESCE(c.assigned_at, c.created_at))))::int FROM conversations c
              WHERE c.assigned_user_id = u.id AND c.first_response_at IS NOT NULL AND c.created_at >= $1 AND c.created_at < $2 ${convFilter}) AS avg_first_response_sec,
            (SELECT round(extract(epoch FROM avg(c.closed_at - c.created_at)))::int FROM conversations c WHERE c.closed_by = u.id AND c.closed_at >= $1 AND c.closed_at < $2 ${convFilter}) AS avg_resolution_sec,
            (SELECT round(avg(r.score)::numeric, 1) FROM conversation_ratings r JOIN conversations c ON c.id = r.conversation_id WHERE r.agent_user_id = u.id AND r.created_at >= $1 AND r.created_at < $2 ${convFilter}) AS rating,
            (SELECT count(*)::int FROM conversations c WHERE c.assigned_user_id = u.id AND c.status = 'open') AS open_now
       FROM memberships ms JOIN users u ON u.id = ms.user_id
      WHERE ms.status = 'active' ${f.userId ? `AND u.id = $${params.indexOf(f.userId) + 1}` : ''}
      ORDER BY u.name`, params,
  )).rows.map(r => ({ ...r, rating: r.rating === null ? null : Number(r.rating) }));
}

async function departmentsReport(db: Db, tenantId: string, f: Filter) {
  const { params, convFilter, tz } = await ctx(db, tenantId, f);
  return (await db.query(
    `SELECT d.id, d.name,
            (SELECT count(*)::int FROM conversations c WHERE c.department_id = d.id AND c.created_at >= $1 AND c.created_at < $2 ${convFilter}) AS created,
            (SELECT count(*)::int FROM conversations c WHERE c.department_id = d.id AND c.closed_at >= $1 AND c.closed_at < $2 ${convFilter}) AS closed,
            (SELECT round(extract(epoch FROM avg(c.assigned_at - c.created_at)))::int FROM conversations c WHERE c.department_id = d.id AND c.assigned_at IS NOT NULL AND c.created_at >= $1 AND c.created_at < $2 ${convFilter}) AS avg_wait_sec,
            (SELECT round(extract(epoch FROM avg(c.closed_at - c.created_at)))::int FROM conversations c WHERE c.department_id = d.id AND c.closed_at >= $1 AND c.closed_at < $2 AND c.first_response_at IS NOT NULL ${convFilter}) AS avg_resolution_sec,
            (SELECT count(*)::int FROM conversations c WHERE c.department_id = d.id AND c.status = 'open' AND c.handler = 'waiting') AS waiting_now
       FROM departments d ${f.departmentId ? `WHERE d.id = $${params.indexOf(f.departmentId) + 1}` : ''} ORDER BY d.name`, params,
  )).rows;
}

async function crmReport(db: Db, tenantId: string, f: Filter) {
  const { params } = await ctx(db, tenantId, f);
  return (await db.query(
    `SELECT p.id, p.name,
            count(*) FILTER (WHERE d.created_at >= $1 AND d.created_at < $2)::int AS created,
            count(*) FILTER (WHERE d.status = 'won' AND d.closed_at >= $1 AND d.closed_at < $2)::int AS won,
            count(*) FILTER (WHERE d.status = 'lost' AND d.closed_at >= $1 AND d.closed_at < $2)::int AS lost,
            COALESCE(sum(d.value_cents) FILTER (WHERE d.status = 'won' AND d.closed_at >= $1 AND d.closed_at < $2), 0)::bigint AS won_cents,
            COALESCE(sum(d.value_cents) FILTER (WHERE d.status = 'open'), 0)::bigint AS open_cents
       FROM pipelines p LEFT JOIN deals d ON d.pipeline_id = p.id GROUP BY p.id, p.name ORDER BY p.name`, params.slice(0, 2),
  )).rows.map(r => ({ ...r, won_value: Number(r.won_cents) / 100, open_value: Number(r.open_cents) / 100, conversion: r.won + r.lost ? Math.round((r.won / (r.won + r.lost)) * 100) : null }));
}

const fmtDur = (s: number | null) => (s === null || s === undefined ? '' : `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m${String(s % 60).padStart(2, '0')}s`);

export async function reportRoutes(app: FastifyInstance) {
  const view = { preHandler: requireTenant('reports.view') };
  const advanced = async (req: FastifyRequest) => { const a = tenantAuth(req); await tdb(req, db => assertFeature(db, a.tenantId, 'reports')); };
  const adv = { preHandler: [requireTenant('reports.view'), advanced] };

  // Visão geral (também alimenta o Dashboard) — disponível em todos os planos.
  app.get('/api/reports/overview', view, async req => {
    const f = parse(filterSchema, req.query);
    const a = tenantAuth(req);
    return tdb(req, db => overview(db, a.tenantId, f));
  });
  app.get('/api/reports/agents', adv, async req => {
    const f = parse(filterSchema, req.query);
    const a = tenantAuth(req);
    return tdb(req, async db => ({ agents: await agentsReport(db, a.tenantId, f) }));
  });
  app.get('/api/reports/departments', adv, async req => {
    const f = parse(filterSchema, req.query);
    const a = tenantAuth(req);
    return tdb(req, async db => ({ departments: await departmentsReport(db, a.tenantId, f) }));
  });
  app.get('/api/reports/crm', adv, async req => {
    const f = parse(filterSchema, req.query);
    const a = tenantAuth(req);
    return tdb(req, async db => ({ pipelines: await crmReport(db, a.tenantId, f) }));
  });

  app.get('/api/reports/export', adv, async (req, res) => {
    const q = parse(filterSchema.extend({ type: z.enum(['daily', 'agents', 'departments', 'conversations', 'crm']) }), req.query);
    const a = tenantAuth(req);
    const csv = await tdb(req, async db => {
      if (q.type === 'daily') {
        const o = await overview(db, a.tenantId, q);
        return toCsv(['Dia', 'Conversas novas', 'Finalizadas', 'Mensagens recebidas'], o.daily.map(d => [d.day.split('-').reverse().join('/'), d.created, d.closed, d.messages_in]));
      }
      if (q.type === 'agents') {
        return toCsv(['Atendente', 'Conversas recebidas', 'Finalizadas', 'Mensagens enviadas', '1ª resposta (média)', 'Resolução (média)', 'Avaliação', 'Abertas agora'],
          (await agentsReport(db, a.tenantId, q)).map(r => [r.name, r.assigned, r.closed, r.messages, fmtDur(r.avg_first_response_sec), fmtDur(r.avg_resolution_sec), r.rating ?? '', r.open_now]));
      }
      if (q.type === 'departments') {
        return toCsv(['Departamento', 'Conversas novas', 'Finalizadas', 'Espera (média)', 'Resolução (média)', 'Aguardando agora'],
          (await departmentsReport(db, a.tenantId, q)).map(r => [r.name, r.created, r.closed, fmtDur(r.avg_wait_sec), fmtDur(r.avg_resolution_sec), r.waiting_now]));
      }
      if (q.type === 'crm') {
        return toCsv(['Pipeline', 'Criadas', 'Ganhas', 'Perdidas', 'Valor ganho (R$)', 'Em aberto (R$)', 'Conversão (%)'],
          (await crmReport(db, a.tenantId, q)).map(r => [r.name, r.created, r.won, r.lost, r.won_value.toFixed(2).replace('.', ','), r.open_value.toFixed(2).replace('.', ','), r.conversion ?? '']));
      }
      const { params, convFilter, tz } = await ctx(db, a.tenantId, q);
      const rows = (await db.query(
        `SELECT to_char(c.created_at AT TIME ZONE ${tz}, 'DD/MM/YYYY HH24:MI') AS created, to_char(c.closed_at AT TIME ZONE ${tz}, 'DD/MM/YYYY HH24:MI') AS closed, c.status, COALESCE(ct.name, ct.push_name) AS contact, ct.phone,
                d.name AS dept, u.name AS agent, w.name AS conn, extract(epoch FROM c.first_response_at - c.created_at)::int AS frt,
                (SELECT score FROM conversation_ratings r WHERE r.conversation_id = c.id ORDER BY r.created_at DESC LIMIT 1) AS rating
           FROM conversations c JOIN contacts ct ON ct.id = c.contact_id LEFT JOIN departments d ON d.id = c.department_id
           LEFT JOIN users u ON u.id = COALESCE(c.closed_by, c.assigned_user_id) LEFT JOIN wa_connections w ON w.id = c.connection_id
          WHERE c.created_at >= $1 AND c.created_at < $2 ${convFilter} ORDER BY c.created_at LIMIT 50000`, params,
      )).rows;
      return toCsv(['Início', 'Fim', 'Situação', 'Contato', 'Telefone', 'Departamento', 'Atendente', 'Número', '1ª resposta', 'Avaliação'],
        rows.map(r => [r.created ?? '', r.closed ?? '', r.status === 'open' ? 'aberta' : 'finalizada', r.contact ?? '', r.phone ?? '', r.dept ?? '', r.agent ?? '', r.conn ?? '', fmtDur(r.frt), r.rating ?? '']));
    });
    const name = `relatorio-${q.type}-${q.from}_${q.to}.csv`;
    return res.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}"`).send(csv);
  });
}
