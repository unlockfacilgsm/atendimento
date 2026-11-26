import { withSystem, type Db } from '../db/pool.js';
import { autoCloseIdle, distributeWaiting, runAfterCommit, type AfterCommit } from './attendance.js';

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

export function startAttendanceJobs(log: (m: string) => void): () => void {
  const t1 = setInterval(() => void runDistribution().catch(err => log(`[fila] ${(err as Error).message}`)), 20_000);
  const t2 = setInterval(() => void runAutoClose().catch(err => log(`[auto-finalizar] ${(err as Error).message}`)), 5 * 60_000);
  return () => { clearInterval(t1); clearInterval(t2); };
}
