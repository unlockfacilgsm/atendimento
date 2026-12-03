import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, CheckCircle2, Circle, Clock3, CreditCard, Palette, Smartphone, UsersRound, Workflow } from 'lucide-react';
import { DEFAULT_TENANT_SETTINGS } from '@jarvis/shared';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { SUB_STATUS, fmtDate } from '../../lib/format';
import { Badge, Card, CardHeader, PageHeader } from '../../components/ui';
import { duration, localDay, type Overview } from './reports/ReportsPage';

interface Step { done: boolean | null; title: string; description: string; to?: string; icon: typeof Palette; phase?: number }

export function DashboardPage() {
  const { me, can } = useAuth();
  const members = useQuery({
    queryKey: ['team-members'], enabled: can('team.manage'),
    queryFn: () => api.get<{ members: { status: string }[] }>('/api/team/members'),
  });
  const wa = useQuery({
    queryKey: ['wa-status'], enabled: can('conversations.view'),
    queryFn: () => api.get<{ connections: { status: string }[] }>('/api/whatsapp/status'),
  });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: unknown[] }>('/api/departments') });
  const bots = useQuery({
    queryKey: ['chatbots'], enabled: can('conversations.view'),
    queryFn: () => api.get<{ chatbots: unknown[] }>('/api/chatbots'),
  });
  const today = localDay();
  const ov = useQuery({
    queryKey: ['report-overview-today', today], enabled: can('reports.view'), refetchInterval: 30_000,
    queryFn: () => api.get<Overview>(`/api/reports/overview?from=${today}&to=${today}`),
  });
  if (!me) return null;
  const activeMembers = members.data?.members.filter(m => m.status === 'active').length;
  const s = me.tenant.settings;
  const customized = me.tenant.hasLogo || s.primaryColor !== DEFAULT_TENANT_SETTINGS.primaryColor;
  const status = me.plan ? SUB_STATUS[me.plan.status] : null;

  const steps: Step[] = [
    { done: customized, title: 'Personalize a empresa', description: 'Logotipo, cor e fuso horário.', to: '/configuracoes', icon: Palette },
    { done: activeMembers === undefined ? null : activeMembers > 1, title: 'Adicione sua equipe', description: 'Funcionários com papéis e permissões.', to: '/equipe', icon: UsersRound },
    { done: wa.data ? wa.data.connections.some(c => c.status === 'connected') : null, title: 'Conecte o WhatsApp', description: 'Número próprio da empresa, por QR Code.', to: '/configuracoes?aba=whatsapp', icon: Smartphone },
    { done: depts.data && bots.data ? depts.data.departments.length > 0 && bots.data.chatbots.length > 0 : null, title: 'Crie departamentos e o primeiro robô', description: 'Distribuição automática e fluxo de boas-vindas.', to: '/chatbots', icon: Workflow },
  ];

  return (
    <div className="animate-in">
      <PageHeader title={`Olá, ${me.user.name.split(' ')[0]}`} description={`Painel de ${me.tenant.name}.`} />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="p-5">
          <div className="flex items-center justify-between"><span className="text-[13px] text-muted">Plano</span><CreditCard className="size-4 text-muted" /></div>
          <p className="mt-2 text-lg font-semibold text-text">{me.plan?.name ?? '—'}</p>
          <div className="mt-2 flex items-center gap-2">
            {status && <Badge tone={status.tone}>{status.label}</Badge>}
            {me.plan?.status === 'trialing' && me.plan.trialEndsAt && <span className="text-xs text-muted">até {fmtDate(me.plan.trialEndsAt)}</span>}
            {me.plan?.status !== 'trialing' && me.plan?.currentPeriodEnd && <span className="text-xs text-muted">vence {fmtDate(me.plan.currentPeriodEnd)}</span>}
          </div>
        </Card>
        <Card className="p-5">
          <div className="flex items-center justify-between"><span className="text-[13px] text-muted">Equipe ativa</span><UsersRound className="size-4 text-muted" /></div>
          <p className="mt-2 text-lg font-semibold text-text">{can('team.manage') ? (activeMembers ?? '…') : '—'}</p>
          <p className="mt-2 text-xs text-muted">{can('team.manage') ? 'funcionário(s) com acesso' : 'Visível para quem gerencia a equipe'}</p>
        </Card>
        <Card className="p-5">
          <div className="flex items-center justify-between"><span className="text-[13px] text-muted">Atendimentos hoje</span><Clock3 className="size-4 text-muted" /></div>
          {can('reports.view') ? (ov.data ? (<>
            <p className="mt-2 text-lg font-semibold text-text">{ov.data.totals.created} nova(s) · {ov.data.totals.closed} finalizada(s)</p>
            <p className="mt-2 text-xs text-muted">
              <span className={ov.data.totals.waiting_now ? 'font-medium text-warning' : ''}>{ov.data.totals.waiting_now} aguardando agora</span>
              {' · '}1ª resposta média {duration(ov.data.totals.avg_first_response_sec)}{' · '}<Link to="/relatorios" className="text-primary underline">relatórios</Link>
            </p>
          </>) : <p className="mt-2 text-lg font-semibold text-muted">…</p>) : (<>
            <p className="mt-2 text-lg font-semibold text-muted">—</p>
            <p className="mt-2 text-xs text-muted">Visível para quem vê relatórios.</p>
          </>)}
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader title="Primeiros passos" description="O básico para começar a atender." />
        <ul className="divide-y divide-border">
          {steps.map(step => {
            const inner = (
              <>
                {step.done ? <CheckCircle2 className="size-5 shrink-0 text-success" /> : step.phase ? <Clock3 className="size-5 shrink-0 text-muted/60" /> : <Circle className="size-5 shrink-0 text-muted/60" />}
                <step.icon className="hidden size-4 shrink-0 text-muted sm:block" />
                <div className="min-w-0 flex-1">
                  <p className={step.phase ? 'text-sm font-medium text-muted' : 'text-sm font-medium text-text'}>{step.title}</p>
                  <p className="text-xs text-muted">{step.description}</p>
                </div>
                {step.phase ? <Badge>Fase {step.phase}</Badge> : step.to && <ArrowRight className="size-4 text-muted" />}
              </>
            );
            return (
              <li key={step.title}>
                {step.to && !step.phase
                  ? <Link to={step.to} className="flex items-center gap-3 px-5 py-3.5 hover:bg-surface-2">{inner}</Link>
                  : <div className="flex items-center gap-3 px-5 py-3.5">{inner}</div>}
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
