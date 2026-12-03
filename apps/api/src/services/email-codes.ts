import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { withSystem } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { EmailError, maskEmail, sendEmail, type EmailMessage } from '../lib/email.js';
import type { ClientInfo } from './auth.js';

// Códigos de verificação enviados por e-mail.
// Regras: 6 dígitos aleatórios (CSPRNG), validade curta, uso único, só o HMAC no banco,
// limite de tentativas por código e por conta, intervalo mínimo para reenviar,
// limite de envios por e-mail e por IP, e um código novo invalida o anterior.
// "Iscas" (decoy): quando o e-mail não existe (recuperação) ou já existe (cadastro),
// gravamos uma linha com hash impossível de acertar, para que respostas, limites e
// tempos sejam iguais — ninguém descobre se um e-mail tem conta.

export type CodePurpose = 'signup' | 'login' | 'reset' | 'invite';

export interface Challenge {
  challengeId: string;
  email: string;
  emailMasked: string;
  expiresInSec: number;
  resendInSec: number;
}

const hmac = (id: string, code: string) => createHmac('sha256', config.jwtSecret).update(`${id}:${code}`).digest('hex');
const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');

export const invalidCode = () => new AppError(400, 'invalid_code', 'Código inválido ou expirado. Confira o código ou peça um novo.');

function challengeOf(id: string, email: string): Challenge {
  return { challengeId: id, email, emailMasked: maskEmail(email), expiresInSec: config.codes.ttlMin * 60, resendInSec: config.codes.resendCooldownSec };
}

/** Verifica os limites de envio. Retorna o erro (sem lançar, para não desfazer a transação). */
async function sendLimitError(db: Db, email: string, purpose: CodePurpose, ip: string | null): Promise<AppError | null> {
  const last = (await db.query(
    `SELECT extract(epoch FROM now() - created_at)::int AS age FROM email_codes WHERE email = $1 AND purpose = $2 ORDER BY created_at DESC LIMIT 1`,
    [email, purpose],
  )).rows[0];
  if (last && last.age < config.codes.resendCooldownSec) {
    const wait = config.codes.resendCooldownSec - last.age;
    return new AppError(429, 'code_cooldown', `Aguarde ${wait} s para pedir um novo código.`, { retryInSec: wait });
  }
  const perEmail = (await db.query(
    `SELECT count(*)::int AS n FROM email_codes WHERE email = $1 AND created_at > now() - interval '1 hour'`, [email],
  )).rows[0].n;
  if (perEmail >= config.codes.perEmailHour) return new AppError(429, 'code_limit', 'Muitos códigos pedidos para este e-mail. Tente de novo mais tarde.');
  if (ip) {
    const perIp = (await db.query(
      `SELECT count(*)::int AS n FROM email_codes WHERE ip = $1 AND created_at > now() - interval '1 hour'`, [ip],
    )).rows[0].n;
    if (perIp >= config.codes.perIpHour) return new AppError(429, 'code_limit', 'Muitos códigos pedidos a partir desta rede. Tente de novo mais tarde.');
  }
  return null;
}

export interface IssueInput {
  purpose: CodePurpose;
  email: string;
  userId?: string | null;
  payload?: Record<string, unknown>;
  /** Linha-isca: ninguém consegue acertar o código (ver comentário no topo). */
  decoy?: boolean;
  info: ClientInfo;
}

/** Cria o código (dentro da transação do chamador). O e-mail é enviado depois do COMMIT. */
export async function issueCode(db: Db, input: IssueInput): Promise<{ challenge: Challenge; code: string } | { error: AppError }> {
  const email = input.email.toLowerCase();
  // Serializa pedidos simultâneos para o mesmo e-mail (o intervalo mínimo vale de verdade).
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`code:${email}:${input.purpose}`]);
  const err = await sendLimitError(db, email, input.purpose, input.info.ip);
  if (err) return { error: err };
  await db.query(
    `UPDATE email_codes SET consumed_at = now(), consumed_reason = 'superseded'
      WHERE email = $1 AND purpose = $2 AND consumed_at IS NULL`, [email, input.purpose],
  );
  const id = randomUUID();
  const code = newCode();
  const hash = input.decoy ? `decoy:${hmac(id, randomUUID())}` : hmac(id, code);
  await db.query(
    `INSERT INTO email_codes (id, purpose, email, user_id, code_hash, payload, max_attempts, expires_at, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now() + make_interval(mins => $8), $9, $10)`,
    [id, input.purpose, email, input.userId ?? null, hash, JSON.stringify({ ...(input.payload ?? {}), ...(input.decoy ? { decoy: true } : {}) }),
      config.codes.maxAttempts, config.codes.ttlMin, input.info.ip, input.info.userAgent?.slice(0, 300) ?? null],
  );
  return { challenge: challengeOf(id, email), code };
}

export interface CodeRow {
  id: string; purpose: CodePurpose; email: string; user_id: string | null; payload: Record<string, any>;
}

/**
 * Confere o código (dentro da transação do chamador, com a linha travada).
 * Em erro, devolve o erro SEM lançar: a contagem de tentativas precisa ser gravada.
 */
export async function checkCode(db: Db, challengeId: string, purpose: CodePurpose, code: string): Promise<{ row: CodeRow } | { error: AppError }> {
  const row = (await db.query(
    `SELECT *, expires_at < now() AS expired FROM email_codes WHERE id = $1 AND purpose = $2 FOR UPDATE`, [challengeId, purpose],
  )).rows[0];
  if (!row || row.consumed_at || row.expired) return { error: invalidCode() };
  // Limite por conta: soma das tentativas erradas na última hora, em todos os códigos deste e-mail.
  const failed = (await db.query(
    `SELECT COALESCE(sum(attempts), 0)::int AS n FROM email_codes WHERE email = $1 AND purpose = $2 AND created_at > now() - interval '1 hour'`,
    [row.email, purpose],
  )).rows[0].n;
  if (failed >= config.codes.accountFailHour) {
    return { error: new AppError(429, 'code_attempts', 'Muitas tentativas com código errado. Aguarde um pouco e peça um novo código.') };
  }
  const expected = Buffer.from(row.code_hash);
  const given = Buffer.from(/^\d{6}$/.test(code) ? hmac(row.id, code) : 'x');
  const ok = !row.payload?.decoy && expected.length === given.length && timingSafeEqual(expected, given);
  if (!ok) {
    const attempts = row.attempts + 1;
    const burn = attempts >= row.max_attempts;
    await db.query(
      `UPDATE email_codes SET attempts = $2, consumed_at = CASE WHEN $3 THEN now() END, consumed_reason = CASE WHEN $3 THEN 'too_many_attempts' END WHERE id = $1`,
      [row.id, attempts, burn],
    );
    return { error: burn
      ? new AppError(400, 'code_burned', 'Código bloqueado por excesso de tentativas. Peça um novo código.')
      : invalidCode() };
  }
  await db.query(`UPDATE email_codes SET consumed_at = now(), consumed_reason = 'used' WHERE id = $1`, [row.id]);
  return { row: { id: row.id, purpose: row.purpose, email: row.email, user_id: row.user_id, payload: row.payload } };
}

/** Pedido de reenvio: gera um código novo a partir do desafio aberto (o anterior deixa de valer). */
export async function reissueCode(db: Db, challengeId: string, info: ClientInfo): Promise<{ challenge: Challenge; code: string; row: CodeRow } | { error: AppError } | null> {
  const row = (await db.query(`SELECT * FROM email_codes WHERE id = $1`, [challengeId])).rows[0];
  if (!row || (row.consumed_at && row.consumed_reason !== 'too_many_attempts')) return null;
  const { decoy, ...payload } = row.payload ?? {};
  const r = await issueCode(db, { purpose: row.purpose, email: row.email, userId: row.user_id, payload, decoy: !!decoy, info });
  if ('error' in r) return r;
  return { ...r, row: { id: r.challenge.challengeId, purpose: row.purpose, email: row.email, user_id: row.user_id, payload: row.payload } };
}

/** Desafio "fantasma" (resposta idêntica à real quando não há nada a enviar). */
export function phantomChallenge(email: string): Challenge {
  return challengeOf(randomUUID(), email.toLowerCase());
}

/**
 * Envia o e-mail do código depois do COMMIT. Se o provedor recusar, o código é
 * descartado e a pessoa recebe um erro claro (sem detalhes internos).
 */
export async function deliver(challengeId: string, msg: EmailMessage, opts: { silent?: boolean } = {}): Promise<void> {
  try {
    await sendEmail({ ...msg, idempotencyKey: `code-${challengeId}` });
  } catch (err) {
    console.error(`[e-mail] falha (${msg.kind}): ${(err as Error).message}`);
    await withSystem(db => db.query(
      `UPDATE email_codes SET consumed_at = now(), consumed_reason = 'send_failed' WHERE id = $1 AND consumed_at IS NULL`, [challengeId],
    )).catch(() => {});
    if (opts.silent) return;
    throw new AppError(err instanceof EmailError && err.status === 429 ? 429 : 502, 'email_failed', 'Não conseguimos enviar o e-mail agora. Tente de novo em instantes.');
  }
}

/** Alertas (senha alterada, bloqueio): nunca impedem a operação principal. */
export function notify(msg: EmailMessage): void {
  void sendEmail(msg).catch(err => console.error(`[e-mail] alerta não enviado (${msg.kind}): ${(err as Error).message}`));
}
