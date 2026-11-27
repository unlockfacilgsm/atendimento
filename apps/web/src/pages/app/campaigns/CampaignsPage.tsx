import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Copy, ImageIcon, Megaphone, Pause, Pencil, Play, Plus, Rocket, Trash2, Users } from 'lucide-react';
import { TEMPLATE_VARS } from '@plataforma/shared';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import {
  Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Textarea, cx, useToast,
} from '../../../components/ui';

interface Audience { tagIds: string[]; tagMatch: 'any' | 'all'; excludeTagIds: string[]; ownerUserId: string | null; stageId: string | null; createdFrom: string | null; createdTo: string | null; contactIds: string[] }
interface Stats { total: number; pending: number; sent: number; skipped: number; failed: number; delivered: number; read: number; replied: number; opted_out: number }
type Status = 'draft' | 'scheduled' | 'running' | 'paused' | 'completed' | 'cancelled';
interface Campaign {
  id: string; name: string; status: Status; connectionId: string | null; connectionName: string | null; body: string;
  media: { id: string; url: string; mime: string; filename: string | null } | null; audience: Audience;
  minDelaySec: number; maxDelaySec: number; dailyLimit: number; windowStart: string; windowEnd: string;
  scheduledAt: string | null; pauseReason: string | null; total: number; createdByName: string | null; launchedAt: string | null; startedAt: string | null; finishedAt: string | null; createdAt: string;
  stats: Stats | null;
}

const STATUS: Record<Status, { label: string; tone: 'neutral' | 'primary' | 'success' | 'warning' | 'danger' }> = {
  draft: { label: 'Rascunho', tone: 'neutral' }, scheduled: { label: 'Agendada', tone: 'primary' }, running: { label: 'Enviando', tone: 'success' },
  paused: { label: 'Pausada', tone: 'warning' }, completed: { label: 'Concluída', tone: 'neutral' }, cancelled: { label: 'Cancelada', tone: 'danger' },
};
const EMPTY_AUDIENCE: Audience = { tagIds: [], tagMatch: 'any', excludeTagIds: [], ownerUserId: null, stageId: null, createdFrom: null, createdTo: null, contactIds: [] };
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');
const dt = (s: string | null) => (s ? new Date(s).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '');

export function CampaignsPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['campaigns'], queryFn: () => api.get<{ campaigns: Campaign[] }>('/api/campaigns'), refetchInterval: 5000 });
  const [editing, setEditing] = useState<Campaign | 'new' | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Campaign | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['campaigns'] });
  const del = useMutation({ mutationFn: (c: Campaign) => api.del(`/api/campaigns/${c.id}`), onSuccess: () => { setDeleting(null); refresh(); }, onError: e => { setDeleting(null); toast('error', errorMessage(e)); } });
  const dup = useMutation({ mutationFn: (c: Campaign) => api.post(`/api/campaigns/${c.id}/duplicate`), onSuccess: () => { refresh(); toast('success', 'Cópia criada como rascunho.'); }, onError: e => toast('error', errorMessage(e)) });

  return (
    <div className="animate-in">
      <PageHeader title="Campanhas" description="Mensagens para vários contatos, com envio espaçado, limite diário e descadastro automático (o cliente responde SAIR)."
        actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Nova campanha</Button>} />
      <Card className="mb-4 p-4 text-[13px] text-muted">
        Envie só para quem conhece sua empresa e aceitou receber mensagens. Disparos em massa para listas compradas fazem o WhatsApp bloquear o número.
        Use intervalos longos, limite diário baixo nos primeiros dias e sempre deixe claro como sair.
      </Card>
      {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : (q.data?.campaigns ?? []).length === 0 ? (
        <Card><EmptyState icon={<Megaphone className="size-5" />} title="Nenhuma campanha" description="Escolha o público por etiquetas, vendedor, etapa do funil ou data de cadastro." /></Card>
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[12px] text-muted"><tr>
                <th className="px-4 py-2">Campanha</th><th className="px-4 py-2">Situação</th><th className="px-4 py-2 text-right">Enviadas</th>
                <th className="px-4 py-2 text-right">Entregues</th><th className="px-4 py-2 text-right">Lidas</th><th className="px-4 py-2 text-right">Respostas</th><th className="px-4 py-2" />
              </tr></thead>
              <tbody className="divide-y divide-border">
                {q.data!.campaigns.map(c => (
                  <tr key={c.id} className="hover:bg-surface-2">
                    <td className="cursor-pointer px-4 py-2.5" onClick={() => (c.status === 'draft' ? setEditing(c) : setViewing(c.id))}>
                      <p className="font-medium text-text">{c.name}</p>
                      <p className="text-[12px] text-muted">{c.connectionName ?? 'sem número'} · {c.status === 'scheduled' ? `agendada para ${dt(c.scheduledAt)}` : c.launchedAt ? `disparada ${dt(c.launchedAt)}` : `criada ${dt(c.createdAt)}`}</p>
                    </td>
                    <td className="px-4 py-2.5"><Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>{c.pauseReason && c.status !== 'completed' && <p className="mt-1 max-w-56 text-[11px] text-muted">{c.pauseReason}</p>}</td>
                    <td className="px-4 py-2.5 text-right">{c.stats ? `${c.stats.sent} / ${c.stats.total}` : '—'}</td>
                    <td className="px-4 py-2.5 text-right">{c.stats ? pct(c.stats.delivered, c.stats.sent) : '—'}</td>
                    <td className="px-4 py-2.5 text-right">{c.stats ? pct(c.stats.read, c.stats.sent) : '—'}</td>
                    <td className="px-4 py-2.5 text-right">{c.stats ? c.stats.replied : '—'}</td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      {c.status === 'draft' && <Button size="sm" variant="ghost" onClick={() => setEditing(c)} aria-label="Editar"><Pencil className="size-4" /></Button>}
                      <Button size="sm" variant="ghost" onClick={() => dup.mutate(c)} aria-label="Duplicar"><Copy className="size-4" /></Button>
                      {['draft', 'completed', 'cancelled'].includes(c.status) && can('campaigns.create') && <Button size="sm" variant="ghost" onClick={() => setDeleting(c)} aria-label="Excluir"><Trash2 className="size-4" /></Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
      {editing && <CampaignModal campaign={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={refresh} />}
      {viewing && <CampaignDetail id={viewing} onClose={() => setViewing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir campanha" message={<>Excluir <b className="text-text">{deleting?.name}</b>? As mensagens já enviadas continuam no histórico das conversas.</>} />
    </div>
  );
}

function CampaignModal({ campaign, onClose, onSaved }: { campaign: Campaign | null; onClose: () => void; onSaved: () => void }) {
  const { can } = useAuth();
  const toast = useToast();
  const conns = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: { id: string; name: string; status: string }[] }>('/api/whatsapp/connections') });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<{ tags: { id: string; name: string }[] }>('/api/tags') });
  const people = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: { id: string; name: string }[] }>('/api/agents') });
  const pipes = useQuery({ queryKey: ['pipelines'], enabled: can('crm.manage'), queryFn: () => api.get<{ pipelines: { id: string; name: string; stages: { id: string; name: string }[] }[] }>('/api/pipelines') });
  const [f, setF] = useState({
    name: campaign?.name ?? '', connectionId: campaign?.connectionId ?? null as string | null, body: campaign?.body ?? '',
    mediaId: campaign?.media?.id ?? null as string | null, audience: campaign?.audience ?? EMPTY_AUDIENCE,
    minDelaySec: campaign?.minDelaySec ?? 15, maxDelaySec: campaign?.maxDelaySec ?? 45, dailyLimit: campaign?.dailyLimit ?? 300,
    windowStart: campaign?.windowStart ?? '08:00', windowEnd: campaign?.windowEnd ?? '20:00',
  });
  const [media, setMedia] = useState(campaign?.media ?? null);
  const [id, setId] = useState(campaign?.id ?? null);
  const [launch, setLaunch] = useState<'now' | 'later' | null>(null);
  const [when, setWhen] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const setA = (p: Partial<Audience>) => setF(v => ({ ...v, audience: { ...v.audience, ...p } }));

  const [preview, setPreview] = useState<{ total: number; optedOut: number; sample: { id: string; name: string | null; phone: string }[] } | null>(null);
  useEffect(() => {
    const t = setTimeout(() => { api.post<typeof preview>('/api/campaigns/audience-preview', f.audience).then(setPreview).catch(() => setPreview(null)); }, 300);
    return () => clearTimeout(t);
  }, [f.audience]);

  async function persist(): Promise<string> {
    if (id) { await api.put(`/api/campaigns/${id}`, f); return id; }
    const r = await api.post<{ id: string }>('/api/campaigns', f);
    setId(r.id);
    return r.id;
  }
  const save = useMutation({ mutationFn: persist, onSuccess: () => { onSaved(); toast('success', 'Rascunho salvo.'); onClose(); }, onError: e => toast('error', errorMessage(e)) });
  const fire = useMutation({
    mutationFn: async () => {
      const cid = await persist();
      return api.post<{ total: number }>(`/api/campaigns/${cid}/launch`, { scheduledAt: launch === 'later' && when ? new Date(when).toISOString() : null });
    },
    onSuccess: r => { onSaved(); toast('success', launch === 'later' ? `Agendada para ${r.total} contato(s).` : `Enviando para ${r.total} contato(s).`); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const upload = useMutation({
    mutationFn: (file: File) => { const fd = new FormData(); fd.append('file', file); return api.upload<{ id: string; url: string; mime: string; filename: string }>('/api/campaigns/media', fd); },
    onSuccess: m => { setMedia(m); setF(v => ({ ...v, mediaId: m.id })); },
    onError: e => toast('error', errorMessage(e)),
  });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]);
  const stages = (pipes.data?.pipelines ?? []).flatMap(p => p.stages.map(s => ({ id: s.id, name: `${p.name} → ${s.name}` })));
  const perDay = Math.min(f.dailyLimit, Math.floor((12 * 3600) / ((f.minDelaySec + f.maxDelaySec) / 2)));
  const daysNeeded = preview?.total ? Math.ceil(preview.total / Math.max(1, perDay)) : 0;

  return (
    <Modal open onClose={onClose} size="lg" title={campaign ? `Campanha: ${campaign.name}` : 'Nova campanha'}
      footer={<>
        <Button variant="secondary" onClick={onClose}>Cancelar</Button>
        <Button variant="secondary" loading={save.isPending} disabled={f.name.trim().length < 2} onClick={() => save.mutate()}>Salvar rascunho</Button>
        {can('campaigns.run') && <Button icon={<Rocket className="size-4" />} disabled={f.name.trim().length < 2 || !preview?.total} onClick={() => setLaunch('now')}>Disparar…</Button>}
      </>}>
      <div className="space-y-5">
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Nome (interno)">{i => <Input id={i} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Ex.: Promoção de dezembro" />}</Field>
          <Field label="Número que envia">{i => (
            <Select id={i} value={f.connectionId ?? ''} onChange={e => setF({ ...f, connectionId: e.target.value || null })}>
              <option value="">Escolha…</option>{conns.data?.connections.map(c => <option key={c.id} value={c.id}>{c.name}{c.status !== 'connected' ? ' (desconectado)' : ''}</option>)}
            </Select>
          )}</Field>
        </div>

        <Card className="p-4">
          <p className="mb-2 flex items-center gap-2 text-sm font-semibold"><Users className="size-4" />Público</p>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Com as etiquetas">{() => (
              <div>
                <div className="flex flex-wrap gap-1.5">{tags.data?.tags.map(t => (
                  <button key={t.id} onClick={() => setA({ tagIds: toggle(f.audience.tagIds, t.id) })} className={cx('rounded-md border px-2 py-0.5 text-[12px]', f.audience.tagIds.includes(t.id) ? 'border-primary bg-primary text-white' : 'border-border text-muted')}>{t.name}</button>
                ))}</div>
                {f.audience.tagIds.length > 1 && <Select className="mt-2" value={f.audience.tagMatch} onChange={e => setA({ tagMatch: e.target.value as 'any' | 'all' })}><option value="any">Qualquer uma delas</option><option value="all">Todas elas</option></Select>}
              </div>
            )}</Field>
            <Field label="Exceto quem tem">{() => (
              <div className="flex flex-wrap gap-1.5">{tags.data?.tags.map(t => (
                <button key={t.id} onClick={() => setA({ excludeTagIds: toggle(f.audience.excludeTagIds, t.id) })} className={cx('rounded-md border px-2 py-0.5 text-[12px]', f.audience.excludeTagIds.includes(t.id) ? 'border-danger bg-danger text-white' : 'border-border text-muted')}>{t.name}</button>
              ))}</div>
            )}</Field>
            <Field label="Carteira do vendedor">{i => (
              <Select id={i} value={f.audience.ownerUserId ?? ''} onChange={e => setA({ ownerUserId: e.target.value || null })}><option value="">Todos</option>{people.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
            )}</Field>
            {stages.length > 0 && <Field label="Com oportunidade na etapa">{i => (
              <Select id={i} value={f.audience.stageId ?? ''} onChange={e => setA({ stageId: e.target.value || null })}><option value="">Qualquer</option>{stages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>
            )}</Field>}
            <Field label="Cadastrados de">{i => <Input id={i} type="date" value={f.audience.createdFrom ?? ''} onChange={e => setA({ createdFrom: e.target.value || null })} />}</Field>
            <Field label="até">{i => <Input id={i} type="date" value={f.audience.createdTo ?? ''} onChange={e => setA({ createdTo: e.target.value || null })} />}</Field>
          </div>
          <div className="mt-3 rounded-lg bg-surface-2 p-3 text-[13px]">
            {preview ? (<>
              <p><b className="text-text">{preview.total.toLocaleString('pt-BR')}</b> contato(s) vão receber.{preview.optedOut > 0 && <span className="text-muted"> {preview.optedOut} descadastrado(s) ficam de fora.</span>}</p>
              {preview.sample.length > 0 && <p className="mt-1 text-muted">Ex.: {preview.sample.map(s => s.name || `+${s.phone}`).join(', ')}{preview.total > preview.sample.length ? '…' : ''}</p>}
              {daysNeeded > 1 && <p className="mt-1 text-warning">No ritmo escolhido, leva cerca de {daysNeeded} dias.</p>}
            </>) : <p className="text-muted">Calculando…</p>}
          </div>
        </Card>

        <div className="grid gap-3 md:grid-cols-[1fr_200px]">
          <Field label="Mensagem" hint={`Variáveis: ${Object.keys(TEMPLATE_VARS).filter(v => !['atendente', 'departamento'].includes(v)).map(v => `{{${v}}}`).join(' ')}. Lembre de dizer que é só responder SAIR para não receber mais.`}>
            {i => <Textarea id={i} rows={7} value={f.body} onChange={e => setF({ ...f, body: e.target.value })} placeholder={'Olá {{primeiro_nome}}! ...\n\nPara não receber mais, responda SAIR.'} />}
          </Field>
          <Field label="Imagem ou arquivo (opcional)">{() => (
            <div className="space-y-2">
              {media ? (
                <div className="rounded-lg border border-border p-2 text-[12px]">
                  {media.mime.startsWith('image/') ? <img src={media.url} alt="" className="max-h-28 rounded" /> : <p className="truncate"><ImageIcon className="mr-1 inline size-3" />{media.filename}</p>}
                  <button className="mt-1 text-danger" onClick={() => { setMedia(null); setF({ ...f, mediaId: null }); }}>Remover</button>
                </div>
              ) : <Button size="sm" variant="secondary" loading={upload.isPending} onClick={() => fileRef.current?.click()}>Anexar</Button>}
              <input ref={fileRef} type="file" hidden onChange={e => { const file = e.target.files?.[0]; if (file) upload.mutate(file); e.target.value = ''; }} />
            </div>
          )}</Field>
        </div>

        <Card className="p-4">
          <p className="mb-2 text-sm font-semibold">Ritmo de envio (protege o número)</p>
          <div className="grid gap-3 md:grid-cols-4">
            <Field label="Intervalo mínimo (s)">{i => <Input id={i} type="number" min={5} value={f.minDelaySec} onChange={e => setF({ ...f, minDelaySec: Number(e.target.value) })} />}</Field>
            <Field label="Intervalo máximo (s)">{i => <Input id={i} type="number" min={5} value={f.maxDelaySec} onChange={e => setF({ ...f, maxDelaySec: Number(e.target.value) })} />}</Field>
            <Field label="Máximo por dia">{i => <Input id={i} type="number" min={1} value={f.dailyLimit} onChange={e => setF({ ...f, dailyLimit: Number(e.target.value) })} />}</Field>
            <Field label="Janela de envio">{() => (
              <div className="flex items-center gap-1"><Input type="time" value={f.windowStart} onChange={e => setF({ ...f, windowStart: e.target.value })} /><span className="text-muted">–</span><Input type="time" value={f.windowEnd} onChange={e => setF({ ...f, windowEnd: e.target.value })} /></div>
            )}</Field>
          </div>
          <p className="mt-2 text-[12px] text-muted">Cada envio espera um tempo aleatório entre o mínimo e o máximo. Fora da janela ou depois do limite diário, continua no próximo período. Se 8 mensagens seguidas falharem, a campanha pausa sozinha.</p>
        </Card>
      </div>

      <Modal open={!!launch} onClose={() => setLaunch(null)} title="Disparar campanha"
        footer={<><Button variant="secondary" onClick={() => setLaunch(null)}>Voltar</Button><Button loading={fire.isPending} disabled={launch === 'later' && !when} onClick={() => fire.mutate()}>Confirmar</Button></>}>
        <p className="mb-3 text-sm text-muted">{preview?.total ?? 0} contato(s) pelo número {conns.data?.connections.find(c => c.id === f.connectionId)?.name ?? '(escolha o número)'}. Depois de disparada, o público e a mensagem não mudam.</p>
        <div className="space-y-2">
          <Checkbox checked={launch === 'now'} onChange={() => setLaunch('now')} label="Começar agora" />
          <Checkbox checked={launch === 'later'} onChange={() => setLaunch('later')} label="Agendar" />
          {launch === 'later' && <Input type="datetime-local" value={when} onChange={e => setWhen(e.target.value)} />}
        </div>
      </Modal>
    </Modal>
  );
}

function CampaignDetail({ id, onClose }: { id: string; onClose: () => void }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['campaign', id], queryFn: () => api.get<Campaign>(`/api/campaigns/${id}`), refetchInterval: 4000 });
  const [filter, setFilter] = useState('');
  const rec = useQuery({ queryKey: ['campaign-rec', id, filter], queryFn: () => api.get<{ recipients: { id: number; name: string | null; phone: string; status: string; messageStatus: string | null; error: string | null; sentAt: string | null }[] }>(`/api/campaigns/${id}/recipients${filter ? `?status=${filter}` : ''}`), refetchInterval: 6000 });
  const act = useMutation({
    mutationFn: (a: 'pause' | 'resume' | 'cancel') => api.post(`/api/campaigns/${id}/${a}`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['campaign', id] }); void qc.invalidateQueries({ queryKey: ['campaigns'] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  const c = q.data;
  const s = c?.stats;
  const MSG: Record<string, string> = { queued: 'na fila', sending: 'enviando', sent: 'enviada', delivered: 'entregue', read: 'lida', failed: 'falhou' };
  return (
    <Modal open onClose={onClose} size="lg" title={c?.name ?? 'Campanha'}
      footer={c && can('campaigns.run') ? <>
        {['running', 'scheduled'].includes(c.status) && <Button variant="secondary" icon={<Pause className="size-4" />} onClick={() => act.mutate('pause')}>Pausar</Button>}
        {c.status === 'paused' && <Button icon={<Play className="size-4" />} onClick={() => act.mutate('resume')}>Retomar</Button>}
        {['running', 'scheduled', 'paused'].includes(c.status) && <Button variant="danger" icon={<Ban className="size-4" />} onClick={() => act.mutate('cancel')}>Cancelar campanha</Button>}
      </> : undefined}>
      {!c || !s ? <LoadingBlock /> : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Badge>
            {c.pauseReason && <span className="text-[13px] text-muted">{c.pauseReason}</span>}
          </div>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {[['Enviadas', `${s.sent} / ${s.total}`], ['Entregues', `${s.delivered} (${pct(s.delivered, s.sent)})`], ['Lidas', `${s.read} (${pct(s.read, s.sent)})`], ['Responderam', `${s.replied} (${pct(s.replied, s.sent)})`],
              ['Na fila', s.pending], ['Puladas', s.skipped], ['Falharam', s.failed], ['Descadastraram', s.opted_out]].map(([l, v]) => (
              <div key={l as string} className="rounded-lg bg-surface-2 p-3"><p className="text-[12px] text-muted">{l}</p><p className="text-lg font-semibold text-text">{v}</p></div>
            ))}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-2"><div className="h-full bg-primary" style={{ width: `${s.total ? ((s.total - s.pending) / s.total) * 100 : 0}%` }} /></div>
          <Card>
            <CardHeader title="Destinatários" actions={
              <Select className="w-44" value={filter} onChange={e => setFilter(e.target.value)}>
                <option value="">Todos</option><option value="pending">Na fila</option><option value="sent">Enviadas</option><option value="delivered">Entregues</option>
                <option value="read">Lidas</option><option value="replied">Responderam</option><option value="failed">Falharam</option><option value="skipped">Puladas</option>
              </Select>
            } />
            <div className="max-h-72 divide-y divide-border overflow-y-auto">
              {rec.data?.recipients.map(r => (
                <div key={r.id} className="flex items-center gap-3 px-4 py-2 text-[13px]">
                  <span className="flex-1 truncate">{r.name || `+${r.phone}`}</span>
                  <span className="text-muted">{r.status === 'sent' ? MSG[r.messageStatus ?? ''] ?? 'enviada' : r.status === 'pending' ? 'na fila' : r.status === 'skipped' ? `pulada${r.error ? ` (${r.error})` : ''}` : 'falhou'}</span>
                  {r.sentAt && <span className="text-[11px] text-muted">{dt(r.sentAt)}</span>}
                </div>
              ))}
              {rec.data?.recipients.length === 0 && <p className="p-4 text-center text-sm text-muted">Ninguém aqui.</p>}
            </div>
          </Card>
          <div className="rounded-lg bg-surface-2 p-3 text-[13px]"><p className="mb-1 text-[12px] text-muted">Mensagem</p><p className="whitespace-pre-wrap">{c.body}</p></div>
        </div>
      )}
    </Modal>
  );
}
