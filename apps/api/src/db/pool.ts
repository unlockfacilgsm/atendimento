import pg from 'pg';
import { config } from '../config.js';

// Datas e números grandes chegam como texto/Date padrão; bigint vira number
// (contadores nunca passam de 2^53).
pg.types.setTypeParser(20, v => Number(v));

const opts = (connectionString: string, max: number): pg.PoolConfig => ({
  connectionString,
  max,
  options: `-c search_path=${config.db.schema},public`,
});

// appPool: papel SEM BYPASSRLS. Toda rota de empresa usa este, dentro de withTenant.
export const appPool = new pg.Pool(opts(config.db.app, 20));
// systemPool: papel COM BYPASSRLS. Só login, painel do SaaS e tarefas internas.
export const systemPool = new pg.Pool(opts(config.db.system, 10));

export type Db = pg.PoolClient;

/**
 * Executa `fn` numa transação em que o Postgres só enxerga as linhas da empresa
 * `tenantId` (Row-Level Security). Mesmo uma consulta sem WHERE tenant_id não
 * vaza dados de outra empresa.
 */
export async function withTenant<T>(tenantId: string, userId: string | null, fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [tenantId, userId ?? '']);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Transação com o papel de sistema (vê todas as empresas). Usar com cuidado. */
export async function withSystem<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await systemPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closePools(): Promise<void> {
  await Promise.all([appPool.end(), systemPool.end()]);
}
