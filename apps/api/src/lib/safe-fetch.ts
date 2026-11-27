import dns from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch, type RequestInit, type Response } from 'undici';
import { config } from '../config.js';
import { badRequest } from './errors.js';

// Busca de URLs informadas pelas empresas (páginas para a base de conhecimento, endereço
// de provedor de IA). Bloqueia rede interna (SSRF): localhost, faixas privadas, link-local
// e metadados de nuvem — inclusive quando o nome resolve para um IP interno ou há redirecionamento.

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Private(ip);
  const v = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return ipv4Private(mapped[1]);
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff');
}

type LookupCb = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;

/**
 * Resolução de DNS usada NA HORA DE CONECTAR: recusa se o nome apontar para rede interna.
 * Fecha o "DNS rebinding" (o nome responde um IP público na conferência e um interno na conexão).
 */
export function guardedLookup(hostname: string, options: dns.LookupOptions, cb: LookupCb): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const list = addrs as dns.LookupAddress[];
    if (!list.length || list.some(a => isPrivateAddress(a.address))) {
      return cb(Object.assign(new Error(`Endereço interno bloqueado (${hostname})`), { code: 'EBLOCKED' }));
    }
    if (options?.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  });
}

const publicAgent = new Agent({ connect: { lookup: guardedLookup as never }, connectTimeout: 10_000 });

/** fetch para URLs informadas pelas empresas: em produção só conecta em IP público (conferido na conexão). */
export function safeFetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
  return undiciFetch(url, config.aiAllowPrivateUrls ? init : { ...init, dispatcher: publicAgent });
}

/** Confere esquema e destino. allowPrivate libera rede interna (dev ou Ollama local autorizado). */
export async function assertPublicUrl(raw: string, allowPrivate = config.aiAllowPrivateUrls): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw badRequest('Endereço inválido.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest('Use um endereço http:// ou https://.');
  if (url.username || url.password) throw badRequest('O endereço não pode conter usuário e senha.');
  if (allowPrivate) return url;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw badRequest('Endereços internos não são permitidos.');
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true }).catch(() => { throw badRequest('Não foi possível encontrar esse endereço.'); });
  if (!addrs.length || addrs.some(a => isPrivateAddress(a.address))) throw badRequest('Endereços internos não são permitidos.');
  return url;
}

/** Baixa uma página pública (texto/HTML), com limite de tamanho, tempo e redirecionamentos. */
export async function fetchPublicText(raw: string, maxBytes = 2 * 1024 * 1024): Promise<{ text: string; contentType: string; finalUrl: string }> {
  let current = raw;
  for (let hop = 0; hop < 4; hop++) {
    const url = await assertPublicUrl(current);
    const res = await safeFetch(url, {
      redirect: 'manual', signal: AbortSignal.timeout(12_000),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; AtendimentoBot/1.0)', accept: 'text/html,text/plain;q=0.9,*/*;q=0.5' },
    }).catch(err => { throw badRequest(`Não foi possível acessar a página: ${(err as Error).message}`); });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, url).toString();
      continue;
    }
    if (!res.ok) throw badRequest(`A página respondeu com erro ${res.status}.`);
    const contentType = res.headers.get('content-type') ?? '';
    if (!/text\/|application\/(xhtml|json|xml)/.test(contentType)) throw badRequest('A página não é texto (use upload para PDFs e documentos).');
    const reader = res.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) { await reader.cancel(); throw badRequest('Página grande demais (máximo 2 MB).'); }
        parts.push(value);
      }
    }
    return { text: Buffer.concat(parts).toString('utf8'), contentType, finalUrl: url.toString() };
  }
  throw badRequest('Redirecionamentos demais.');
}
