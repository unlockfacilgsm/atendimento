import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Cpu, Database, HardDrive, RefreshCw, Server, Wrench } from 'lucide-react';
import { platformApi, errorMessage } from '../../lib/api';
import { Badge, Button, Card, CardHeader, ErrorBlock, LoadingBlock, PageHeader, useToast } from '../../components/ui';

interface Status {
  version: string; now: string;
  api: { uptimeSec: number; rssMb: number; node: string };
  db: { sizeMb: number; connections: number; migration: string };
  redis: { usedMemoryMb: number };
  workers: { id: string; at: string; sessions: number; driver: string; rssMb: number; uptimeSec: number }[];
  whatsapp: Record<string, number>;
  queues: Record<string, number>;
  lastMaintenance: { at: string; durationMs: number; purgedTenants: { id: string; name: string; users: number }[]; deleted: Record<string, number> } | null;
  alerts: { level: 'error' | 'warning'; message: string }[];
}

const up = (s: number) => (s < 3600 ? `${Math.round(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`);
const QUEUE_LABEL: Record<string, string> = {
  wa_send_waiting: 'Mensagens na fila de envio', messages_stuck: 'Mensagens presas (>10 min)', messages_failed_24h: 'Mensagens com falha (24 h)',
  webhooks_pending: 'Webhooks na fila', webhooks_stuck: 'Webhooks sem tentativa (>5 min)', webhooks_failed_24h: 'Webhooks que falharam (24 h)',
  ai_pending: 'Respostas de IA na fila', ai_overdue: 'Respostas de IA atrasadas', scheduled_overdue: 'Agendadas atrasadas', campaigns_running: 'Campanhas enviando', wa_send_failed: 'Envios com falha no histórico da fila',
};
const WA_LABEL: Record<string, string> = { connected: 'Conectados', connecting: 'Conectando', qr: 'Aguardando QR', disconnected: 'Desconectados', logged_out: 'Saíram', error: 'Com erro' };

export function SystemPage() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['p-system'], queryFn: () => platformApi.get<Status>('/api/platform/system'), refetchInterval: 15_000 });
  const maint = useMutation({
    mutationFn: () => platformApi.post<{ purgedTenants?: unknown[]; busy?: boolean }>('/api/platform/system/maintenance'),
    onSuccess: r => { void q.refetch(); toast('success', r.busy ? 'A manutenção já está rodando em outro processo.' : `Manutenção concluída (${r.purgedTenants?.length ?? 0} empresa(s) apagada(s)).`); },
    onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const s = q.data!;
  return (
    <div className="animate-in space-y-4">
      <PageHeader title="Sistema" description={`Versão ${s.version} · atualizado ${new Date(s.now).toLocaleTimeString('pt-BR')}`}
        actions={<Button variant="secondary" icon={<RefreshCw className="size-4" />} onClick={() => void q.refetch()}>Atualizar</Button>} />
      {s.alerts.length === 0 ? (
        <Card className="flex items-center gap-2 p-4 text-sm text-success"><CheckCircle2 className="size-4" />Tudo funcionando.</Card>
      ) : s.alerts.map((a, i) => (
        <Card key={i} className={`flex items-center gap-2 p-4 text-sm ${a.level === 'error' ? 'text-danger' : 'text-warning'}`}><AlertTriangle className="size-4 shrink-0" />{a.message}</Card>
      ))}
      <div className="grid gap-3 md:grid-cols-4">
        <Card className="p-4"><p className="flex items-center gap-1 text-[12px] text-muted"><Server className="size-3" />API</p><p className="mt-1 text-lg font-semibold">no ar há {up(s.api.uptimeSec)}</p><p className="text-[12px] text-muted">{s.api.rssMb} MB · Node {s.api.node}</p></Card>
        <Card className="p-4"><p className="flex items-center gap-1 text-[12px] text-muted"><Database className="size-3" />Banco</p><p className="mt-1 text-lg font-semibold">{s.db.sizeMb.toLocaleString('pt-BR')} MB</p><p className="text-[12px] text-muted">{s.db.connections} conexões · {s.db.migration}</p></Card>
        <Card className="p-4"><p className="flex items-center gap-1 text-[12px] text-muted"><HardDrive className="size-3" />Redis</p><p className="mt-1 text-lg font-semibold">{s.redis.usedMemoryMb} MB</p><p className="text-[12px] text-muted">filas e tempo real</p></Card>
        <Card className="p-4"><p className="flex items-center gap-1 text-[12px] text-muted"><Cpu className="size-3" />Workers</p><p className="mt-1 text-lg font-semibold">{s.workers.length} ativo(s)</p><p className="text-[12px] text-muted">{s.workers.reduce((a, w) => a + w.sessions, 0)} número(s) de WhatsApp</p></Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Workers" description="Mantêm o WhatsApp, robôs, IA, campanhas, agendadas e webhooks." />
          <div className="divide-y divide-border">
            {s.workers.length === 0 && <p className="p-4 text-sm text-danger">Nenhum worker enviando sinal de vida.</p>}
            {s.workers.map(w => (
              <div key={w.id} className="px-4 py-2 text-[13px]"><p className="font-mono text-text">{w.id}</p><p className="text-muted">{w.sessions} número(s) · {w.rssMb} MB · no ar há {up(w.uptimeSec)} · driver {w.driver}</p></div>
            ))}
          </div>
        </Card>
        <Card>
          <CardHeader title="Filas" />
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 p-4 text-[13px]">
            {Object.entries(s.queues).map(([k, v]) => <div key={k} className="flex justify-between"><span className="text-muted">{QUEUE_LABEL[k] ?? k}</span><span className={v && /stuck|overdue|failed/.test(k) ? 'font-semibold text-warning' : 'text-text'}>{v}</span></div>)}
          </div>
          <div className="border-t border-border p-4 text-[13px]">
            <p className="mb-1 text-muted">Números de WhatsApp</p>
            <div className="flex flex-wrap gap-1.5">{Object.entries(s.whatsapp).map(([k, v]) => <Badge key={k} tone={k === 'connected' ? 'success' : k === 'error' ? 'danger' : 'neutral'}>{WA_LABEL[k] ?? k}: {v}</Badge>)}{!Object.keys(s.whatsapp).length && <span className="text-muted">nenhum</span>}</div>
          </div>
        </Card>
      </div>
      <Card>
        <CardHeader title="Manutenção" description="De hora em hora: apaga de vez empresas excluídas cujo prazo de retenção acabou e limpa registros técnicos antigos."
          actions={<Button size="sm" variant="secondary" icon={<Wrench className="size-4" />} loading={maint.isPending} onClick={() => maint.mutate()}>Rodar agora</Button>} />
        <div className="p-4 text-[13px]">
          {s.lastMaintenance ? (<>
            <p>Última: {new Date(s.lastMaintenance.at).toLocaleString('pt-BR')} ({s.lastMaintenance.durationMs} ms)</p>
            <p className="text-muted">Registros apagados: {Object.entries(s.lastMaintenance.deleted).map(([k, v]) => `${k} ${v}`).join(' · ') || 'nenhum'}</p>
            {s.lastMaintenance.purgedTenants.length > 0 && <p className="text-muted">Empresas apagadas: {s.lastMaintenance.purgedTenants.map(t => t.name).join(', ')}</p>}
          </>) : <p className="text-muted">Ainda não rodou desde que o Redis foi iniciado.</p>}
        </div>
      </Card>
    </div>
  );
}
