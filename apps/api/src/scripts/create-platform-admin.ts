import { emailSchema, passwordSchema } from '@plataforma/shared';
import { withSystem, closePools } from '../db/pool.js';
import { hashPassword } from '../lib/crypto.js';
import { audit } from '../lib/audit.js';

// Uso: npm run create-platform-admin -w @plataforma/api -- <email> "<nome>" <senha>
// Cria (ou promove) um administrador geral do SaaS. Só pela linha de comando:
// não existe rota HTTP que crie administrador do SaaS.
async function main() {
  const [emailArg, name, password] = process.argv.slice(2);
  const email = emailSchema.parse(emailArg);
  if (!name) throw new Error('Informe o nome');
  passwordSchema.parse(password);
  await withSystem(async db => {
    const existing = (await db.query('SELECT id FROM users WHERE email = $1', [email])).rows[0];
    const userId = existing?.id ?? (await db.query(
      'INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [email, name, await hashPassword(password)],
    )).rows[0].id;
    await db.query('INSERT INTO platform_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
    await audit(db, { tenantId: null, actorUserId: userId, actorKind: 'system', action: 'platform.admin_created', targetType: 'user', targetId: userId });
    console.log(existing ? `Usuário existente promovido a administrador do SaaS (a senha NÃO foi alterada).` : 'Administrador do SaaS criado.');
  });
  await closePools();
}

main().then(() => process.exit(0)).catch(err => { console.error(err.message); process.exit(1); });
