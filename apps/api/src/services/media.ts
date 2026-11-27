import { createHash, randomUUID } from 'node:crypto';
import type { Db } from '../db/pool.js';
import { storage } from '../lib/storage.js';
import { AppError } from '../lib/errors.js';
import { checkUpload, inboundMime } from '../lib/file-sniff.js';

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/webm': 'webm',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
  'application/msword': 'doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

export function kindForMime(mime: string): 'image' | 'video' | 'audio' | 'document' {
  if (/^image\/(jpeg|png|webp|gif)$/.test(mime)) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'document';
}

export function safeFilename(name: string | null | undefined): string | null {
  if (!name) return null;
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 150);
  return cleaned || null;
}

/** Grava o arquivo no armazenamento da empresa e registra em media_files. */
export async function saveMedia(db: Db, tenantId: string, buffer: Buffer, mime: string, filename?: string | null, source: 'upload' | 'inbound' = 'upload'): Promise<string> {
  // F-06: o tipo vem do conteúdo. Envio pelo painel/API com tipo falso ou executável é recusado;
  // mídia recebida do WhatsApp nunca é perdida, mas é gravada com o tipo real.
  let base: string;
  if (source === 'upload') {
    const r = checkUpload(buffer, mime);
    if (!r.ok) throw new AppError(415, 'unsupported_file', r.reason);
    base = r.mime;
  } else {
    base = inboundMime(buffer, mime);
  }
  const ext = EXT[base] ?? 'bin';
  const key = `media/${new Date().toISOString().slice(0, 7)}/${randomUUID()}.${ext}`;
  await storage.put(tenantId, key, buffer);
  const r = await db.query(
    `INSERT INTO media_files (tenant_id, storage_key, mime, size_bytes, filename, sha256) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [tenantId, key, base, buffer.length, safeFilename(filename), createHash('sha256').update(buffer).digest('hex')],
  );
  return r.rows[0].id;
}
