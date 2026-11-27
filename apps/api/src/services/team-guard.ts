import type { Permission } from '@plataforma/shared';
import type { Db } from '../db/pool.js';
import { withSystem } from '../db/pool.js';
import { audit } from '../lib/audit.js';
import { forbidden } from '../lib/errors.js';
import type { ClientInfo, TenantAuth } from './auth.js';

// Regras de concessão de acesso dentro da empresa (sempre no servidor):
//  - ninguém altera o próprio acesso (papel, permissões, senha pelo painel de equipe);
//  - o PROPRIETÁRIO só é alterado por ele mesmo;
//  - Administrador só é criado, alterado ou rebaixado por outro Administrador (ou o proprietário);
//  - quem não é Administrador só mexe em quem tem MENOS ou igual acesso que ele,
//    e só concede permissões que ele próprio tem.
// Tentativas negadas ficam no log de auditoria (gravadas fora da transação, que é desfeita).

export const isAdminActor = (a: TenantAuth) => a.isOwner || a.roleKey === 'admin';

/** Permissões efetivas de um vínculo: as do papel + extras − retiradas. */
export async function effectivePermissions(db: Db, membership: { role_id: string; extra_permissions: string[] | null; revoked_permissions: string[] | null }): Promise<Set<string>> {
  const role = (await db.query('SELECT permissions FROM roles WHERE id = $1', [membership.role_id])).rows[0];
  const set = new Set<string>([...(role?.permissions ?? []), ...(membership.extra_permissions ?? [])]);
  for (const p of membership.revoked_permissions ?? []) set.delete(p);
  return set;
}

export async function denyAccessChange(auth: TenantAuth, info: ClientInfo, action: string, targetId: string | null, reason: string, message: string): Promise<never> {
  await withSystem(db => audit(db, {
    tenantId: auth.tenantId, actorUserId: auth.userId, actorKind: 'user', action: 'team.access_denied',
    targetType: action, targetId: targetId ?? undefined, ...info, metadata: { attempted: action, reason },
  })).catch(() => {});
  throw forbidden(message, 'access_change_denied');
}

/** Lista as permissões que o ator não tem (vazia = pode conceder). */
export function missingPermissions(auth: TenantAuth, perms: Iterable<string>): string[] {
  if (isAdminActor(auth)) return [];
  return [...new Set(perms)].filter(p => !auth.permissions.has(p as Permission));
}

/** O ator pode gerenciar este funcionário? (nunca a si mesmo; proprietário e admins protegidos; nunca alguém com mais acesso.) */
export async function assertCanManageMember(db: Db, auth: TenantAuth, info: ClientInfo, target: any, action: string): Promise<void> {
  if (target.user_id === auth.userId) {
    await denyAccessChange(auth, info, action, target.id, 'self', 'Você não pode alterar o próprio acesso. Peça a um Administrador.');
  }
  if (target.is_owner && !auth.isOwner) {
    await denyAccessChange(auth, info, action, target.id, 'owner', 'Só o proprietário da conta pode alterar o próprio acesso.');
  }
  if (target.role_key === 'admin' && !isAdminActor(auth)) {
    await denyAccessChange(auth, info, action, target.id, 'target_admin', 'Só um Administrador pode alterar outro Administrador.');
  }
  const missing = missingPermissions(auth, await effectivePermissions(db, target));
  if (missing.length) {
    await denyAccessChange(auth, info, action, target.id, `target_has_more:${missing.join(',')}`, 'Esta pessoa tem acessos que você não tem. Peça a um Administrador.');
  }
}

/** O ator pode dar este papel (+ extras) a alguém? */
export async function assertCanGrantRole(db: Db, auth: TenantAuth, info: ClientInfo, role: { id: string; key: string; permissions?: string[] }, extra: string[] = [], targetId: string | null = null, action = 'grant_role'): Promise<void> {
  if (role.key === 'admin' && !isAdminActor(auth)) {
    await denyAccessChange(auth, info, action, targetId, 'grant_admin', 'Só um Administrador pode dar o papel de Administrador.');
  }
  const perms = role.permissions ?? (await db.query('SELECT permissions FROM roles WHERE id = $1', [role.id])).rows[0]?.permissions ?? [];
  const missing = missingPermissions(auth, [...perms, ...extra]);
  if (missing.length) {
    await denyAccessChange(auth, info, action, targetId, `grant_more:${missing.join(',')}`, `Você não pode conceder acessos que não tem (${missing.length} permissão(ões)).`);
  }
}
