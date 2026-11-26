import { withSystem, closePools } from '../db/pool.js';
import { migrate } from '../db/migrate.js';
import { seedPlans } from '../db/default-plans.js';
import { config } from '../config.js';

async function main() {
  await migrate(config.db.owner);
  await withSystem(db => seedPlans(db, console.log));
  await closePools();
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
