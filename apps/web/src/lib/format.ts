import type { TenantSettings } from '@plataforma/shared';

// Datas sempre no fuso e no formato configurados pela empresa.
let prefs: Pick<TenantSettings, 'timezone' | 'dateFormat' | 'timeFormat'> = {
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Sao_Paulo',
  dateFormat: 'dd/MM/yyyy',
  timeFormat: '24h',
};
export function setFormatPrefs(p: Partial<typeof prefs>) { prefs = { ...prefs, ...p }; }

function parts(d: Date) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: prefs.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: prefs.timeFormat === '12h',
  });
  const o = Object.fromEntries(f.formatToParts(d).map(p => [p.type, p.value]));
  return o as Record<string, string>;
}

export function fmtDate(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const p = parts(new Date(v));
  return prefs.dateFormat.replace('dd', p.day).replace('MM', p.month).replace('yyyy', p.year);
}

export function fmtDateTime(v: string | Date | null | undefined): string {
  if (!v) return '—';
  const p = parts(new Date(v));
  const time = prefs.timeFormat === '12h' ? `${p.hour}:${p.minute} ${p.dayPeriod ?? ''}`.trim() : `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
  return `${fmtDate(v)} ${time}`;
}

export function fmtRelative(v: string | null | undefined): string {
  if (!v) return 'nunca';
  const diff = (Date.now() - new Date(v).getTime()) / 1000;
  if (diff < 60) return 'agora';
  if (diff < 3600) return `há ${Math.floor(diff / 60)} min`;
  if (diff < 86400) return `há ${Math.floor(diff / 3600)} h`;
  if (diff < 30 * 86400) return `há ${Math.floor(diff / 86400)} d`;
  return fmtDate(v);
}

export function fmtMoney(cents: number, currency = 'BRL'): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency });
}

export const SUB_STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'primary' }> = {
  trialing: { label: 'Em teste', tone: 'primary' },
  active: { label: 'Ativa', tone: 'success' },
  past_due: { label: 'Em atraso', tone: 'warning' },
  suspended: { label: 'Suspensa', tone: 'danger' },
  cancelled: { label: 'Cancelada', tone: 'neutral' },
};

export const TENANT_STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  active: { label: 'Ativa', tone: 'success' },
  suspended: { label: 'Suspensa', tone: 'danger' },
  cancelled: { label: 'Excluída', tone: 'neutral' },
};

// Nome legível para as ações registradas na auditoria.
const ACTIONS: Record<string, string> = {
  'tenant.created': 'Empresa criada',
  'auth.login': 'Entrou no sistema',
  'auth.failed': 'Tentativa de login com senha errada',
  'auth.locked': 'Acesso bloqueado por tentativas',
  'auth.switch_tenant': 'Trocou de empresa',
  'auth.password_changed': 'Trocou a própria senha',
  'auth.profile_updated': 'Atualizou o perfil',
  'auth.refresh_reuse_detected': 'Sessão encerrada por suspeita de roubo de token',
  'team.member_added': 'Funcionário adicionado',
  'team.member_updated': 'Funcionário alterado',
  'team.password_reset': 'Senha de funcionário redefinida',
  'team.sessions_revoked': 'Sessões de funcionário encerradas',
  'team.role_created': 'Papel criado',
  'team.role_updated': 'Papel alterado',
  'team.role_deleted': 'Papel excluído',
  'settings.updated': 'Configurações alteradas',
  'settings.logo_updated': 'Logotipo alterado',
  'settings.logo_removed': 'Logotipo removido',
  'subscription.changed': 'Assinatura alterada',
  'subscription.trial_ended': 'Teste grátis terminou',
  'subscription.past_due': 'Assinatura em atraso',
  'subscription.suspended_for_debt': 'Assinatura suspensa por falta de pagamento',
  'subscription.cancelled_at_period_end': 'Assinatura cancelada no fim do período',
  'payment.recorded': 'Pagamento registrado',
  'platform.tenant_suspended': 'Empresa suspensa',
  'platform.tenant_reactivated': 'Empresa reativada',
  'platform.tenant_deleted': 'Empresa excluída',
  'platform.tenant_updated': 'Empresa alterada',
  'platform.sessions_revoked': 'Sessões da empresa encerradas',
  'platform.plan_created': 'Plano criado',
  'platform.plan_updated': 'Plano alterado',
  'platform.auth.login': 'Administrador do SaaS entrou',
  'platform.auth.denied': 'Login no painel do SaaS recusado',
  'platform.totp_enabled': 'Verificação em duas etapas ativada',
  'platform.admin_created': 'Administrador do SaaS criado',
};
export const actionLabel = (a: string) => ACTIONS[a] ?? a;
