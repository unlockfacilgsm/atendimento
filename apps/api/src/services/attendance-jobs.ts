import { withSystem, type Db } from '../db/pool.js';
import { autoCloseIdle, distributeWaiting, runAfterCommit, type AfterCommit } from './attendance.js';
import { tickBotTimers } from './bot/runtime.js';
import { runAiTick } from './ai/agent.js';

// Tarefas periódicas do atendimento (rodam no worker, uma instância por vez via advisory lock):
//  - distribuir conversas da fila quando alguém fica disponível/online;
//  - finalizar conversas paradas há mais tempo que o configurado.
async function locked(lockId: number, fn: (db: Db, after: AfterCommit) => Promise<unknown>): Promise<void> {
  const after: AfterCommit = [];
  await withSystem(async db => {
    const ok = (await db.query('SELECT pg_try_advisory_xact_lock($1) AS ok', [lockId])).rows[0].ok;
    if (ok) await fn(db, after);
  });
  // Envios e eventos só depois do COMMIT.
  await runAfterCommit(after);
}

export const runDistribution = () => locked(727101, distributeWaiting);
export const runAutoClose = () => locked(727102, autoCloseIdle);
/** Robôs: pausas que terminaram e perguntas sem resposta dentro do prazo. */
export const runBotTimers = () => locked(727103, tickBotTimers);

export function startAttendanceJobs(log: (m: string) => void): () => void {
  const t1 = setInterval(() => void runDistribution().catch(err => log(`[fila] ${(err as Error).message}`)), 20_000);
  const t2 = setInterval(() => void runAutoClose().catch(err => log(`[auto-finalizar] ${(err as Error).message}`)), 5 * 60_000);
  const t3 = setInterval(() => void runBotTimers().catch(err => log(`[robô] ${(err as Error).message}`)), 5_000);
  // Agentes de IA: respostas agendadas (sem advisory lock: cada resposta é reservada com SKIP LOCKED).
  let aiBusy = false;
  const t4 = setInterval(() => {
    if (aiBusy) return;
    aiBusy = true;
    void runAiTick(log).catch(err => log(`[ia] ${(err as Error).message}`)).finally(() => { aiBusy = false; });
  }, 1_500);
  return () => { clearInterval(t1); clearInterval(t2); clearInterval(t3); clearInterval(t4); };
}
