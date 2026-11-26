// Verificação manual do driver real: pede um QR ao WhatsApp e encerra (não vincula nada).
// Uso: npm run check-baileys -w @plataforma/api
import { systemPool, closePools } from '../db/pool.js';
import { BaileysDriver } from '../wa/baileys-driver.js';
import { clearDbAuthState } from '../wa/auth-state.js';

const tenant = (await systemPool.query('SELECT id FROM tenants ORDER BY created_at LIMIT 1')).rows[0];
if (!tenant) { console.log('Crie uma empresa antes.'); process.exit(1); }
const conn = (await systemPool.query(`INSERT INTO wa_connections (tenant_id, name, desired_state) VALUES ($1, 'verificação baileys', 'stopped') RETURNING id`, [tenant.id])).rows[0];
const statuses: string[] = [];
const driver = new BaileysDriver({
  connectionId: conn.id, tenantId: tenant.id, log: m => console.log('[log]', m),
  handlers: { onStatus: s => { statuses.push(s.status); console.log('[status]', s.status, s.status === 'qr' ? `(QR com ${s.qr.length} caracteres)` : ''); }, onMessage: async () => {}, onReceipt: async () => {} },
});
await driver.start();
const end = Date.now() + 30_000;
while (!statuses.includes('qr') && Date.now() < end) await new Promise(r => setTimeout(r, 300));
const keys = (await systemPool.query('SELECT count(*)::int AS n FROM wa_auth WHERE connection_id = $1', [conn.id])).rows[0].n;
console.log(statuses.includes('qr') ? `OK: o WhatsApp devolveu o QR. Chaves de sessão gravadas (cifradas): ${keys}` : 'FALHA: sem QR em 30 s');
await driver.stop();
await clearDbAuthState(conn.id);
await systemPool.query('DELETE FROM wa_connections WHERE id = $1', [conn.id]);
await closePools();
process.exit(0);
