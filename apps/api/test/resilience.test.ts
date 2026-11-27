import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { appPool, systemPool } from '../src/db/pool.js';
import { config } from '../src/config.js';
import { getApp } from './helpers.js';

// F-03: conexão ociosa derrubada pelo banco matava o processo (evento 'error' sem ouvinte).
// F-04: Redis fora fazia o limitador de requisições responder 500 em tudo.
describe('resiliência a falhas de banco e Redis (F-03/F-04)', () => {
  it('pools têm ouvinte de erro', () => {
    expect(appPool.listenerCount('error')).toBeGreaterThan(0);
    expect(systemPool.listenerCount('error')).toBeGreaterThan(0);
  });

  it('conexão ociosa derrubada pelo Postgres não derruba o processo e o pool se recupera', async () => {
    const client = await appPool.connect();
    const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    client.release();                                   // fica ociosa no pool
    const admin = new pg.Client({ connectionString: config.db.owner });
    await admin.connect();
    const killed = (await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid])).rows[0].ok;
    await admin.end();
    expect(killed).toBe(true);
    await new Promise(r => setTimeout(r, 300));          // o pool recebe o 'error' da conexão morta
    const r = await appPool.query('SELECT 1 AS n');      // e continua atendendo
    expect(r.rows[0].n).toBe(1);
  });

  it('health responde 200 com tudo no ar', async () => {
    const res = await (await getApp()).inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', db: 'ok', redis: 'ok' });
  });
});
