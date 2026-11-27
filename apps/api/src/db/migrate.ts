import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Migrations em SQL puro (apps/api/migrations/NNNN_nome.sql), aplicadas em ordem,
// cada uma numa transação, com o papel dono do banco. Trava por advisory lock
// para dois processos não aplicarem ao mesmo tempo.
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

/** Conecta esperando o banco ficar pronto (ao subir tudo junto, o Postgres pode ainda estar iniciando). */
async function connectWithRetry(connectionString: string, log: (m: string) => void, waitMs = 60_000): Promise<pg.Client> {
  const end = Date.now() + waitMs;
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString });
    client.on('error', err => log(`[migrate] conexão perdida: ${err.message}`));
    try {
      await client.connect();
      return client;
    } catch (err) {
      await client.end().catch(() => {});
      if (Date.now() > end) throw err;
      if (attempt === 1 || attempt % 5 === 0) log(`[migrate] aguardando o banco: ${(err as Error).message}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

export async function migrate(connectionString: string, log = console.log): Promise<string[]> {
  const client = await connectWithRetry(connectionString, log);
  const applied: string[] = [];
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query('CREATE SCHEMA IF NOT EXISTS app');
    await client.query('SET search_path = app, public');
    await client.query(`CREATE TABLE IF NOT EXISTS app.schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query('SELECT name FROM app.schema_migrations')).rows.map(r => r.name));
    const files = (await readdir(dir)).filter(f => /^\d{4}_.+\.sql$/.test(f)).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO app.schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
        log(`[migrate] aplicada ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Falha na migration ${file}: ${(err as Error).message}`);
      }
    }
    if (!applied.length) log('[migrate] banco já está atualizado');
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    await client.end();
  }
  return applied;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const url = process.env.DATABASE_URL_OWNER;
  if (!url) { console.error('DATABASE_URL_OWNER não configurada'); process.exit(1); }
  migrate(url).then(() => process.exit(0)).catch(err => { console.error(err.message); process.exit(1); });
}
