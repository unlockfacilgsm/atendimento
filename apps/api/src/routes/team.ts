import { patchSchema } from '../lib/zod.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ALL_PERMISSIONS, emailSchema, passwordSchema, type Permission } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { hashPassword, randomToken, temporaryPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';
import { assertLimit } from '../services/limits.js';
import { invalidateAuthCache } from '../services/auth.js';
import { clientInfo, parse, requireTenant, tdb } from '../http/guards.js';
import { assertCanGrantRole, assertCanManageMember, denyAccessChange, isAdminActor, missingPermissions } from '../services/team-guard.js';

const permList = z.array(z.enum(ALL_PERMISSIONS as [Permission, ...Permission[]])).max(ALL_PERMISSIONS.length);
const idParam = z.object({ id: z.string().uuid() });

async function activeAdminCount(db: Db): Promise<number> {
  return (await db.query(
    `SELECT count(*)::int AS n FROM memberships m JOIN roles r ON r.id = m.role_id WHERE r.key = 'admin' AND m.status = 'active'`,
  )).rows[0].n;
}

async function loadMember(db: Db, id: string) {
  const m = (await db.query(
    `SELECT m.*, r.key AS role_key FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.id = $1`, [id],
  )).rows[0];
  if (!m) throw notFound('Funcionário não encontrado.');
  return m;
}

export async function teamRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireTenant('team.manage') };

  // ------------------------------------------------------------- funcionários
  app.get('/api/team/members', guard, async req => tdb(req, async db => {
    const rows = (await db.query(
      `SELECT m.id, m.user_id, m.status, m.is_owner, m.extra_permissions, m.revoked_permissions, m.created_at,
              u.name, u.email, u.last_login_at, u.must_change_password,
              r.id AS role_id, r.key AS role_key, r.name AS role_name,
              (SELECT count(*)::int FROM sessions s WHERE s.user_id = m.user_id AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions,
              (SELECT max(s.last_used_at) FROM sessions s WHERE s.user_id = m.user_id) AS last_seen_at
         FROM memberships m JOIN users u ON u.id = m.user_id JOIN roles r ON r.id = m.role_id
        ORDER BY m.status, u.name`,
    )).rows;
    return { members: rows };
  }));

  app.post('/api/team/members', guard, async (req, reply) => {
    const body = parse(z.object({
      name: z.string().trim().min(2).max(120),
      email: emailSchema,
      roleId: z.string().uuid(),
      password: passwordSchema.optional(),
    }), req.body);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      await assertLimit(db, auth.tenantId, 'users');
      const role = (await db.query('SELECT id, key, permissions FROM roles WHERE id = $1', [body.roleId])).rows[0];
      if (!role) throw badRequest('Papel inválido.');
      await assertCanGrantRole(db, auth, info, role, [], null, 'member_add');
      const password = body.password ?? temporaryPassword();
      const u = (await db.query('SELECT * FROM find_or_create_user($1, $2, $3)', [body.email, body.name, await hashPassword(password)])).rows[0];
      const exists = (await db.query('SELECT 1 FROM memberships WHERE user_id = $1', [u.user_id])).rowCount;
      if (exists) throw conflict('Esta pessoa já faz parte da equipe.');
      const m = (await db.query(
        `INSERT INTO memberships (tenant_id, user_id, role_id) VALUES ($1,$2,$3) RETURNING id`,
        [auth.tenantId, u.user_id, role.id],
      )).rows[0];
      await audit(db, {
        tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.member_added',
        targetType: 'membership', targetId: m.id, ...info, metadata: { email: body.email, role: role.key, existingAccount: !u.created },
      });
      // Senha só é devolvida (uma única vez) quando a conta foi criada agora.
      return { id: m.id as string, existingAccount: !u.created, temporaryPassword: u.created && !body.password ? password : undefined };
    });
    // Responde só depois do COMMIT.
    return reply.code(201).send(out);
  });

  app.patch('/api/team/members/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({
      roleId: z.string().uuid().optional(),
      status: z.enum(['active', 'disabled']).optional(),
      extraPermissions: permList.optional(),
      revokedPermissions: permList.optional(),
    }), req.body);
    const info = clientInfo(req);
    const result = await tdb(req, async (db, auth) => {
      const m = await loadMember(db, id);
      // Regras de concessão (F-01): nunca o próprio acesso, proprietário/admins protegidos, nada acima do ator.
      await assertCanManageMember(db, auth, info, m, 'member_update');
      let newRoleKey = m.role_key;
      let newRole: { id: string; key: string; permissions: string[] } | null = null;
      if (body.roleId) {
        newRole = (await db.query('SELECT id, key, permissions FROM roles WHERE id = $1', [body.roleId])).rows[0];
        if (!newRole) throw badRequest('Papel inválido.');
        newRoleKey = newRole.key;
      }
      if (newRole || body.extraPermissions) {
        const roleForGrant = newRole ?? { id: m.role_id, key: m.role_key };
        await assertCanGrantRole(db, auth, info, roleForGrant, body.extraPermissions ?? m.extra_permissions ?? [], id, 'member_update');
      }
      if (m.is_owner && newRoleKey !== 'admin') throw badRequest('O proprietário da conta precisa continuar Administrador.');
      const losesAdmin = m.role_key === 'admin' && m.status === 'active' && (newRoleKey !== 'admin' || body.status === 'disabled');
      if (losesAdmin && (await activeAdminCount(db)) <= 1) throw badRequest('A empresa precisa de pelo menos um Administrador ativo.');
      if (body.status === 'active' && m.status !== 'active') await assertLimit(db, auth.tenantId, 'users');

      await db.query(
        `UPDATE memberships SET role_id = COALESCE($2, role_id), status = COALESCE($3, status),
                extra_permissions = COALESCE($4, extra_permissions), revoked_permissions = COALESCE($5, revoked_permissions)
          WHERE id = $1`,
        [id, body.roleId ?? null, body.status ?? null, body.extraPermissions ?? null, body.revokedPermissions ?? null],
      );
      if (body.status === 'disabled') {
        await db.query(`UPDATE sessions SET revoked_at = now(), revoked_reason = 'member_disabled' WHERE user_id = $1 AND revoked_at IS NULL`, [m.user_id]);
      }
      await audit(db, {
        tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.member_updated',
        targetType: 'membership', targetId: id, ...info, metadata: body,
      });
      return { ok: true };
    });
    invalidateAuthCache();
    return result;
  });

  app.post('/api/team/members/:id/reset-password', guard, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      const m = await loadMember(db, id);
      if (m.user_id === auth.userId) throw badRequest('Para trocar a sua senha, use "Minha conta".');
      await assertCanManageMember(db, auth, info, m, 'password_reset');
      const password = temporaryPassword();
      const r = (await db.query('SELECT admin_reset_password($1, $2) AS r', [m.user_id, await hashPassword(password)])).rows[0].r;
      if (r === 'shared_identity') {
        throw forbidden('Esta pessoa também acessa outra empresa. Por segurança, só ela pode trocar a própria senha.', 'shared_identity');
      }
      if (r !== 'ok') throw notFound('Funcionário não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.password_reset', targetType: 'membership', targetId: id, ...info });
      return { temporaryPassword: password };
    });
    invalidateAuthCache();
    return out;
  });

  // Desconexão administrativa: derruba todas as sessões da pessoa nesta empresa.
  app.post('/api/team/members/:id/revoke-sessions', guard, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      const m = await loadMember(db, id);
      if (m.user_id !== auth.userId) await assertCanManageMember(db, auth, info, m, 'sessions_revoke');
      const r = await db.query(
        `UPDATE sessions SET revoked_at = now(), revoked_reason = 'admin_disconnect' WHERE user_id = $1 AND revoked_at IS NULL`, [m.user_id],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.sessions_revoked', targetType: 'membership', targetId: id, ...info, metadata: { count: r.rowCount } });
      return { revoked: r.rowCount };
    });
    invalidateAuthCache();
    return out;
  });

  app.get('/api/team/members/:id/sessions', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => {
      const m = await loadMember(db, id);
      const rows = (await db.query(
        `SELECT id, ip, user_agent, created_at, last_used_at, expires_at, revoked_at, revoked_reason
           FROM sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`, [m.user_id],
      )).rows;
      return { sessions: rows };
    });
  });

  // ------------------------------------------------------------- papéis
  app.get('/api/team/roles', { preHandler: requireTenant() }, async req => tdb(req, async db => {
    const rows = (await db.query(
      `SELECT r.*, (SELECT count(*)::int FROM memberships m WHERE m.role_id = r.id) AS members
         FROM roles r ORDER BY r.is_system DESC, r.name`,
    )).rows;
    return { roles: rows };
  }));

  const roleBody = z.object({
    name: z.string().trim().min(2).max(60),
    description: z.string().trim().max(300).default(''),
    permissions: permList,
  });

  app.post('/api/team/roles', guard, async (req, reply) => {
    const body = parse(roleBody, req.body);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      const missing = missingPermissions(auth, body.permissions);
      if (missing.length) await denyAccessChange(auth, info, 'role_create', null, `grant_more:${missing.join(',')}`, `Você não pode criar um papel com acessos que não tem (${missing.length} permissão(ões)).`);
      const r = (await db.query(
        `INSERT INTO roles (tenant_id, key, name, description, permissions) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [auth.tenantId, `custom_${randomToken(6).toLowerCase()}`, body.name, body.description, body.permissions],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.role_created', targetType: 'role', targetId: r.id, ...info, metadata: body });
      return { id: r.id as string };
    });
    return reply.code(201).send(out);
  });

  app.patch('/api/team/roles/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const body = parse(patchSchema(roleBody), req.body);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      const role = (await db.query('SELECT * FROM roles WHERE id = $1', [id])).rows[0];
      if (!role) throw notFound('Papel não encontrado.');
      if (role.key === 'admin' && body.permissions) throw badRequest('As permissões do Administrador não podem ser alteradas.');
      if (!isAdminActor(auth)) {
        if (role.key === 'admin') await denyAccessChange(auth, info, 'role_update', id, 'admin_role', 'Só um Administrador pode alterar o papel de Administrador.');
        if (role.key === auth.roleKey) await denyAccessChange(auth, info, 'role_update', id, 'own_role', 'Você não pode alterar o papel que você mesmo usa. Peça a um Administrador.');
        // Quem não tem uma permissão não pode nem dá-la nem tirá-la de um papel.
        const changed = body.permissions ? [...body.permissions.filter((p: string) => !role.permissions.includes(p)), ...role.permissions.filter((p: string) => !body.permissions!.includes(p as Permission))] : [];
        const missing = missingPermissions(auth, changed);
        if (missing.length) await denyAccessChange(auth, info, 'role_update', id, `grant_more:${missing.join(',')}`, `Você não pode mexer em acessos que não tem (${missing.length} permissão(ões)).`);
      }
      await db.query(
        `UPDATE roles SET name = COALESCE($2, name), description = COALESCE($3, description), permissions = COALESCE($4, permissions) WHERE id = $1`,
        [id, body.name ?? null, body.description ?? null, body.permissions ?? null],
      );
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.role_updated', targetType: 'role', targetId: id, ...info, metadata: body });
      return { ok: true };
    });
    invalidateAuthCache();
    return out;
  });

  app.delete('/api/team/roles/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      const role = (await db.query('SELECT * FROM roles WHERE id = $1', [id])).rows[0];
      if (!role) throw notFound('Papel não encontrado.');
      if (role.is_system) throw badRequest('Papéis padrão não podem ser excluídos.');
      if (!isAdminActor(auth)) {
        const missing = missingPermissions(auth, role.permissions);
        if (missing.length || role.key === auth.roleKey) await denyAccessChange(auth, info, 'role_delete', id, 'not_allowed', 'Você não pode excluir este papel. Peça a um Administrador.');
      }
      const used = (await db.query('SELECT 1 FROM memberships WHERE role_id = $1 LIMIT 1', [id])).rowCount;
      if (used) throw conflict('Há funcionários com este papel. Troque o papel deles antes de excluir.');
      await db.query('DELETE FROM roles WHERE id = $1', [id]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.role_deleted', targetType: 'role', targetId: id, ...info, metadata: { name: role.name } });
      return { ok: true };
    });
  });
}
