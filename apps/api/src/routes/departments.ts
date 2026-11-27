import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { attendanceSettingsSchema, DEFAULT_ATTENDANCE, hexColor } from '@plataforma/shared';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { publishTenant } from '../lib/realtime-bus.js';
import { onlineUsers } from '../services/presence.js';
import { clientInfo, parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Horário no formato HH:MM');
const hours = z.partialRecord(z.enum(['0', '1', '2', '3', '4', '5', '6']), z.array(z.tuple([time, time])).max(4)).nullable();

const deptBody = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).default(''),
  color: hexColor.default('#6366f1'),
  managerUserId: z.string().uuid().nullable().default(null),
  distribution: z.enum(['manual', 'least_busy', 'round_robin']).default('least_busy'),
  maxPerAgent: z.number().int().min(1).max(500).nullable().default(null),
  businessHours: hours.default(null),
  waitingMessage: z.string().trim().max(1000).nullable().default(null),
  awayMessage: z.string().trim().max(1000).nullable().default(null),
  active: z.boolean().default(true),
  memberIds: z.array(z.string().uuid()).max(500).default([]),
});

export async function departmentRoutes(app: FastifyInstance) {
  const manage = { preHandler: requireTenant('team.manage') };

  app.get('/api/departments', { preHandler: requireTenant() }, async req => tdb(req, async db => ({
    departments: (await db.query(
      `SELECT d.*, u.name AS manager_name,
              COALESCE((SELECT json_agg(json_build_object('id', dm.user_id, 'name', mu.name)) FROM department_members dm JOIN users mu ON mu.id = dm.user_id WHERE dm.department_id = d.id), '[]') AS members,
              (SELECT count(*)::int FROM conversations c WHERE c.department_id = d.id AND c.status = 'open' AND c.handler = 'waiting') AS waiting
         FROM departments d LEFT JOIN users u ON u.id = d.manager_user_id
        ORDER BY d.sort_order, d.name`,
    )).rows,
  })));

  async function saveMembers(db: any, tenantId: string, deptId: string, memberIds: string[]) {
    // Só pessoas da própria empresa (o RLS de memberships garante).
    const valid = (await db.query('SELECT user_id FROM memberships WHERE user_id = ANY($1)', [memberIds])).rows.map((r: any) => r.user_id);
    if (valid.length !== new Set(memberIds).size) throw badRequest('Há pessoas que não fazem parte da equipe.');
    await db.query('DELETE FROM department_members WHERE department_id = $1 AND NOT user_id = ANY($2)', [deptId, valid]);
    for (const u of valid) {
      await db.query('INSERT INTO department_members (department_id, user_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [deptId, u, tenantId]);
    }
  }

  app.post('/api/departments', manage, async (req, res) => {
    const b = parse(deptBody, req.body);
    const info = clientInfo(req);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const r = (await db.query(
        `INSERT INTO departments (tenant_id, name, description, color, manager_user_id, distribution, max_per_agent, business_hours, waiting_message, away_message, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [auth.tenantId, b.name, b.description, b.color, b.managerUserId, b.distribution, b.maxPerAgent, b.businessHours ? JSON.stringify(b.businessHours) : null, b.waitingMessage, b.awayMessage, b.active],
      ).catch(err => { if (err.code === '23505') throw conflict('Já existe um departamento com este nome.'); throw err; })).rows[0];
      await saveMembers(db, auth.tenantId, r.id, b.memberIds);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'department.created', targetType: 'department', targetId: r.id, ...info, metadata: { name: b.name } });
      return { id: r.id };
    });
    await publishTenant(auth.tenantId, 'departments.changed', {}, 'tenant');
    return res.code(201).send(out);
  });

  app.put('/api/departments/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(deptBody, req.body);
    const info = clientInfo(req);
    const auth = tenantAuth(req);
    await tdb(req, async db => {
      const r = await db.query(
        `UPDATE departments SET name = $2, description = $3, color = $4, manager_user_id = $5, distribution = $6, max_per_agent = $7,
                business_hours = $8, waiting_message = $9, away_message = $10, active = $11 WHERE id = $1`,
        [id, b.name, b.description, b.color, b.managerUserId, b.distribution, b.maxPerAgent, b.businessHours ? JSON.stringify(b.businessHours) : null, b.waitingMessage, b.awayMessage, b.active],
      ).catch(err => { if (err.code === '23505') throw conflict('Já existe um departamento com este nome.'); throw err; });
      if (!r.rowCount) throw notFound('Departamento não encontrado.');
      await saveMembers(db, auth.tenantId, id, b.memberIds);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'department.updated', targetType: 'department', targetId: id, ...info, metadata: { name: b.name, members: b.memberIds.length } });
    });
    await publishTenant(auth.tenantId, 'departments.changed', {}, 'tenant');
    return { ok: true };
  });

  app.delete('/api/departments/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    const auth = tenantAuth(req);
    await tdb(req, async db => {
      const open = (await db.query(`SELECT count(*)::int AS n FROM conversations WHERE department_id = $1 AND status = 'open'`, [id])).rows[0].n;
      if (open) throw conflict(`Há ${open} conversa(s) aberta(s) neste departamento. Transfira ou finalize antes de excluir.`);
      const r = await db.query('DELETE FROM departments WHERE id = $1 RETURNING name', [id]);
      if (!r.rowCount) throw notFound('Departamento não encontrado.');
      await db.query(`UPDATE tenants SET settings = jsonb_set(settings, '{attendance,defaultDepartmentId}', 'null') WHERE settings->'attendance'->>'defaultDepartmentId' = $1`, [id]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'department.deleted', targetType: 'department', targetId: id, ...info, metadata: { name: r.rows[0].name } });
    });
    await publishTenant(auth.tenantId, 'departments.changed', {}, 'tenant');
    return { ok: true };
  });

  // ---------------------------------------------------------------- atendentes (para transferir / ver quem está online)
  app.get('/api/agents', { preHandler: requireTenant('conversations.view') }, async req => {
    const auth = tenantAuth(req);
    const online = await onlineUsers(auth.tenantId);
    return tdb(req, async db => {
      const rows = (await db.query(
        `SELECT u.id, u.name, r.name AS role_name, COALESCE(s.availability, 'available') AS availability,
                (SELECT count(*)::int FROM conversations c WHERE c.assigned_user_id = u.id AND c.status = 'open') AS open_conversations,
                COALESCE((SELECT array_agg(dm.department_id) FROM department_members dm WHERE dm.user_id = u.id), '{}') AS department_ids
           FROM memberships m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id
           LEFT JOIN agent_status s ON s.user_id = u.id
          WHERE m.status = 'active'
            AND (r.key = 'admin' OR (('conversations.reply' = ANY(r.permissions) OR 'conversations.reply' = ANY(m.extra_permissions)) AND NOT 'conversations.reply' = ANY(m.revoked_permissions)))
          ORDER BY u.name`,
      )).rows;
      return { agents: rows.map(r => ({ ...r, online: online.has(r.id) })) };
    });
  });

  app.get('/api/me/availability', { preHandler: requireTenant() }, async req => tdb(req, async (db, auth) => ({
    availability: (await db.query('SELECT availability FROM agent_status WHERE user_id = $1', [auth.userId])).rows[0]?.availability ?? 'available',
  })));

  app.put('/api/me/availability', { preHandler: requireTenant() }, async req => {
    const { availability } = parse(z.object({ availability: z.enum(['available', 'paused']) }), req.body);
    const auth = tenantAuth(req);
    await tdb(req, async db => {
      await db.query(
        `INSERT INTO agent_status (tenant_id, user_id, availability) VALUES ($1,$2,$3)
         ON CONFLICT (tenant_id, user_id) DO UPDATE SET availability = EXCLUDED.availability, updated_at = now()`,
        [auth.tenantId, auth.userId, availability],
      );
    });
    await publishTenant(auth.tenantId, 'agents.changed', { userId: auth.userId, availability }, 'tenant');
    return { availability };
  });

  // ---------------------------------------------------------------- configurações de atendimento
  app.get('/api/settings/attendance', { preHandler: requireTenant('settings.manage') }, async req => tdb(req, async (db, auth) => {
    const s = (await db.query('SELECT settings FROM tenants WHERE id = $1', [auth.tenantId])).rows[0].settings;
    return { ...DEFAULT_ATTENDANCE, ...(s?.attendance ?? {}) };
  }));

  app.put('/api/settings/attendance', { preHandler: requireTenant('settings.manage') }, async req => {
    const b = parse(attendanceSettingsSchema, req.body);
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      if (b.defaultDepartmentId && !(await db.query('SELECT 1 FROM departments WHERE id = $1 AND active', [b.defaultDepartmentId])).rowCount) {
        throw badRequest('Departamento padrão inválido ou inativo.');
      }
      await db.query(`UPDATE tenants SET settings = jsonb_set(settings, '{attendance}', $2::jsonb) WHERE id = $1`, [auth.tenantId, JSON.stringify(b)]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'settings.attendance_updated', ...info, metadata: b });
      return b;
    });
  });
}
