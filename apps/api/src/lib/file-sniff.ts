// Identificação do tipo de arquivo pelo CONTEÚDO (assinatura / "magic bytes"),
// sem confiar no tipo informado pelo navegador (F-06). Cobre só os formatos que a
// plataforma aceita; o resto é "desconhecido".

const at = (b: Buffer, off: number, bytes: number[]) => bytes.every((v, i) => b[off + i] === v);
const ascii = (b: Buffer, off: number, s: string) => b.length >= off + s.length && b.toString('latin1', off, off + s.length) === s;

/** Executáveis e scripts que nunca devem entrar como anexo enviado pelo painel. */
export function dangerousKind(b: Buffer): string | null {
  if (at(b, 0, [0x4d, 0x5a])) return 'executável do Windows';
  if (at(b, 0, [0x7f, 0x45, 0x4c, 0x46])) return 'executável Linux';
  if (at(b, 0, [0xfe, 0xed, 0xfa, 0xce]) || at(b, 0, [0xfe, 0xed, 0xfa, 0xcf]) || at(b, 0, [0xcf, 0xfa, 0xed, 0xfe]) || at(b, 0, [0xce, 0xfa, 0xed, 0xfe]) || at(b, 0, [0xca, 0xfe, 0xba, 0xbe])) return 'executável macOS/Java';
  if (ascii(b, 0, '#!')) return 'script';
  const head = b.toString('utf8', 0, Math.min(b.length, 1024)).replace(/^﻿/, '').trimStart().toLowerCase();
  if (/^<(!doctype html|html|script|svg|\?xml[^>]*>\s*<svg|iframe|body|head)/.test(head)) return 'página web / SVG';
  return null;
}

function looksLikeText(b: Buffer): boolean {
  const n = Math.min(b.length, 8192);
  for (let i = 0; i < n; i++) if (b[i] === 0) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, n - (n === 8192 ? 4 : 0))); return true; } catch { /* latin1 também serve para CSV antigo */ }
  let ctrl = 0;
  for (let i = 0; i < n; i++) if (b[i]! < 9 || (b[i]! > 13 && b[i]! < 32)) ctrl++;
  return ctrl / Math.max(n, 1) < 0.01;
}

/** Tipo detectado pelo conteúdo ou null. */
export function sniffMime(b: Buffer): string | null {
  if (b.length < 4) return b.length && looksLikeText(b) ? 'text/plain' : null;
  if (at(b, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (at(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'image/gif';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'audio/wav';
  if (ascii(b, 0, '%PDF-')) return 'application/pdf';
  if (at(b, 0, [0x50, 0x4b, 0x03, 0x04]) || at(b, 0, [0x50, 0x4b, 0x05, 0x06])) {
    const s = b.toString('latin1', 0, Math.min(b.length, 4096));
    if (s.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (s.includes('xl/')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    return 'application/zip';
  }
  if (at(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'application/x-ole';      // .doc / .xls
  if (ascii(b, 4, 'ftyp')) {
    const brand = b.toString('latin1', 8, 12);
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand.startsWith('3gp') || brand.startsWith('3g2')) return 'video/3gpp';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return 'video/mp4';
  }
  if (ascii(b, 0, 'OggS')) return 'audio/ogg';
  if (at(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1]! & 0xe6) === 0xe2)) return 'audio/mpeg';
  if (b[0] === 0xff && (b[1]! & 0xf6) === 0xf0) return 'audio/aac';
  if (!dangerousKind(b) && looksLikeText(b)) return 'text/plain';
  return null;
}

// Para cada tipo detectado, os tipos declarados que são compatíveis.
const COMPATIBLE: Record<string, string[]> = {
  'image/jpeg': ['image/jpeg', 'image/jpg', 'image/pjpeg'],
  'image/png': ['image/png'], 'image/gif': ['image/gif'], 'image/webp': ['image/webp'],
  'application/pdf': ['application/pdf'],
  'application/zip': ['application/zip', 'application/x-zip-compressed'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/zip'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'application/zip'],
  'application/x-ole': ['application/msword', 'application/vnd.ms-excel'],
  'video/mp4': ['video/mp4', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'video/quicktime'],
  'video/quicktime': ['video/quicktime', 'video/mp4'],
  'video/3gpp': ['video/3gpp', 'video/mp4', 'audio/3gpp'],
  'audio/mp4': ['audio/mp4', 'audio/x-m4a', 'audio/aac', 'video/mp4'],
  'audio/ogg': ['audio/ogg', 'audio/opus', 'video/ogg', 'audio/ogg; codecs=opus'],
  'video/webm': ['video/webm', 'audio/webm'],
  'audio/mpeg': ['audio/mpeg', 'audio/mp3'],
  'audio/aac': ['audio/aac', 'audio/aacp'],
  'audio/wav': ['audio/wav', 'audio/x-wav', 'audio/wave'],
  'text/plain': ['text/plain', 'text/csv', 'application/csv', 'text/x-csv'],
};

/** Normaliza o tipo final gravado: o declarado (se compatível) ou o detectado. */
const CANONICAL: Record<string, string> = {
  'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg', 'application/x-zip-compressed': 'application/zip', 'audio/x-m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'application/csv': 'text/csv', 'text/x-csv': 'text/csv',
};

export type MimeCheck = { ok: true; mime: string } | { ok: false; reason: string };

/** Confere um arquivo enviado pelo painel/API: tipo pelo conteúdo, sem executáveis. */
export function checkUpload(buf: Buffer, declared: string): MimeCheck {
  const decl = (declared || '').split(';')[0]!.trim().toLowerCase();
  const danger = dangerousKind(buf);
  if (danger) return { ok: false, reason: `Arquivo recusado: parece ser ${danger}.` };
  const detected = sniffMime(buf);
  if (!detected) return { ok: false, reason: 'Tipo de arquivo não suportado. Envie imagem, vídeo, áudio, PDF, documento do Office, planilha, ZIP ou texto.' };
  if (!decl || decl === 'application/octet-stream') {
    return { ok: true, mime: detected === 'application/x-ole' ? 'application/msword' : detected };
  }
  if (!(COMPATIBLE[detected] ?? []).includes(decl)) {
    return { ok: false, reason: 'O conteúdo do arquivo não corresponde ao tipo informado.' };
  }
  return { ok: true, mime: CANONICAL[decl] ?? decl };
}

/** Mídia recebida do WhatsApp: nunca é recusada, mas o tipo gravado vem do conteúdo. */
export function inboundMime(buf: Buffer, declared: string): string {
  if (dangerousKind(buf)) return 'application/octet-stream';
  const r = checkUpload(buf, declared);
  if (r.ok) return r.mime;
  const detected = sniffMime(buf);
  return detected && detected !== 'application/x-ole' ? detected : 'application/octet-stream';
}
