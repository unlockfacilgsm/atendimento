import { withSystem } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { redis } from '../lib/redis.js';
import { storage } from '../lib/storage.js';

// Manutenção (no worker, de hora em hora, uma instância por vez):
//  1. Empresas excluídas há mais que o prazo de retenção: apaga TUDO (banco em cascata + arquivos) e os usuários
//     que só pertenciam a ela. Fica um registro de auditoria da plataforma (sem dados pessoais).
//  2. Registros técnicos antigos: entregas de webhook, passos de robô, eventos de conexão, sessões encerradas.

export const RETENTION = {
  webhookSuccessDays: 30,
  webhookFailedDays: 90,
  botStepsDays: 90,
  waEventsDays: 90,
  sessionsDays: 30,
  followupLogDays: 180,
} as const;

export interface MaintenanceReport {
  at: string;
  purgedTenants: { id: string; name: string; users: number }[];
  deleted: Record<string, number>;
  durationMs: number;
}

export async function runMaintenance(log: (m: string) => void = () => {}): Promise<MaintenanceReport | null> {
  const started = Date.now();
  const report = await withSystem(async db => {
    if (!(await db.query('SELECT pg_try_advisory_xact_lock(727106) AS ok')).rows[0].ok) return null;
    const purgedTenants: MaintenanceReport['purgedTenants'] = [];
    const due = (await db.query(
      `SELECT id, name, slug FROM tenants WHERE deleted_at IS NOT NULL AND retention_until IS NOT NULL AND retention_until <= now() LIMIT 20 FOR UPDATE SKIP LOCKED`,
    )).rows;
    for (const t of due) {
      // Usuários que só existem nesta empresa (e não são administradores da plataforma).
      const users = (await db.query(
        `SELECT m.user_id FROM memberships m WHERE m.tenant_id = $1
            AND NOT EXISTS (SELECT 1 FROM memberships o WHERE o.user_id = m.user_id AND o.tenant_id <> $1)
            AND NOT EXISTS (SELECT 1 FROM platform_admins p WHERE p.user_id = m.user_id)`, [t.id],
      )).rows.map(r => r.user_id);
      await db.query('DELETE FROM tenants WHERE id = $1', [t.id]);
      if (users.length) await db.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
      await audit(db, { tenantId: null, actorUserId: null, actorKind: 'system', action: 'platform.tenant_purged', targetType: 'tenant', targetId: t.id, metadata: { slug: t.slug, users: users.length } });
      purgedTenants.push({ id: t.id, name: t.name, users: users.length });
    }
    const del = async (name: string, sql: string) => { deleted[name] = (await db.query(sql)).rowCount ?? 0; };
    const deleted: Record<string, number> = {};
    await del('webhook_deliveries', `DELETE FROM webhook_deliveries WHERE (status = 'success' AND created_at < now() - interval '${RETENTION.webhookSuccessDays} days')
                                        OR (status = 'failed' AND created_at < now() - interval '${RETENTION.webhookFailedDays} days')`);
    await del('bot_steps', `DELETE FROM bot_steps WHERE created_at < now() - interval '${RETENTION.botStepsDays} days'`);
    await del('wa_events', `DELETE FROM wa_events WHERE created_at < now() - interval '${RETENTION.waEventsDays} days'`);
    await del('sessions', `DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < now() - interval '${RETENTION.sessionsDays} days')
                              OR expires_at < now() - interval '${RETENTION.sessionsDays} days'`);
    // Autenticação por e-mail: códigos e tentativas só importam por algumas horas.
    await del('email_codes', `DELETE FROM email_codes WHERE created_at < now() - interval '2 days'`);
    await del('auth_failures', `DELETE FROM auth_failures WHERE created_at < now() - interval '2 days'`);
    await del('trusted_devices', `DELETE FROM trusted_devices WHERE expires_at < now() - interval '7 days' OR revoked_at < now() - interval '7 days'`);
    await del('followup_log', `DELETE FROM followup_log WHERE created_at < now() - interval '${RETENTION.followupLogDays} days'`);
    return { purgedTenants, deleted };
  });
  if (!report) return null;
  // Arquivos só depois do COMMIT (se a transação falhar, nada some do disco).
  for (const t of report.purgedTenants) {
    await storage.removeTenant(t.id).catch(err => log(`[manutenção] falha ao apagar arquivos de ${t.id}: ${(err as Error).message}`));
    log(`[manutenção] empresa ${t.name} apagada definitivamente (${t.users} usuário(s))`);
  }
  const full: MaintenanceReport = { at: new Date().toISOString(), ...report, durationMs: Date.now() - started };
  await redis.set('maintenance:last', JSON.stringify(full)).catch(() => {});
  return full;
}

export function startMaintenance(log: (m: string) => void): () => void {
  const run = () => void runMaintenance(log).catch(err => log(`[manutenção] ${(err as Error).message}`));
  const first = setTimeout(run, 60_000);
  const t = setInterval(run, 3600_000);
  return () => { clearTimeout(first); clearInterval(t); };
}
