import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { renderTemplate } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { mediaUrl } from '../lib/signed-url.js';
import { saveMedia } from '../services/media.js';
import { templateValues } from '../services/attendance.js';
import { parse, requireTenant, tdb, tenantAuth } from '../http/guards.js';
import type { TenantAuth } from '../services/auth.js';

const idParam = z.object({ id: z.string().uuid() });
const body = z.object({
  shortcut: z.string().trim().toLowerCase().regex(/^[a-z0-9_-]{1,40}$/, 'Atalho: só letras minúsculas, números, - e _ (sem espaço)'),
  title: z.string().trim().max(120).default(''),
  body: z.string().trim().max(4096).default(''),
  category: z.string().trim().max(60).default(''),
  scope: z.enum(['team', 'department', 'personal']),
  departmentId: z.string().uuid().nullable().optional(),
});

/** Variáveis preenchidas com os dados da conversa e de quem envia. */
export async function renderQuickReply(db: Db, auth: TenantAuth, conversationId: string, text: string): Promise<string> {
  return renderTemplate(text, await templateValues(db, auth.tenantId, conversationId, auth.userId));
}

function canEdit(auth: TenantAuth, qr: { scope: string; owner_user_id: string | null }) {
  if (qr.scope === 'personal') return qr.owner_user_id === auth.userId;
  return auth.permissions.has('quick_replies.manage');
}

const SELECT = `SELECT q.*, d.name AS department_name, u.name AS created_by_name, f.mime AS media_mime
  FROM quick_replies q LEFT JOIN departments d ON d.id = q.department_id
  LEFT JOIN users u ON u.id = q.created_by LEFT JOIN media_files f ON f.id = q.media_id`;

function dto(r: any) {
  return {
    id: r.id, shortcut: r.shortcut, title: r.title, body: r.body, category: r.category, scope: r.scope,
    department: r.department_id ? { id: r.department_id, name: r.department_name } : null,
    ownerUserId: r.owner_user_id, createdBy: r.created_by_name, useCount: r.use_count,
    media: r.media_id ? { id: r.media_id, mime: r.media_mime, url: mediaUrl(r.tenant_id, r.media_id) } : null,
    updatedAt: r.updated_at,
  };
}

export async function quickReplyRoutes(app: FastifyInstance) {
  const guard = { preHandler: requireTenant('conversations.reply') };

  // As que a pessoa pode usar: da equipe, dos departamentos dela e as pessoais.
  app.get('/api/quick-replies', guard, async req => {
    const auth = tenantAuth(req);
    return tdb(req, async db => ({
      quickReplies: (await db.query(
        `${SELECT} WHERE q.scope = 'team' OR (q.scope = 'personal' AND q.owner_user_id = $1)
            OR (q.scope = 'department' AND (q.department_id IN (SELECT department_id FROM department_members WHERE user_id = $1) OR $2))
          ORDER BY q.category, q.shortcut`, [auth.userId, auth.permissions.has('quick_replies.manage')],
      )).rows.map(dto),
    }));
  });

  app.get('/api/quick-replies/:id/render', guard, async req => {
    const { id } = parse(idParam, req.params);
    const { conversationId } = parse(z.object({ conversationId: z.string().uuid() }), req.query);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const qr = (await db.query('SELECT body FROM quick_replies WHERE id = $1', [id])).rows[0];
      if (!qr) throw notFound();
      if (!(await db.query('SELECT 1 FROM conversations WHERE id = $1', [conversationId])).rowCount) throw notFound();
      return { text: await renderQuickReply(db, auth, conversationId, qr.body) };
    });
  });

  app.post('/api/quick-replies', guard, async (req, res) => {
    const b = parse(body, req.body);
    const auth = tenantAuth(req);
    if (b.scope !== 'personal' && !auth.permissions.has('quick_replies.manage')) throw forbidden('Você só pode criar respostas pessoais.');
    if (b.scope === 'department' && !b.departmentId) throw badRequest('Escolha o departamento.');
    if (!b.body) throw badRequest('Escreva a mensagem.');
    const out = await tdb(req, async db => {
      if (b.departmentId && !(await db.query('SELECT 1 FROM departments WHERE id = $1', [b.departmentId])).rowCount) throw badRequest('Departamento inválido.');
      try {
        const r = (await db.query(
          `INSERT INTO quick_replies (tenant_id, shortcut, title, body, category, scope, owner_user_id, department_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
          [auth.tenantId, b.shortcut, b.title, b.body, b.category, b.scope, b.scope === 'personal' ? auth.userId : null, b.scope === 'department' ? b.departmentId : null, auth.userId],
        )).rows[0];
        return dto((await db.query(`${SELECT} WHERE q.id = $1`, [r.id])).rows[0]);
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw conflict(`Já existe a resposta /${b.shortcut} neste escopo.`);
        throw err;
      }
    });
    return res.code(201).send(out);
  });

  app.put('/api/quick-replies/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const b = parse(body, req.body);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const qr = (await db.query('SELECT * FROM quick_replies WHERE id = $1', [id])).rows[0];
      if (!qr) throw notFound();
      if (!canEdit(auth, qr) || (b.scope !== 'personal' && !auth.permissions.has('quick_replies.manage'))) throw forbidden();
      if (b.scope === 'department' && !b.departmentId) throw badRequest('Escolha o departamento.');
      try {
        await db.query(
          `UPDATE quick_replies SET shortcut = $2, title = $3, body = $4, category = $5, scope = $6, owner_user_id = $7, department_id = $8 WHERE id = $1`,
          [id, b.shortcut, b.title, b.body, b.category, b.scope, b.scope === 'personal' ? (qr.owner_user_id ?? auth.userId) : null, b.scope === 'department' ? b.departmentId : null],
        );
      } catch (err) {
        if ((err as { code?: string }).code === '23505') throw conflict(`Já existe a resposta /${b.shortcut} neste escopo.`);
        throw err;
      }
      return dto((await db.query(`${SELECT} WHERE q.id = $1`, [id])).rows[0]);
    });
  });

  app.delete('/api/quick-replies/:id', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const qr = (await db.query('SELECT * FROM quick_replies WHERE id = $1', [id])).rows[0];
      if (!qr) throw notFound();
      if (!canEdit(auth, qr)) throw forbidden();
      await db.query('DELETE FROM quick_replies WHERE id = $1', [id]);
      return { ok: true };
    });
  });

  // Imagem anexada à resposta (opcional): vai como foto com a mensagem de legenda.
  app.post('/api/quick-replies/:id/media', { ...guard, bodyLimit: 6 * 1024 * 1024 }, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    const file = await req.file({ limits: { fileSize: 5 * 1024 * 1024, files: 1 } });
    if (!file) throw badRequest('Envie uma imagem.');
    const mime = file.mimetype.split(';')[0].toLowerCase();
    if (!/^image\/(jpeg|png|webp)$/.test(mime)) throw badRequest('Use JPG, PNG ou WEBP.');
    const buf = await file.toBuffer();
    if (file.file.truncated) throw badRequest('A imagem pode ter no máximo 5 MB.');
    return tdb(req, async db => {
      const qr = (await db.query('SELECT * FROM quick_replies WHERE id = $1', [id])).rows[0];
      if (!qr) throw notFound();
      if (!canEdit(auth, qr)) throw forbidden();
      const mediaId = await saveMedia(db, auth.tenantId, buf, mime, file.filename);
      await db.query('UPDATE quick_replies SET media_id = $2 WHERE id = $1', [id, mediaId]);
      return dto((await db.query(`${SELECT} WHERE q.id = $1`, [id])).rows[0]);
    });
  });

  app.delete('/api/quick-replies/:id/media', guard, async req => {
    const { id } = parse(idParam, req.params);
    const auth = tenantAuth(req);
    return tdb(req, async db => {
      const qr = (await db.query('SELECT * FROM quick_replies WHERE id = $1', [id])).rows[0];
      if (!qr) throw notFound();
      if (!canEdit(auth, qr)) throw forbidden();
      await db.query('UPDATE quick_replies SET media_id = NULL WHERE id = $1', [id]);
      return { ok: true };
    });
  });
}
