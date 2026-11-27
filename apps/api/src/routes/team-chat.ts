import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/pool.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { publishTenant, publishUsers } from '../lib/realtime-bus.js';
import type { TenantAuth } from '../services/auth.js';
import { parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';

// Chat interno da equipe (não sai para o WhatsApp): canal geral, grupos e conversas diretas.
// O canal geral é de todos os funcionários ativos; grupos e diretas só de quem participa.
// Em tempo real: canal geral vai para a empresa toda; grupos/diretas só para os participantes.

const idParam = z.object({ id: z.string().uuid() });
const guard = { preHandler: requireTenant() };

interface Channel { id: string; kind: 'general' | 'group' | 'direct'; name: string; tenant_id: string }

async function ensureGeneral(db: Db, tenantId: string): Promise<Channel> {
  await db.query(`INSERT INTO team_channels (tenant_id, kind, name) VALUES ($1, 'general', 'Geral') ON CONFLICT DO NOTHING`, [tenantId]);
  return (await db.query(`SELECT * FROM team_channels WHERE kind = 'general'`)).rows[0];
}

/** Canal que o usuário pode usar (ou erro). */
async function accessible(db: Db, auth: TenantAuth, channelId: string): Promise<Channel> {
  const c = (await db.query('SELECT * FROM team_channels WHERE id = $1', [channelId])).rows[0] as Channel | undefined;
  if (!c) throw notFound('Canal não encontrado.');
  if (c.kind !== 'general' && !(await db.query('SELECT 1 FROM team_channel_members WHERE channel_id = $1 AND user_id = $2', [c.id, auth.userId])).rowCount) {
    throw notFound('Canal não encontrado.');
  }
  return c;
}

async function memberIds(db: Db, c: Channel): Promise<string[]> {
  if (c.kind === 'general') return [];
  return (await db.query('SELECT user_id FROM team_channel_members WHERE channel_id = $1', [c.id])).rows.map(r => r.user_id);
}

const MSG_SELECT = `SELECT m.id, m.channel_id, m.user_id, u.name AS user_name, m.body, m.conversation_id, m.created_at, m.edited_at, m.deleted_at,
    COALESCE(ct.name, ct.push_name) AS conv_contact
  FROM team_messages m LEFT JOIN users u ON u.id = m.user_id
  LEFT JOIN conversations cv ON cv.id = m.conversation_id LEFT JOIN contacts ct ON ct.id = cv.contact_id`;
const msgDto = (r: any) => ({
  id: Number(r.id), channelId: r.channel_id, userId: r.user_id, userName: r.user_name ?? 'Ex-funcionário',
  body: r.deleted_at ? null : r.body, deleted: !!r.deleted_at, edited: !!r.edited_at, createdAt: r.created_at,
  conversation: r.conversation_id ? { id: r.conversation_id, contactName: r.conv_contact } : null,
});

async function publish(db: Db, tenantId: string, c: Channel, event: string, data: unknown) {
  if (c.kind === 'general') await publishTenant(tenantId, event, data, 'tenant');
  else await publishUsers(tenantId, event, data, await memberIds(db, c));
}

export async function teamChatRoutes(app: FastifyInstance) {
  app.get('/api/team-chat/channels', guard, async req => tdb(req, async (db, auth) => {
    await ensureGeneral(db, auth.tenantId);
    const rows = (await db.query(
      `SELECT c.id, c.kind, c.name, c.last_message_at,
              (SELECT string_agg(u.name, ', ' ORDER BY u.name) FROM team_channel_members m JOIN users u ON u.id = m.user_id
                WHERE m.channel_id = c.id AND m.user_id <> $1) AS others,
              (SELECT m2.user_id FROM team_channel_members m2 WHERE m2.channel_id = c.id AND m2.user_id <> $1 LIMIT 1) AS other_id,
              (SELECT count(*)::int FROM team_messages t WHERE t.channel_id = c.id AND t.deleted_at IS NULL AND (t.user_id IS DISTINCT FROM $1)
                  AND t.id > COALESCE((SELECT last_read_id FROM team_reads r WHERE r.channel_id = c.id AND r.user_id = $1), 0)) AS unread,
              (SELECT left(t.body, 120) FROM team_messages t WHERE t.channel_id = c.id AND t.deleted_at IS NULL ORDER BY t.id DESC LIMIT 1) AS last_body
         FROM team_channels c
        WHERE c.kind = 'general' OR EXISTS (SELECT 1 FROM team_channel_members m WHERE m.channel_id = c.id AND m.user_id = $1)
        ORDER BY (c.kind = 'general') DESC, c.last_message_at DESC NULLS LAST, c.created_at DESC`, [auth.userId],
    )).rows;
    return {
      channels: rows.map(r => ({
        id: r.id, kind: r.kind, name: r.kind === 'direct' ? (r.others ?? 'Conversa') : r.name, otherUserId: r.kind === 'direct' ? r.other_id : null,
        members: r.kind === 'group' ? r.others : null, unread: r.unread, lastMessage: r.last_body, lastMessageAt: r.last_message_at,
      })),
    };
  }));

  // Conversa direta com um colega (cria na primeira vez).
  app.post('/api/team-chat/direct', guard, async req => {
    const { userId } = parse(z.object({ userId: z.string().uuid() }), req.body);
    return tdb(req, async (db, auth) => {
      if (userId === auth.userId) throw badRequest('Escolha outra pessoa.');
      if (!(await db.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND status = 'active'`, [userId])).rowCount) throw notFound('Funcionário não encontrado.');
      const key = [auth.userId, userId].sort().join(':');
      const c = (await db.query(
        `INSERT INTO team_channels (tenant_id, kind, direct_key, created_by) VALUES ($1, 'direct', $2, $3)
         ON CONFLICT (tenant_id, direct_key) WHERE kind = 'direct' DO UPDATE SET direct_key = EXCLUDED.direct_key RETURNING id`,
        [auth.tenantId, key, auth.userId],
      )).rows[0];
      for (const u of [auth.userId, userId]) {
        await db.query('INSERT INTO team_channel_members (channel_id, user_id, tenant_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [c.id, u, auth.tenantId]);
      }
      return { id: c.id };
    });
  });

  app.post('/api/team-chat/groups', guard, async (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(2).max(60), userIds: z.array(z.string().uuid()).min(1).max(100) }), req.body);
    const out = await tdb(req, async (db, auth) => {
      const ids = [...new Set([auth.userId, ...b.userIds])];
      const ok = (await db.query(`SELECT count(DISTINCT user_id)::int AS n FROM memberships WHERE status = 'active' AND user_id = ANY($1::uuid[])`, [ids])).rows[0].n;
      if (ok !== ids.length) throw badRequest('Algum funcionário escolhido não está ativo.');
      const c = (await db.query(`INSERT INTO team_channels (tenant_id, kind, name, created_by) VALUES ($1, 'group', $2, $3) RETURNING *`, [auth.tenantId, b.name, auth.userId])).rows[0];
      for (const u of ids) await db.query('INSERT INTO team_channel_members (channel_id, user_id, tenant_id) VALUES ($1,$2,$3)', [c.id, u, auth.tenantId]);
      await publishUsers(auth.tenantId, 'teamchat.channels', {}, ids);
      return { id: c.id };
    });
    return res.code(201).send(out);
  });

  app.post('/api/team-chat/channels/:id/leave', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async (db, auth) => {
      const c = await accessible(db, auth, id);
      if (c.kind !== 'group') throw badRequest('Só é possível sair de grupos.');
      await db.query('DELETE FROM team_channel_members WHERE channel_id = $1 AND user_id = $2', [id, auth.userId]);
      return { ok: true };
    });
  });

  app.get('/api/team-chat/channels/:id/messages', guard, async req => {
    const { id } = parse(idParam, req.params);
    const q = parse(z.object({ before: z.coerce.number().int().positive().optional() }), req.query);
    return tdb(req, async (db, auth) => {
      await accessible(db, auth, id);
      const rows = (await db.query(`${MSG_SELECT} WHERE m.channel_id = $1 AND ($2::bigint IS NULL OR m.id < $2) ORDER BY m.id DESC LIMIT 50`, [id, q.before ?? null])).rows;
      return { messages: rows.reverse().map(msgDto), hasMore: rows.length === 50 };
    });
  });

  app.post('/api/team-chat/channels/:id/messages', guard, async (req, res) => {
    const { id } = parse(idParam, req.params);
    const b = parse(z.object({ body: z.string().trim().min(1).max(4000), conversationId: z.string().uuid().nullable().default(null) }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const c = await accessible(db, auth, id);
      if (b.conversationId && !(await db.query('SELECT 1 FROM conversations WHERE id = $1', [b.conversationId])).rowCount) throw badRequest('Conversa não encontrada.');
      const r = (await db.query(
        'INSERT INTO team_messages (tenant_id, channel_id, user_id, body, conversation_id) VALUES ($1,$2,$3,$4,$5) RETURNING id', [auth.tenantId, id, auth.userId, b.body, b.conversationId],
      )).rows[0];
      await db.query('UPDATE team_channels SET last_message_at = now() WHERE id = $1', [id]);
      await db.query(
        `INSERT INTO team_reads (channel_id, user_id, tenant_id, last_read_id) VALUES ($1,$2,$3,$4)
         ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_id = GREATEST(team_reads.last_read_id, EXCLUDED.last_read_id)`, [id, auth.userId, auth.tenantId, r.id],
      );
      const dto = msgDto((await db.query(`${MSG_SELECT} WHERE m.id = $1`, [r.id])).rows[0]);
      return { c, dto };
    });
    await tdb(req, db => publish(db, auth.tenantId, out.c, 'teamchat.message', out.dto));
    return res.code(201).send(out.dto);
  });

  app.post('/api/team-chat/channels/:id/read', guard, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async (db, auth) => {
      await accessible(db, auth, id);
      await db.query(
        `INSERT INTO team_reads (channel_id, user_id, tenant_id, last_read_id)
         VALUES ($1,$2,$3, COALESCE((SELECT max(id) FROM team_messages WHERE channel_id = $1), 0))
         ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_id = EXCLUDED.last_read_id`, [id, auth.userId, auth.tenantId],
      );
      return { ok: true };
    });
  });

  // Editar/apagar só a própria mensagem.
  app.patch('/api/team-chat/messages/:id', guard, async req => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params);
    const b = parse(z.object({ body: z.string().trim().min(1).max(4000) }), req.body);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const m = (await db.query('SELECT * FROM team_messages WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
      if (!m) throw notFound('Mensagem não encontrada.');
      if (m.user_id !== auth.userId) throw forbidden('Só quem escreveu pode editar.');
      await db.query('UPDATE team_messages SET body = $2, edited_at = now() WHERE id = $1', [id, b.body]);
      return { c: await accessible(db, auth, m.channel_id), dto: msgDto((await db.query(`${MSG_SELECT} WHERE m.id = $1`, [id])).rows[0]) };
    });
    await tdb(req, db => publish(db, auth.tenantId, out.c, 'teamchat.updated', out.dto));
    return out.dto;
  });

  app.delete('/api/team-chat/messages/:id', guard, async req => {
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params);
    const auth = tenantAuth(req);
    const out = await tdb(req, async db => {
      const m = (await db.query('SELECT * FROM team_messages WHERE id = $1 AND deleted_at IS NULL', [id])).rows[0];
      if (!m) throw notFound('Mensagem não encontrada.');
      if (m.user_id !== auth.userId && !auth.permissions.has('team.manage')) throw forbidden('Só quem escreveu (ou quem gerencia a equipe) pode apagar.');
      await db.query('UPDATE team_messages SET deleted_at = now() WHERE id = $1', [id]);
      return { c: await accessible(db, auth, m.channel_id).catch(async () => (await db.query('SELECT * FROM team_channels WHERE id = $1', [m.channel_id])).rows[0]), dto: msgDto((await db.query(`${MSG_SELECT} WHERE m.id = $1`, [id])).rows[0]) };
    });
    await tdb(req, db => publish(db, auth.tenantId, out.c, 'teamchat.updated', out.dto));
    return { ok: true };
  });

  // Total de não lidas (para o ícone no menu).
  app.get('/api/team-chat/unread', guard, async req => tdb(req, async (db, auth) => ({
    unread: (await db.query(
      `SELECT count(*)::int AS n FROM team_messages t JOIN team_channels c ON c.id = t.channel_id
        WHERE t.deleted_at IS NULL AND t.user_id IS DISTINCT FROM $1
          AND (c.kind = 'general' OR EXISTS (SELECT 1 FROM team_channel_members m WHERE m.channel_id = c.id AND m.user_id = $1))
          AND t.id > COALESCE((SELECT last_read_id FROM team_reads r WHERE r.channel_id = c.id AND r.user_id = $1), 0)`, [auth.userId],
    )).rows[0].n,
  })));
}
