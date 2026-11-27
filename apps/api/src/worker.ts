import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { config } from './config.js';
import { migrate } from './db/migrate.js';
import { closePools } from './db/pool.js';
import { redis } from './lib/redis.js';
import { WaManager } from './wa/manager.js';
import { closeQueues } from './wa/queue.js';
import { closeSimSubscriber } from './wa/sim-driver.js';
import { startAttendanceJobs } from './services/attendance-jobs.js';
import { startMaintenance } from './services/maintenance.js';

// Processo separado da API: mantém as sessões de WhatsApp vivas mesmo quando a
// API reinicia. Pode rodar em várias cópias (cada número fica com um só worker).
async function main() {
  await migrate(config.db.owner, () => {});
  const workerId = `${hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;
  const manager = new WaManager(workerId);
  console.log(`[worker] iniciando ${workerId} (driver: ${config.waDriver}, capacidade: ${config.waWorkerCapacity})`);
  await manager.start();
  const stopJobs = startAttendanceJobs(m => console.log(m));
  const stopMaintenance = startMaintenance(m => console.log(m));
  // Sinal de vida para o painel do SaaS (Sistema): some sozinho se o worker parar.
  const beat = () => void redis.set(`worker:hb:${workerId}`, JSON.stringify({
    id: workerId, at: new Date().toISOString(), sessions: manager.sessionCount, driver: config.waDriver,
    rssMb: Math.round(process.memoryUsage().rss / 1048576), uptimeSec: Math.round(process.uptime()),
  }), 'EX', 60).catch(() => {});
  beat();
  const hb = setInterval(beat, 15_000);

  const shutdown = async (signal: string) => {
    console.log(`[worker] ${signal}: encerrando sessões`);
    stopJobs();
    stopMaintenance();
    clearInterval(hb);
    await redis.del(`worker:hb:${workerId}`).catch(() => {});
    await manager.stop();
    await closeQueues();
    await closeSimSubscriber();
    await closePools();
    redis.disconnect();
    process.exit(0);
  };
  // F-03: uma promessa rejeitada sem tratamento (ex.: banco fora no meio de uma tarefa) é registrada,
  // não derruba o processo inteiro.
  process.on('unhandledRejection', err => console.error('[worker] erro não tratado:', (err as Error)?.message ?? err));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(err => {
  console.error('[worker] falha ao iniciar:', err);
  process.exit(1);
});
