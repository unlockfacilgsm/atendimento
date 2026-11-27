import type { Db } from '../../db/pool.js';
import { badRequest } from '../../lib/errors.js';

// Base de conhecimento: textos, perguntas e respostas, arquivos e páginas viram trechos
// pesquisáveis (busca textual em português, sem acentos). Antes de responder, o agente
// busca os trechos mais parecidos com o que o cliente escreveu.

export const MAX_DOC_CHARS = 300_000;
const CHUNK = 900;
const OVERLAP = 120;

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

export function titleFromHtml(html: string): string | null {
  return /<title[^>]*>([^<]{1,200})<\/title>/i.exec(html)?.[1]?.trim() || null;
}

/** Extrai texto de arquivos enviados (PDF, Word, texto). */
export async function extractFileText(buf: Buffer, mime: string, filename: string): Promise<string> {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (mime === 'application/pdf' || ext === 'pdf') {
    const { extractText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buf));
    const { text } = await extractText(pdf, { mergePages: true });
    return String(text);
  }
  if (ext === 'docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const mammoth = await import('mammoth');
    return (await mammoth.extractRawText({ buffer: buf })).value;
  }
  if (ext === 'html' || ext === 'htm' || mime === 'text/html') return htmlToText(buf.toString('utf8'));
  if (mime.startsWith('text/') || ['txt', 'md', 'csv', 'json'].includes(ext)) return buf.toString('utf8');
  throw badRequest('Formato não suportado. Envie PDF, DOCX, TXT, MD, CSV ou HTML.');
}

/** Divide em trechos de ~900 caracteres, preferindo quebrar em parágrafos/frases. */
export function chunkText(text: string): string[] {
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];
  const out: string[] = [];
  let i = 0;
  while (i < clean.length) {
    let end = Math.min(i + CHUNK, clean.length);
    if (end < clean.length) {
      const window = clean.slice(i + CHUNK * 0.5, end);
      const cut = Math.max(window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('\n'));
      if (cut > 0) end = i + CHUNK * 0.5 + cut + 1;
    }
    const piece = clean.slice(i, end).trim();
    if (piece) out.push(piece);
    if (end >= clean.length) break;
    i = Math.max(end - OVERLAP, i + 1);
  }
  return out;
}

/** (Re)indexa o documento: apaga os trechos antigos e grava os novos. */
export async function indexDocument(db: Db, tenantId: string, docId: string, kbId: string, content: string): Promise<number> {
  await db.query('DELETE FROM ai_chunks WHERE document_id = $1', [docId]);
  const chunks = chunkText(content);
  for (let i = 0; i < chunks.length; i += 50) {
    const slice = chunks.slice(i, i + 50);
    const values: string[] = [];
    const params: unknown[] = [tenantId, kbId, docId];
    slice.forEach((c, j) => { params.push(i + j, c); values.push(`($1,$2,$3,$${params.length - 1},$${params.length})`); });
    await db.query(`INSERT INTO ai_chunks (tenant_id, kb_id, document_id, ord, content) VALUES ${values.join(',')}`, params);
  }
  return chunks.length;
}

const STOP = new Set(['para', 'com', 'que', 'uma', 'umas', 'uns', 'por', 'como', 'mais', 'mas', 'dos', 'das', 'nos', 'nas', 'isso', 'esse', 'essa', 'este', 'esta', 'qual', 'quais', 'voce', 'voces', 'minha', 'meu', 'seu', 'sua', 'tem', 'ter', 'sao', 'ola', 'bom', 'boa', 'dia', 'tarde', 'noite', 'obrigado', 'obrigada', 'quero', 'gostaria', 'saber', 'favor']);
const fold = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();

/** Palavras relevantes da pergunta, para a busca (OU entre elas; o ranking ordena). */
export function queryTerms(text: string): string[] {
  const words = fold(text).match(/[a-z0-9]{3,}/g) ?? [];
  return [...new Set(words.filter(w => !STOP.has(w)))].slice(0, 24);
}

export interface Snippet { documentId: string; title: string; content: string; rank: number }

export async function searchKnowledge(db: Db, tenantId: string, kbIds: string[], text: string, limit = 5, maxChars = 5000): Promise<Snippet[]> {
  const terms = queryTerms(text);
  if (!kbIds.length || !terms.length) return [];
  const rows = (await db.query(
    `SELECT c.document_id, d.title, c.content, ts_rank_cd(c.tsv, q) AS rank
       FROM ai_chunks c JOIN ai_documents d ON d.id = c.document_id,
            to_tsquery('portuguese', $3) q
      WHERE c.tenant_id = $1 AND c.kb_id = ANY($2::uuid[]) AND c.tsv @@ q
      ORDER BY rank DESC, c.id LIMIT $4`,
    [tenantId, kbIds, terms.join(' | '), limit],
  )).rows;
  const out: Snippet[] = [];
  let total = 0;
  for (const r of rows) {
    if (total + r.content.length > maxChars) break;
    total += r.content.length;
    out.push({ documentId: r.document_id, title: r.title, content: r.content, rank: Number(r.rank) });
  }
  return out;
}
