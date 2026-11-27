import { config } from './config.js';
import { buildApp } from './app.js';
import { migrate } from './db/migrate.js';
import { closePools } from './db/pool.js';
import { redis } from './lib/redis.js';
import { startBillingSweeper } from './services/billing.js';

async function main() {
  await migrate(config.db.owner);
  const app = await buildApp();
  const sweeper = startBillingSweeper(msg => app.log.info(msg));
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const shutdown = async (signal: string) => {
    app.log.info(`${signal} recebido, encerrando`);
    clearInterval(sweeper);
    await app.close();
    await closePools();
    redis.disconnect();
    process.exit(0);
  };
  // F-03: uma promessa rejeitada sem tratamento (ex.: banco fora no meio de uma tarefa) é registrada,
  // não derruba o processo inteiro.
  process.on('unhandledRejection', err => console.error('[api] erro não tratado:', (err as Error)?.message ?? err));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch(err => {
  console.error('Falha ao iniciar:', err);
  process.exit(1);
});
