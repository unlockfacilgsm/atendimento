import pg from 'pg';

// Recria o schema do banco de teste e aplica as migrations do zero.
export default async function setup() {
  const url = 'postgres://plataforma_owner:dev_owner_pw@localhost:5441/plataforma_test';
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS app CASCADE');
  await c.end();
  const { migrate } = await import('../src/db/migrate.js');
  await migrate(url, () => {});
}
