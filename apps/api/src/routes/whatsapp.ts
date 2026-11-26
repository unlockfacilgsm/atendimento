import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import QRCode from 'qrcode';
import { config } from '../config.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { redis } from '../lib/redis.js';
import { nudgeWorkers, publishTenant } from '../lib/realtime-bus.js';
import { assertLimit } from '../services/limits.js';
import { qrKey } from '../wa/manager.js';
import { clientInfo, parse, requireTenant, tdb } from '../http/guards.js';

const idParam = z.object({ id: z.string().uuid() });

const CONN_COLUMNS = `id, name, phone, status, desired_state, last_error, connected_at, created_at,
  (lease_until IS NOT NULL AND lease_until > now()) AS running`;

export async function whatsappRoutes(app: FastifyInstance) {
  const manage = { preHandler: requireTenant('whatsapp.manage') };

  // Situação resumida dos números: para todos que atendem (faixa "WhatsApp desconectado").
  app.get('/api/whatsapp/status', { preHandler: requireTenant('conversations.view') }, async req => tdb(req, async db => ({
    connections: (await db.query('SELECT id, name, phone, status FROM wa_connections ORDER BY created_at')).rows,
  })));

  app.get('/api/whatsapp/connections', manage, async req => tdb(req, async db => ({
    connections: (await db.query(`SELECT ${CONN_COLUMNS} FROM wa_connections ORDER BY created_at`)).rows,
    driver: config.waDriver,
  })));

  app.post('/api/whatsapp/connections', manage, async (req, reply) => {
    const { name } = parse(z.object({ name: z.string().trim().min(2).max(60) }), req.body);
    const info = clientInfo(req);
    const out = await tdb(req, async (db, auth) => {
      await assertLimit(db, auth.tenantId, 'whatsapp_numbers');
      const r = (await db.query(
        `INSERT INTO wa_connections (tenant_id, name, desired_state) VALUES ($1,$2,'connected') RETURNING ${CONN_COLUMNS}`, [auth.tenantId, name],
      )).rows[0];
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'whatsapp.connection_created', targetType: 'wa_connection', targetId: r.id, ...info, metadata: { name } });
      return r;
    });
    await nudgeWorkers(out.id);
    return reply.code(201).send(out);
  });

  app.get('/api/whatsapp/connections/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const conn = await tdb(req, async db => (await db.query(`SELECT ${CONN_COLUMNS} FROM wa_connections WHERE id = $1`, [id])).rows[0]);
    if (!conn) throw notFound('Número não encontrado.');
    // QR só existe enquanto o worker está esperando a leitura (expira sozinho).
    const raw = conn.status === 'qr' ? await redis.get(qrKey(id)) : null;
    return { ...conn, qr: raw ? await QRCode.toDataURL(raw, { margin: 1, width: 280 }) : null };
  });

  app.patch('/api/whatsapp/connections/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const { name } = parse(z.object({ name: z.string().trim().min(2).max(60) }), req.body);
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      const r = await db.query('UPDATE wa_connections SET name = $2 WHERE id = $1', [id, name]);
      if (!r.rowCount) throw notFound('Número não encontrado.');
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'whatsapp.connection_renamed', targetType: 'wa_connection', targetId: id, ...info, metadata: { name } });
      return { ok: true };
    });
  });

  // connect: liga (gera QR se não houver sessão) · disconnect: para mantendo a sessão · logout: desvincula o aparelho.
  for (const action of ['connect', 'disconnect', 'logout'] as const) {
    app.post(`/api/whatsapp/connections/:id/${action}`, manage, async req => {
      const { id } = parse(idParam, req.params);
      const info = clientInfo(req);
      const desired = action === 'connect' ? 'connected' : action === 'disconnect' ? 'stopped' : 'logout';
      const tenantId = await tdb(req, async (db, auth) => {
        const r = await db.query('UPDATE wa_connections SET desired_state = $2 WHERE id = $1 RETURNING id', [id, desired]);
        if (!r.rowCount) throw notFound('Número não encontrado.');
        await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: `whatsapp.${action}`, targetType: 'wa_connection', targetId: id, ...info });
        return auth.tenantId;
      });
      await nudgeWorkers(id);
      await publishTenant(tenantId, 'whatsapp.status', { connectionId: id, desired }, 'tenant');
      return { ok: true };
    });
  }

  app.delete('/api/whatsapp/connections/:id', manage, async req => {
    const { id } = parse(idParam, req.params);
    const info = clientInfo(req);
    await tdb(req, async (db, auth) => {
      const c = (await db.query('SELECT status, lease_until > now() AS running FROM wa_connections WHERE id = $1', [id])).rows[0];
      if (!c) throw notFound('Número não encontrado.');
      if (c.running) throw badRequest('Desconecte ou desvincule o número antes de excluir.');
      // Conversas e mensagens ficam (histórico); só o vínculo com o número some.
      await db.query('DELETE FROM wa_connections WHERE id = $1', [id]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'whatsapp.connection_deleted', targetType: 'wa_connection', targetId: id, ...info });
    });
    await redis.del(qrKey(id));
    return { ok: true };
  });

  app.get('/api/whatsapp/connections/:id/events', manage, async req => {
    const { id } = parse(idParam, req.params);
    return tdb(req, async db => ({
      events: (await db.query('SELECT id, type, detail, created_at FROM wa_events WHERE connection_id = $1 ORDER BY id DESC LIMIT 100', [id])).rows,
    }));
  });
}
