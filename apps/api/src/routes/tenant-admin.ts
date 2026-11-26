import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { tenantSettingsSchema } from '@plataforma/shared';
import { withSystem } from '../db/pool.js';
import { badRequest, notFound } from '../lib/errors.js';
import { audit } from '../lib/audit.js';
import { storage } from '../lib/storage.js';
import { effectivePlan, usage } from '../services/limits.js';
import { clientInfo, parse, requireTenant, tdb } from '../http/guards.js';

// Logotipo: só imagens raster (SVG pode carregar script). Tipo conferido pelos
// primeiros bytes, não só pelo que o navegador declarou.
const LOGO_TYPES: Record<string, { ext: string; magic: (b: Buffer) => boolean }> = {
  'image/png': { ext: 'png', magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/jpeg': { ext: 'jpg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/webp': { ext: 'webp', magic: b => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
};
const MAX_LOGO = 512 * 1024;

export async function tenantAdminRoutes(app: FastifyInstance) {
  // ------------------------------------------------------------- configurações gerais
  app.get('/api/settings', { preHandler: requireTenant('settings.manage') }, async req => tdb(req, async (db, auth) => {
    const t = (await db.query('SELECT name, slug, settings, logo_path FROM tenants WHERE id = $1', [auth.tenantId])).rows[0];
    return { name: t.name, slug: t.slug, settings: t.settings, hasLogo: !!t.logo_path };
  }));

  app.put('/api/settings', { preHandler: requireTenant('settings.manage') }, async req => {
    const body = parse(z.object({ name: z.string().trim().min(2).max(120), settings: tenantSettingsSchema }), req.body);
    try { new Intl.DateTimeFormat('pt-BR', { timeZone: body.settings.timezone }); } catch { throw badRequest('Fuso horário inválido.'); }
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      await db.query('UPDATE tenants SET name = $2, settings = settings || $3::jsonb WHERE id = $1', [auth.tenantId, body.name, JSON.stringify(body.settings)]);
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'settings.updated', targetType: 'tenant', targetId: auth.tenantId, ...info, metadata: body });
      return { ok: true };
    });
  });

  app.put('/api/settings/logo', { preHandler: requireTenant('settings.manage'), bodyLimit: 1024 * 1024 }, async req => {
    const { dataUrl } = parse(z.object({ dataUrl: z.string().max(800_000) }), req.body);
    const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!m) throw badRequest('Envie uma imagem PNG, JPG ou WEBP.');
    const type = LOGO_TYPES[m[1]];
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_LOGO) throw badRequest('O logotipo pode ter no máximo 512 KB.');
    if (!type.magic(buf)) throw badRequest('O arquivo não é uma imagem válida.');
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      const old = (await db.query('SELECT logo_path FROM tenants WHERE id = $1', [auth.tenantId])).rows[0]?.logo_path;
      const key = await storage.put(auth.tenantId, `branding/logo-${Date.now()}.${type.ext}`, buf);
      await db.query('UPDATE tenants SET logo_path = $2 WHERE id = $1', [auth.tenantId, key]);
      if (old) await storage.remove(auth.tenantId, old).catch(() => {});
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'settings.logo_updated', ...info });
      return { ok: true };
    });
  });

  app.delete('/api/settings/logo', { preHandler: requireTenant('settings.manage') }, async req => {
    const info = clientInfo(req);
    return tdb(req, async (db, auth) => {
      const old = (await db.query('SELECT logo_path FROM tenants WHERE id = $1', [auth.tenantId])).rows[0]?.logo_path;
      await db.query('UPDATE tenants SET logo_path = NULL WHERE id = $1', [auth.tenantId]);
      if (old) await storage.remove(auth.tenantId, old).catch(() => {});
      await audit(db, { tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'settings.logo_removed', ...info });
      return { ok: true };
    });
  });

  // Logotipo é identidade visual pública (aparece na tela de login da empresa).
  app.get('/api/public/tenants/:id/logo', async (req, reply) => {
    const { id } = parse(z.object({ id: z.string().uuid() }), req.params);
    const row = (await withSystem(db => db.query('SELECT logo_path FROM tenants WHERE id = $1 AND deleted_at IS NULL', [id]))).rows[0];
    if (!row?.logo_path) throw notFound();
    const buf = await storage.get(id, row.logo_path);
    if (!buf) throw notFound();
    const ext = row.logo_path.split('.').pop();
    const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
    return reply.header('Content-Type', type).header('Cache-Control', 'public, max-age=300').send(buf);
  });

  // ------------------------------------------------------------- auditoria
  app.get('/api/audit', { preHandler: requireTenant('audit.view') }, async req => {
    const q = parse(z.object({
      before: z.coerce.number().int().positive().optional(),
      action: z.string().max(80).optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }), req.query);
    return tdb(req, async db => {
      const rows = (await db.query(
        `SELECT a.id, a.action, a.actor_kind, a.target_type, a.target_id, a.ip, a.metadata, a.created_at,
                u.name AS actor_name, u.email AS actor_email
           FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE ($1::bigint IS NULL OR a.id < $1) AND ($2::text IS NULL OR a.action LIKE $2 || '%')
          ORDER BY a.id DESC LIMIT $3`,
        [q.before ?? null, q.action ?? null, q.limit],
      )).rows;
      return { entries: rows, nextBefore: rows.length === q.limit ? rows[rows.length - 1].id : null };
    });
  });

  // ------------------------------------------------------------- assinatura (só leitura para a empresa)
  app.get('/api/billing', { preHandler: requireTenant('billing.view') }, async req => tdb(req, async (db, auth) => {
    const plan = await effectivePlan(db, auth.tenantId);
    const used = await usage(db, auth.tenantId);
    const payments = (await db.query(
      `SELECT id, amount_cents, currency, status, method, reference, due_date, paid_at, created_at FROM payments ORDER BY created_at DESC LIMIT 50`,
    )).rows;
    const events = (await db.query(
      `SELECT type, from_value, to_value, created_at FROM subscription_events ORDER BY created_at DESC LIMIT 50`,
    )).rows;
    return { plan, usage: used, payments, events };
  }));
}
