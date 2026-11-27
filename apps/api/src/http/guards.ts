import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType, output } from 'zod';
import type { Permission } from '@plataforma/shared';
import { config } from '../config.js';
import { withTenant, type Db } from '../db/pool.js';
import { AppError, badRequest, forbidden, unauthorized } from '../lib/errors.js';
import { verifyAccessToken } from '../lib/tokens.js';
import { hitTenantRate } from '../lib/redis.js';
import { resolveAuth, type ClientInfo, type PlatformAuth, type TenantAuth } from '../services/auth.js';

declare module 'fastify' {
  interface FastifyRequest {
    tenantAuth?: TenantAuth;
    platformAuth?: PlatformAuth;
  }
}

const TENANT_RATE_PER_MIN = 3000;

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : null;
}

/** Exige login de empresa e, opcionalmente, todas as permissões listadas. */
export function requireTenant(...perms: Permission[]) {
  return async (req: FastifyRequest) => {
    const token = bearer(req);
    const claims = token && await verifyAccessToken(token, 'tenant');
    if (!claims) throw unauthorized();
    const auth = await resolveAuth(claims);
    if (!auth || auth.kind !== 'tenant') throw unauthorized();
    if (!(await hitTenantRate(auth.tenantId, TENANT_RATE_PER_MIN))) {
      throw new AppError(429, 'tenant_rate_limited', 'Muitas requisições desta empresa. Aguarde um instante.');
    }
    // F-10: com senha temporária, o servidor só libera o necessário para trocá-la.
    if (auth.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.has(req.routeOptions.url ?? '')) {
      throw forbidden('Troque a senha temporária para continuar.', 'password_change_required');
    }
    for (const p of perms) if (!auth.permissions.has(p)) throw forbidden();
    req.tenantAuth = auth;
  };
}

const PASSWORD_CHANGE_ALLOWED = new Set(['/api/auth/me', '/api/auth/change-password', '/api/auth/tenants', '/api/auth/switch-tenant']);

/** Exige login no painel do SaaS (2FA obrigatório quando configurado). */
export function requirePlatform(opts: { allowWithoutTotp?: boolean } = {}) {
  return async (req: FastifyRequest) => {
    const token = bearer(req);
    const claims = token && await verifyAccessToken(token, 'platform');
    if (!claims) throw unauthorized();
    const auth = await resolveAuth(claims);
    if (!auth || auth.kind !== 'platform') throw unauthorized();
    if (config.platformRequireTotp && !auth.totpEnabled && !opts.allowWithoutTotp) {
      throw forbidden('Ative a verificação em duas etapas para usar o painel.', 'totp_setup_required');
    }
    req.platformAuth = auth;
  };
}

export function tenantAuth(req: FastifyRequest): TenantAuth {
  if (!req.tenantAuth) throw unauthorized();
  return req.tenantAuth;
}

/** Transação isolada na empresa do usuário logado (RLS). */
export function tdb<T>(req: FastifyRequest, fn: (db: Db, auth: TenantAuth) => Promise<T>): Promise<T> {
  const auth = tenantAuth(req);
  return withTenant(auth.tenantId, auth.userId, db => fn(db, auth));
}

export function clientInfo(req: FastifyRequest): ClientInfo {
  return { ip: req.ip ?? null, userAgent: (req.headers['user-agent'] as string | undefined) ?? null };
}

export function parse<S extends ZodType>(schema: S, data: unknown): output<S> {
  const r = schema.safeParse(data);
  if (!r.success) {
    const first = r.error.issues[0];
    // Mensagem em português (F-14); os nomes dos campos vão em `details` para quem usa a API.
    throw badRequest(first?.message ?? 'Dados inválidos.', r.error.flatten());
  }
  return r.data;
}

// Cookies de refresh: httpOnly + SameSite=Strict + caminho restrito à rota de renovação.
// A renovação ainda exige o cabeçalho X-Requested-With (proteção extra contra CSRF).
export const COOKIE = {
  tenant: { name: 'rt', path: '/api/auth' },
  platform: { name: 'prt', path: '/api/platform/auth' },
} as const;

export function setRefreshCookie(reply: FastifyReply, kind: 'tenant' | 'platform', token: string) {
  const c = COOKIE[kind];
  reply.setCookie(c.name, token, {
    httpOnly: true, sameSite: 'strict', secure: config.isProd, path: c.path, maxAge: config.refreshTtlDays * 86400,
  });
}

export function clearRefreshCookie(reply: FastifyReply, kind: 'tenant' | 'platform') {
  const c = COOKIE[kind];
  reply.clearCookie(c.name, { path: c.path });
}

export function requireCsrfHeader(req: FastifyRequest) {
  if (req.headers['x-requested-with'] !== 'plataforma') throw forbidden('Requisição recusada.', 'csrf');
}
