import type { Db } from '../db/pool.js';

export interface AuditEntry {
  tenantId: string | null;
  actorUserId: string | null;
  actorKind: 'user' | 'platform' | 'system' | 'api';
  action: string;
  targetType?: string;
  targetId?: string;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown>;
}

/** Grava no log de auditoria dentro da mesma transação da ação (some junto se ela falhar). */
export async function audit(db: Db, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (tenant_id, actor_user_id, actor_kind, action, target_type, target_id, ip, user_agent, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [e.tenantId, e.actorUserId, e.actorKind, e.action, e.targetType ?? null, e.targetId ?? null,
      e.ip ?? null, e.userAgent?.slice(0, 300) ?? null, JSON.stringify(e.metadata ?? {})],
  );
}
