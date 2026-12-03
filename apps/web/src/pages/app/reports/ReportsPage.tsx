import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, Star } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { Button, Card, CardHeader, ErrorBlock, Field, Input, LoadingBlock, PageHeader, Select, cx, useToast } from '../../../components/ui';

export interface Overview {
  totals: { created: number; closed: number; avg_first_response_sec: number | null; avg_resolution_sec: number | null; avg_wait_sec: number | null; messages_in: number; messages_out: number; open_now: number; waiting_now: number; with_bot_now: number };
  byOrigin: { agent: number; ai: number; bot: number; campaign: number; system: number };
  automation: { bot_sessions: number; bot_transferred: number; ai_conversations: number; ai_handoffs: number };
  daily: { day: string; created: number; closed: number; messages_in: number }[];
  byHour: number[];
  ratings: { count: number; average: number | null; distribution: number[] };
}
interface AgentRow { id: string; name: string; assigned: number; closed: number; messages: number; avg_first_response_sec: number | null; avg_resolution_sec: number | null; rating: number | null; open_now: number }
interface DeptRow { id: string; name: string; created: number; closed: number; avg_wait_sec: number | null; avg_resolution_sec: number | null; waiting_now: number }
interface CrmRow { id: string; name: string; created: number; won: number; lost: number; won_value: number; open_value: number; conversion: number | null }

export const localDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA').format(d);
export function duration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ${Math.round((sec % 3600) / 60)} min`;
  return `${Math.round(sec / 86400 * 10) / 10} dias`;
}
const brl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const PRESETS = [{ label: 'Hoje', days: 0 }, { label: '7 dias', days: 6 }, { label: '30 dias', days: 29 }, { label: '90 dias', days: 89 }];

export function Kpi({ label, value, hint, tone }: { label: string; value: string | number; hint?: string; tone?: 'warning' | 'success' }) {
  return (
    <Card className="p-4">
      <p className="text-[12px] text-muted">{label}</p>
      <p className={cx('mt-1 text-2xl font-semibold', tone === 'warning' ? 'text-warning' : tone === 'success' ? 'text-success' : 'text-text')}>{value}</p>
      {hint && <p className="mt-0.5 text-[11px] text-muted">{hint}</p>}
    </Card>
  );
}

export function Bars({ values, labels, height = 120, title }: { values: number[]; labels: string[]; height?: number; title?: (i: number) => string }) {
  const max = Math.max(1, ...values);
  return (
    <div>
      <div className="flex items-end gap-[3px]" style={{ height }}>
        {values.map((v, i) => (
          <div key={i} className="flex-1" title={title ? title(i) : `${labels[i]}: ${v}`}>
            <div className="rounded-t bg-primary" style={{ height: `${Math.max(v ? 3 : 1, (v / max) * height)}px`, opacity: v ? 1 : 0.25 }} />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-muted"><span>{labels[0]}</span><span>{labels[Math.floor(labels.length / 2)]}</span><span>{labels.at(-1)}</span></div>
    </div>
  );
}

export function ReportsPage() {
  const { me } = useAuth();
  const toast = useToast();
  const [from, setFrom] = useState(localDay(new Date(Date.now() - 6 * 86400_000)));
  const [to, setTo] = useState(localDay());
  const [departmentId, setDepartmentId] = useState('');
  const [userId, setUserId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const qs = useMemo(() => new URLSearchParams(Object.entries({ from, to, departmentId, userId, connectionId }).filter(([, v]) => v)).toString(), [from, to, departmentId, userId, connectionId]);
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string }[] }>('/api/departments') });
  const people = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: { id: string; name: string }[] }>('/api/agents') });
  const conns = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: { id: string; name: string }[] }>('/api/whatsapp/connections') });
  const advanced = !!me?.plan?.features?.reports;
  const ov = useQuery({ queryKey: ['report-overview', qs], queryFn: () => api.get<Overview>(`/api/reports/overview?${qs}`) });
  const agents = useQuery({ queryKey: ['report-agents', qs], enabled: advanced, queryFn: () => api.get<{ agents: AgentRow[] }>(`/api/reports/agents?${qs}`) });
  const deps = useQuery({ queryKey: ['report-depts', qs], enabled: advanced, queryFn: () => api.get<{ departments: DeptRow[] }>(`/api/reports/departments?${qs}`) });
  const crm = useQuery({ queryKey: ['report-crm', qs], enabled: advanced, queryFn: () => api.get<{ pipelines: CrmRow[] }>(`/api/reports/crm?${qs}`) });
  const exportCsv = async (type: string) => {
    try { await api.download(`/api/reports/export?${qs}&type=${type}`, `relatorio-${type}-${from}_${to}.csv`); } catch (e) { toast('error', errorMessage(e)); }
  };
  const preset = (days: number) => { setFrom(localDay(new Date(Date.now() - days * 86400_000))); setTo(localDay()); };
  const o = ov.data;
  const ExportBtn = ({ type }: { type: string }) => advanced ? <Button size="sm" variant="ghost" icon={<Download className="size-4" />} onClick={() => void exportCsv(type)}>CSV</Button> : null;

  return (
    <div className="animate-in">
      <PageHeader title="Relatórios" description="Desempenho do atendimento, da equipe, da automação e das vendas no período." />
      <Card className="mb-4 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex gap-1">{PRESETS.map(p => {
            const on = to === localDay() && from === localDay(new Date(Date.now() - p.days * 86400_000));
            return <Button key={p.label} size="sm" variant={on ? 'primary' : 'secondary'} aria-pressed={on} onClick={() => preset(p.days)}>{p.label}</Button>;
          })}</div>
          <Field label="De">{i => <Input id={i} type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} />}</Field>
          <Field label="Até">{i => <Input id={i} type="date" value={to} min={from} onChange={e => setTo(e.target.value)} />}</Field>
          <Field label="Departamento">{i => <Select id={i} value={departmentId} onChange={e => setDepartmentId(e.target.value)}><option value="">Todos</option>{depts.data?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field>
          <Field label="Atendente">{i => <Select id={i} value={userId} onChange={e => setUserId(e.target.value)}><option value="">Todos</option>{people.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
          <Field label="Número">{i => <Select id={i} value={connectionId} onChange={e => setConnectionId(e.target.value)}><option value="">Todos</option>{conns.data?.connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>}</Field>
        </div>
      </Card>

      {ov.isLoading ? <LoadingBlock /> : ov.error ? <ErrorBlock error={ov.error} onRetry={() => void ov.refetch()} /> : o && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Kpi label="Conversas novas" value={o.totals.created} />
            <Kpi label="Finalizadas" value={o.totals.closed} />
            <Kpi label="1ª resposta (média)" value={duration(o.totals.avg_first_response_sec)} hint="Da chegada até a primeira mensagem de um atendente" />
            <Kpi label="Resolução (média)" value={duration(o.totals.avg_resolution_sec)} hint="Da chegada até finalizar" />
            <Kpi label="Espera na fila (média)" value={duration(o.totals.avg_wait_sec)} hint="Até alguém assumir" />
            <Kpi label="Mensagens recebidas" value={o.totals.messages_in.toLocaleString('pt-BR')} />
            <Kpi label="Mensagens enviadas" value={o.totals.messages_out.toLocaleString('pt-BR')} hint={`Equipe ${o.byOrigin.agent} · Robô ${o.byOrigin.bot} · IA ${o.byOrigin.ai} · Campanhas ${o.byOrigin.campaign}`} />
            <Kpi label="Agora" value={`${o.totals.waiting_now} aguardando`} hint={`${o.totals.open_now} abertas · ${o.totals.with_bot_now} com robô/IA`} tone={o.totals.waiting_now ? 'warning' : undefined} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Conversas por dia" actions={<ExportBtn type="daily" />} />
              <div className="p-4"><Bars values={o.daily.map(d => d.created)} labels={o.daily.map(d => d.day.slice(8, 10) + '/' + d.day.slice(5, 7))} title={i => `${o.daily[i].day.split('-').reverse().join('/')}: ${o.daily[i].created} novas, ${o.daily[i].closed} finalizadas, ${o.daily[i].messages_in} mensagens`} /></div>
            </Card>
            <Card>
              <CardHeader title="Mensagens recebidas por hora" description="Ajuda a montar a escala da equipe." />
              <div className="p-4"><Bars values={o.byHour} labels={o.byHour.map((_, h) => `${h}h`)} /></div>
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader title="Avaliações" />
              <div className="flex items-center gap-6 p-4">
                <div className="text-center"><p className="text-3xl font-semibold text-text">{o.ratings.average ?? '—'}</p><p className="flex items-center gap-1 text-[12px] text-muted"><Star className="size-3" />{o.ratings.count} avaliação(ões)</p></div>
                <div className="flex-1 space-y-1">{[5, 4, 3, 2, 1].map(s => {
                  const n = o.ratings.distribution[s - 1];
                  return <div key={s} className="flex items-center gap-2 text-[12px]"><span className="w-3 text-muted">{s}</span><div className="h-2 flex-1 overflow-hidden rounded-full bg-surface-2"><div className="h-full bg-primary" style={{ width: `${o.ratings.count ? (n / o.ratings.count) * 100 : 0}%` }} /></div><span className="w-6 text-right text-muted">{n}</span></div>;
                })}</div>
              </div>
            </Card>
            <Card>
              <CardHeader title="Automação" />
              <div className="grid grid-cols-2 gap-3 p-4 text-sm">
                <div><p className="text-[12px] text-muted">Execuções do robô</p><p className="text-lg font-semibold">{o.automation.bot_sessions}</p><p className="text-[12px] text-muted">{o.automation.bot_transferred} transferidas para pessoas</p></div>
                <div><p className="text-[12px] text-muted">Conversas com IA</p><p className="text-lg font-semibold">{o.automation.ai_conversations}</p><p className="text-[12px] text-muted">{o.automation.ai_handoffs} passaram para pessoas</p></div>
              </div>
            </Card>
          </div>

          {!advanced ? (
            <Card className="p-5 text-sm text-muted">Relatórios por atendente, departamento e vendas, e a exportação em CSV, fazem parte dos planos com relatórios avançados.</Card>
          ) : (<>
            <Card>
              <CardHeader title="Por atendente" actions={<ExportBtn type="agents" />} />
              <Table head={['Atendente', 'Recebidas', 'Finalizadas', 'Mensagens', '1ª resposta', 'Resolução', 'Avaliação', 'Abertas agora']}
                rows={(agents.data?.agents ?? []).map(a => [a.name, a.assigned, a.closed, a.messages, duration(a.avg_first_response_sec), duration(a.avg_resolution_sec), a.rating ?? '—', a.open_now])} />
            </Card>
            <Card>
              <CardHeader title="Por departamento" actions={<ExportBtn type="departments" />} />
              <Table head={['Departamento', 'Novas', 'Finalizadas', 'Espera', 'Resolução', 'Aguardando agora']}
                rows={(deps.data?.departments ?? []).map(d => [d.name, d.created, d.closed, duration(d.avg_wait_sec), duration(d.avg_resolution_sec), d.waiting_now])} />
            </Card>
            <Card>
              <CardHeader title="Vendas (CRM)" actions={<ExportBtn type="crm" />} />
              <Table head={['Pipeline', 'Criadas', 'Ganhas', 'Perdidas', 'Valor ganho', 'Em aberto', 'Conversão']}
                rows={(crm.data?.pipelines ?? []).map(p => [p.name, p.created, p.won, p.lost, brl(p.won_value), brl(p.open_value), p.conversion === null ? '—' : `${p.conversion}%`])} />
            </Card>
            <div className="flex justify-end"><Button variant="secondary" icon={<Download className="size-4" />} onClick={() => void exportCsv('conversations')}>Exportar todas as conversas do período (CSV)</Button></div>
          </>)}
        </div>
      )}
    </div>
  );
}

function Table({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  return (
    <div className="overflow-x-auto" tabIndex={0}>
      <table className="w-full text-sm">
        <thead className="text-left text-[12px] text-muted"><tr>{head.map((h, i) => <th key={h} className={cx('px-4 py-2', i > 0 && 'text-right')}>{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-border">
          {rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={cx('px-4 py-2', j > 0 && 'text-right')}>{c}</td>)}</tr>)}
          {rows.length === 0 && <tr><td colSpan={head.length} className="px-4 py-6 text-center text-muted">Sem dados no período.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
