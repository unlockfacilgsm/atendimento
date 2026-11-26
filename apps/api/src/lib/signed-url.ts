import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

// Links temporários para mídia: <img> e <video> não enviam o cabeçalho Bearer,
// então o link carrega uma assinatura válida por poucas horas, presa à empresa
// e ao arquivo. Sem assinatura válida, o arquivo não sai.
function sign(tenantId: string, mediaId: string, exp: number): string {
  return createHmac('sha256', config.jwtSecret).update(`media:${tenantId}:${mediaId}:${exp}`).digest('base64url');
}

export function mediaUrl(tenantId: string, mediaId: string, download = false): string {
  // Expiração arredondada (blocos de 1 h): o mesmo link se repete e o navegador usa o cache.
  const block = 3600;
  const exp = (Math.floor(Date.now() / 1000 / block) * block) + config.mediaUrlTtlSec;
  return `/api/media/${mediaId}?t=${tenantId}&e=${exp}&s=${sign(tenantId, mediaId, exp)}${download ? '&d=1' : ''}`;
}

export function verifyMediaSignature(tenantId: string, mediaId: string, exp: number, sig: string): boolean {
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const expected = Buffer.from(sign(tenantId, mediaId, exp));
  const given = Buffer.from(sig);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
