import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';

export interface AccessClaims {
  sub: string;          // usuário
  sid: string;          // sessão (revogável)
  kind: 'tenant' | 'platform';
  tid?: string;         // empresa (só kind = tenant)
}

const ISSUER = 'plataforma';

export async function signAccessToken(c: AccessClaims): Promise<string> {
  return new SignJWT({ sid: c.sid, kind: c.kind, ...(c.tid ? { tid: c.tid } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(c.sub)
    .setIssuer(ISSUER)
    .setAudience(c.kind)
    .setIssuedAt()
    .setExpirationTime(`${config.accessTokenTtlSec}s`)
    .sign(config.jwtSecret);
}

export async function verifyAccessToken(token: string, kind: 'tenant' | 'platform'): Promise<AccessClaims | null> {
  try {
    const { payload } = await jwtVerify(token, config.jwtSecret, { issuer: ISSUER, audience: kind, algorithms: ['HS256'] });
    if (payload.kind !== kind || typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    if (kind === 'tenant' && typeof payload.tid !== 'string') return null;
    return { sub: payload.sub, sid: payload.sid, kind, tid: payload.tid as string | undefined };
  } catch {
    return null;
  }
}
