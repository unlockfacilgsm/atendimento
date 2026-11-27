import type { FastifyRequest } from 'fastify';
import type { ApiScope } from '@plataforma/shared';
import { systemPool, withTenant, type Db } from '../db/pool.js';
import { sha256 } from '../lib/crypto.js';
import { AppError, forbidden, unauthorized } from '../lib/errors.js';
import { hitTenantRate } from '../lib/redis.js';
import { effectivePlan } from '../services/limits.js';

// API pública: autenticação por token da empresa ("pk_..."), com escopos.
// Só o SHA-256 do token fica no banco. Cada requisição confere: token ativo e não expirado,
// empresa ativa, assinatura em dia, plano com "API e webhooks" e o escopo da rota.

export interface ApiAuth { tenantId: string; tokenId: string; tokenName: string; scopes: Set<string> }
declare module 'fastify' {
  interface FastifyRequest { apiAuth?: ApiAuth }
}

const API_RATE_PER_MIN = 600;
const BLOCKED_SUB = new Set(['suspended', 'cancelled']);

export function requireApiToken(...scopes: ApiScope[]) {
  return async (req: FastifyRequest) => {
    const h = req.headers.authorization;
    const token = h?.startsWith('Bearer ') ? h.slice(7).trim() : null;
    if (!token || !token.startsWith('pk_')) throw unauthorized('Envie o token da API no cabeçalho Authorization: Bearer pk_...');
    const t = (await systemPool.query(
      `SELECT k.id, k.tenant_id, k.name, k.scopes, k.expires_at, k.revoked_at, k.last_used_at, ten.status AS tenant_status, ten.deleted_at
         FROM api_tokens k JOIN tenants ten ON ten.id = k.tenant_id WHERE k.token_hash = $1`, [sha256(token)],
    )).rows[0];
    if (!t || t.revoked_at || (t.expires_at && new Date(t.expires_at) < new Date())) throw unauthorized('Token de API inválido, revogado ou expirado.');
    if (t.tenant_status !== 'active' || t.deleted_at) throw forbidden('Empresa suspensa.');
    const plan = await effectivePlan(systemPool as unknown as Db, t.tenant_id);
    if (!plan || BLOCKED_SUB.has(plan.status)) throw forbidden('Assinatura suspensa ou cancelada.');
    if (!plan.features.api) throw new AppError(402, 'plan_limit', 'O plano atual não inclui API e webhooks.');
    for (const s of scopes) if (!t.scopes.includes(s)) throw forbidden(`Este token não tem o escopo ${s}.`, 'missing_scope');
    if (!(await hitTenantRate(`api:${t.tenant_id}`, API_RATE_PER_MIN))) {
      throw new AppError(429, 'rate_limited', `Limite de ${API_RATE_PER_MIN} requisições por minuto da API atingido.`);
    }
    if (!t.last_used_at || Date.now() - new Date(t.last_used_at).getTime() > 60_000) {
      await systemPool.query('UPDATE api_tokens SET last_used_at = now(), last_used_ip = $2 WHERE id = $1', [t.id, req.ip ?? null]).catch(() => {});
    }
    req.apiAuth = { tenantId: t.tenant_id, tokenId: t.id, tokenName: t.name, scopes: new Set(t.scopes) };
  };
}

export function apiAuth(req: FastifyRequest): ApiAuth {
  if (!req.apiAuth) throw unauthorized();
  return req.apiAuth;
}

/** Transação isolada na empresa do token (RLS), sem usuário. */
export function adb<T>(req: FastifyRequest, fn: (db: Db, auth: ApiAuth) => Promise<T>): Promise<T> {
  const auth = apiAuth(req);
  return withTenant(auth.tenantId, null, db => fn(db, auth));
}
