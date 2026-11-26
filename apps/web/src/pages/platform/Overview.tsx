import { useQuery } from '@tanstack/react-query';
import { platformApi } from '../../lib/api';
import { SUB_STATUS, fmtMoney } from '../../lib/format';
import { Badge, Card, CardHeader, ErrorBlock, LoadingBlock, PageHeader } from '../../components/ui';
import { Stat } from './PlatformApp';

interface Metrics {
  tenants: { status: string; n: number }[]; subscriptions: { status: string; n: number }[]; users: number;
  online: { tenants: number; users: number }; newTenants30d: number; mrrCents: number; paidLast30dCents: number;
}

export function OverviewPage() {
  const q = useQuery({ queryKey: ['p-metrics'], queryFn: () => platformApi.get<Metrics>('/api/platform/metrics'), refetchInterval: 60_000 });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const m = q.data!;
  const count = (list: { status: string; n: number }[], s: string) => list.find(x => x.status === s)?.n ?? 0;
  return (
    <div className="animate-in">
      <PageHeader title="Visão geral" description="Indicadores de toda a plataforma." />
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Empresas ativas" value={count(m.tenants, 'active')} hint={`${count(m.tenants, 'suspended')} suspensa(s) · ${m.newTenants30d} nova(s) em 30 dias`} />
        <Stat label="Online agora" value={m.online.users} hint={`pessoas em ${m.online.tenants} empresa(s), últimos 20 min`} />
        <Stat label="Receita recorrente (MRR)" value={fmtMoney(m.mrrCents)} hint="assinaturas ativas, valor mensal" />
        <Stat label="Recebido em 30 dias" value={fmtMoney(m.paidLast30dCents)} hint="pagamentos registrados como pagos" />
      </div>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Assinaturas por situação" />
          <ul className="divide-y divide-border">
            {Object.entries(SUB_STATUS).map(([k, v]) => (
              <li key={k} className="flex items-center justify-between px-5 py-3 text-sm"><Badge tone={v.tone}>{v.label}</Badge><span className="font-medium text-text">{count(m.subscriptions, k)}</span></li>
            ))}
          </ul>
        </Card>
        <Card>
          <CardHeader title="Uso da plataforma" description="Métricas que dependem dos próximos módulos." />
          <ul className="divide-y divide-border text-sm">
            <li className="flex justify-between px-5 py-3"><span className="text-muted">Usuários com acesso</span><span className="font-medium text-text">{m.users}</span></li>
            <li className="flex justify-between px-5 py-3"><span className="text-muted">Números de WhatsApp conectados</span><span className="text-muted">Fase 3</span></li>
            <li className="flex justify-between px-5 py-3"><span className="text-muted">Volume de mensagens e atendimentos</span><span className="text-muted">Fases 3–4</span></li>
            <li className="flex justify-between px-5 py-3"><span className="text-muted">Consumo de inteligência artificial</span><span className="text-muted">Fase 7</span></li>
          </ul>
        </Card>
      </div>
    </div>
  );
}
