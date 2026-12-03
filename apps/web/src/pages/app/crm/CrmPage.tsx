import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, KanbanSquare, Plus, Search, Settings2, Trash2, Trophy, XCircle } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { fmtDate, fmtRelative } from '../../../lib/format';
import { useRealtimeEvent } from '../../../lib/realtime';
import { Avatar, Button, Card, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Textarea, cx, useToast } from '../../../components/ui';
import { CustomFieldInput, TagChip, TagPicker, money, parseMoney, useFields, useMembers, type Contact, type Deal, type Pipeline, type Stage } from './types';

interface Stats {
  period: { from: string; to: string }; openCount: number; openValueCents: number; wonCount: number; wonValueCents: number; lostCount: number; createdCount: number;
  conversionRate: number | null; byOwner: { id: string | null; name: string; open_count: number; won_count: number; won_value: number; lost_count: number }[];
  byDepartment: { id: string | null; name: string; open_count: number; won_count: number; won_value: number; lost_count: number }[];
}

export function CrmPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const pipelines = useQuery({ queryKey: ['pipelines'], queryFn: () => api.get<{ pipelines: Pipeline[] }>('/api/pipelines') });
  const members = useMembers();
  const [pipelineId, setPipelineId] = useState('');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [editingDeal, setEditingDeal] = useState<Deal | { stageId: string } | null>(null);
  const [editingPipeline, setEditingPipeline] = useState<Pipeline | 'new' | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [lostFor, setLostFor] = useState<{ deal: Deal; stageId: string; position: number } | null>(null);
  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  useEffect(() => { if (!pipelineId && pipelines.data?.pipelines[0]) setPipelineId(pipelines.data.pipelines[0].id); }, [pipelines.data, pipelineId]);
  const pipeline = pipelines.data?.pipelines.find(p => p.id === pipelineId);
  const boardKey = ['board', pipelineId, q, ownerId];
  const board = useQuery({
    queryKey: boardKey, enabled: !!pipelineId,
    queryFn: () => api.get<{ deals: Deal[] }>(`/api/pipelines/${pipelineId}/board?${new URLSearchParams({ ...(q ? { q } : {}), ...(ownerId ? { ownerId } : {}) })}`),
  });
  const stats = useQuery({ queryKey: ['crm-stats', pipelineId], enabled: !!pipelineId && showStats, queryFn: () => api.get<Stats>(`/api/pipelines/${pipelineId}/stats`) });
  useRealtimeEvent('crm.changed', (d: { pipelineId: string }) => { if (d.pipelineId === pipelineId) { void qc.invalidateQueries({ queryKey: ['board', pipelineId] }); void qc.invalidateQueries({ queryKey: ['crm-stats', pipelineId] }); } });

  const byStage = useMemo(() => {
    const m = new Map<string, Deal[]>();
    for (const d of board.data?.deals ?? []) { if (!m.has(d.stageId)) m.set(d.stageId, []); m.get(d.stageId)!.push(d); }
    return m;
  }, [board.data]);

  const move = useMutation({
    mutationFn: (v: { id: string; stageId: string; position: number; lostReason?: string }) => api.patch<Deal>(`/api/deals/${v.id}`, { stageId: v.stageId, position: v.position, lostReason: v.lostReason }),
    onMutate: v => {
      // Move na tela na hora; se a API recusar, volta.
      const prev = qc.getQueryData<{ deals: Deal[] }>(boardKey);
      const stage = pipeline?.stages.find(s => s.id === v.stageId);
      qc.setQueryData<{ deals: Deal[] }>(boardKey, old => old && ({ deals: old.deals.map(d => (d.id === v.id ? { ...d, stageId: v.stageId, position: v.position, status: stage?.kind ?? d.status } : d)).sort((a, b) => a.position - b.position) }));
      return { prev };
    },
    onError: (e, _v, ctx) => { if (ctx?.prev) qc.setQueryData(boardKey, ctx.prev); toast('error', errorMessage(e)); },
    onSettled: () => { void qc.invalidateQueries({ queryKey: ['board', pipelineId] }); void qc.invalidateQueries({ queryKey: ['crm-stats', pipelineId] }); },
  });

  function drop(stage: Stage, beforeId: string | null) {
    const deal = board.data?.deals.find(d => d.id === dragId);
    setDragId(null);
    if (!deal) return;
    const col = (byStage.get(stage.id) ?? []).filter(d => d.id !== deal.id);
    const idx = beforeId ? col.findIndex(d => d.id === beforeId) : col.length;
    const prev = col[idx - 1]?.position;
    const next = col[idx]?.position;
    const position = prev === undefined && next === undefined ? 0 : prev === undefined ? next! - 1 : next === undefined ? prev + 1 : (prev + next) / 2;
    if (deal.stageId === stage.id && position === deal.position) return;
    if (stage.kind === 'lost' && deal.stageId !== stage.id) { setLostFor({ deal, stageId: stage.id, position }); return; }
    move.mutate({ id: deal.id, stageId: stage.id, position });
  }

  if (pipelines.isLoading) return <LoadingBlock />;
  if (pipelines.error) return <ErrorBlock error={pipelines.error} onRetry={() => void pipelines.refetch()} />;
  const openTotal = (board.data?.deals ?? []).filter(d => d.status === 'open').reduce((s, d) => s + d.valueCents, 0);

  return (
    <div className="animate-in">
      <PageHeader title="CRM" description="Oportunidades de venda em etapas. Arraste os cartões entre as colunas."
        actions={<>
          <Button variant="secondary" icon={<Settings2 className="size-4" />} onClick={() => pipeline && setEditingPipeline(pipeline)}>Etapas</Button>
          <Button variant="secondary" icon={<Plus className="size-4" />} onClick={() => setEditingPipeline('new')}>Novo pipeline</Button>
        </>} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        {(pipelines.data?.pipelines.length ?? 0) > 1 && <Select aria-label="Pipeline" className="w-48" value={pipelineId} onChange={e => setPipelineId(e.target.value)}>{pipelines.data!.pipelines.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</Select>}
        <div className="relative min-w-48 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input className="pl-9" placeholder="Buscar oportunidade, cliente ou produto" value={search} onChange={e => setSearch(e.target.value)} /></div>
        <Select aria-label="Responsável" className="w-48" value={ownerId} onChange={e => setOwnerId(e.target.value)}><option value="">Todos os responsáveis</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
        <Button variant={showStats ? 'primary' : 'secondary'} onClick={() => setShowStats(s => !s)}>Indicadores</Button>
      </div>

      {showStats && <StatsPanel stats={stats.data} loading={stats.isLoading} />}

      <div className="mb-2 text-xs text-muted">{(board.data?.deals ?? []).filter(d => d.status === 'open').length} em andamento · {money(openTotal)} em negociação · ganhas e perdidas ficam no quadro por 30 dias</div>
      <div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-4 sm:-mx-6 sm:px-6">
        {pipeline?.stages.map(stage => {
          const deals = byStage.get(stage.id) ?? [];
          return (
            <div key={stage.id} className="flex w-72 shrink-0 flex-col rounded-xl bg-surface-2/70"
              onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); drop(stage, null); }}>
              <div className="flex items-center gap-2 px-3 pb-2 pt-3">
                <span className="size-2.5 rounded-full" style={{ background: stage.color }} />
                <span className="flex-1 truncate text-sm font-semibold text-text">{stage.name}</span>
                {stage.kind === 'won' && <Trophy className="size-3.5 text-success" />}{stage.kind === 'lost' && <XCircle className="size-3.5 text-danger" />}
                <span className="text-xs text-muted">{deals.length}</span>
              </div>
              <p className="px-3 pb-2 text-[11px] text-muted">{money(deals.reduce((s, d) => s + d.valueCents, 0))}</p>
              <div className="flex min-h-24 flex-1 flex-col gap-2 px-2 pb-2">
                {deals.map(d => (
                  <div key={d.id} draggable onDragStart={() => setDragId(d.id)} onDragEnd={() => setDragId(null)}
                    onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); e.stopPropagation(); drop(stage, d.id); }}
                    onClick={() => setEditingDeal(d)}
                    className={cx('cursor-grab rounded-lg border border-border bg-surface p-3 shadow-sm transition hover:border-primary/50 active:cursor-grabbing', dragId === d.id && 'opacity-40')}>
                    <p className="text-sm font-medium text-text">{d.title}</p>
                    <p className="mt-0.5 truncate text-xs text-muted">{d.contact.name}{d.product ? ` · ${d.product}` : ''}</p>
                    {d.tags.length > 0 && <div className="mt-2 flex flex-wrap gap-1">{d.tags.map(t => <TagChip key={t.id} tag={t} />)}</div>}
                    <div className="mt-2 flex items-center justify-between text-xs">
                      <span className="font-semibold text-text">{money(d.valueCents)}</span>
                      <span className="flex items-center gap-1.5 text-muted">{d.lastInteractionAt ? fmtRelative(d.lastInteractionAt) : ''}{d.owner && <Avatar name={d.owner.name} size={20} />}</span>
                    </div>
                  </div>
                ))}
                <button onClick={() => setEditingDeal({ stageId: stage.id })} className="flex items-center justify-center gap-1 rounded-lg py-2 text-xs text-muted hover:bg-surface hover:text-text cursor-pointer"><Plus className="size-3.5" />Oportunidade</button>
              </div>
            </div>
          );
        })}
      </div>
      {pipeline && (board.data?.deals.length ?? 0) === 0 && !board.isLoading && <Card className="mt-2"><EmptyState icon={<KanbanSquare className="size-5" />} title="Nenhuma oportunidade ainda" description="Crie uma oportunidade em uma coluna ou pelo painel do cliente no Atendimento." /></Card>}

      {editingDeal && pipeline && <DealModal pipeline={pipeline} deal={'id' in editingDeal ? editingDeal : null} defaultStageId={'stageId' in editingDeal && !('id' in editingDeal) ? editingDeal.stageId : undefined} onClose={() => setEditingDeal(null)} />}
      {editingPipeline && <PipelineModal pipeline={editingPipeline === 'new' ? null : editingPipeline} onClose={() => setEditingPipeline(null)} onSaved={id => { void qc.invalidateQueries({ queryKey: ['pipelines'] }); if (id) setPipelineId(id); }} />}
      {lostFor && <LostReasonModal onClose={() => setLostFor(null)} onConfirm={reason => { move.mutate({ id: lostFor.deal.id, stageId: lostFor.stageId, position: lostFor.position, lostReason: reason }); setLostFor(null); }} />}
    </div>
  );
}

function StatsPanel({ stats, loading }: { stats?: Stats; loading: boolean }) {
  if (loading || !stats) return <Card className="mb-4"><LoadingBlock /></Card>;
  const tiles = [
    { label: 'Em negociação', value: money(stats.openValueCents), hint: `${stats.openCount} oportunidade(s)` },
    { label: 'Vendas no período', value: money(stats.wonValueCents), hint: `${stats.wonCount} ganha(s)` },
    { label: 'Perdidas no período', value: String(stats.lostCount), hint: `${stats.createdCount} criada(s) no período` },
    { label: 'Taxa de conversão', value: stats.conversionRate === null ? '—' : `${Math.round(stats.conversionRate * 100)}%`, hint: 'ganhas ÷ (ganhas + perdidas)' },
  ];
  return (
    <Card className="mb-4 p-4">
      <p className="mb-3 text-xs text-muted">Últimos 30 dias ({fmtDate(stats.period.from)} a {fmtDate(stats.period.to)})</p>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {tiles.map(t => <div key={t.label} className="rounded-lg bg-surface-2 p-3"><p className="text-xs text-muted">{t.label}</p><p className="mt-1 text-lg font-semibold text-text">{t.value}</p><p className="text-[11px] text-muted">{t.hint}</p></div>)}
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        {[['Por responsável', stats.byOwner], ['Por departamento', stats.byDepartment]].map(([title, rows]) => (
          <div key={title as string}>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">{title as string}</p>
            <table className="w-full text-[13px]"><thead className="text-left text-[11px] text-muted"><tr><th className="py-1 font-medium">Nome</th><th className="font-medium">Abertas</th><th className="font-medium">Ganhas</th><th className="font-medium">Perdidas</th><th className="text-right font-medium">Vendido</th></tr></thead>
              <tbody>{(rows as Stats['byOwner']).map(r => <tr key={r.id ?? 'none'} className="border-t border-border"><td className="py-1 text-text">{r.name}</td><td>{r.open_count}</td><td>{r.won_count}</td><td>{r.lost_count}</td><td className="text-right text-text">{money(r.won_value)}</td></tr>)}</tbody></table>
          </div>
        ))}
      </div>
    </Card>
  );
}

function LostReasonModal({ onClose, onConfirm }: { onClose: () => void; onConfirm: (reason: string) => void }) {
  const [reason, setReason] = useState('');
  return (
    <Modal open onClose={onClose} title="Por que foi perdida?" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button variant="danger" onClick={() => onConfirm(reason.trim())}>Marcar como perdida</Button></>}>
      <Field label="Motivo (opcional)" hint="Ajuda nos relatórios. Ex.: preço, concorrência, sem resposta.">{id => <Input id={id} value={reason} onChange={e => setReason(e.target.value)} />}</Field>
    </Modal>
  );
}

// ================================================================= oportunidade
export function DealModal({ pipeline, deal, defaultStageId, contact, onClose }: { pipeline?: Pipeline; deal: Deal | null; defaultStageId?: string; contact?: { id: string; name: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const members = useMembers();
  const fields = useFields();
  const pipelines = useQuery({ queryKey: ['pipelines'], queryFn: () => api.get<{ pipelines: Pipeline[] }>('/api/pipelines'), enabled: !pipeline });
  const p = pipeline ?? pipelines.data?.pipelines.find(x => x.id === deal?.pipelineId) ?? pipelines.data?.pipelines[0];
  const [contactSearch, setContactSearch] = useState('');
  const [contactId, setContactId] = useState(deal?.contact.id ?? contact?.id ?? '');
  const contacts = useQuery({ queryKey: ['contact-search', contactSearch], enabled: !deal && !contact && contactSearch.length >= 2, queryFn: () => api.get<{ contacts: Contact[] }>(`/api/contacts?limit=8&q=${encodeURIComponent(contactSearch)}`) });
  const [f, setF] = useState({
    title: deal?.title ?? '', value: deal ? (deal.valueCents / 100).toFixed(2).replace('.', ',') : '', product: deal?.product ?? '', ownerUserId: deal?.owner?.id ?? '',
    stageId: deal?.stageId ?? defaultStageId ?? '', notes: deal?.notes ?? '',
  });
  const [cf, setCf] = useState<Record<string, unknown>>(deal?.customFields ?? {});
  const [tagIds, setTagIds] = useState<string[]>(deal?.tags.map(t => t.id) ?? []);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const events = useQuery({ queryKey: ['deal-events', deal?.id], enabled: !!deal, queryFn: () => api.get<{ events: { id: number; type: string; data: any; created_at: string; actor_name: string | null }[] }>(`/api/deals/${deal!.id}`) });
  const done = () => { void qc.invalidateQueries({ queryKey: ['board'] }); void qc.invalidateQueries({ queryKey: ['contact-deals'] }); void qc.invalidateQueries({ queryKey: ['crm-stats'] }); onClose(); };
  const save = useMutation({
    mutationFn: () => {
      const body = { title: f.title, valueCents: parseMoney(f.value), product: f.product || null, ownerUserId: f.ownerUserId || null, notes: f.notes || null, stageId: f.stageId || undefined, customFields: cf, tagIds };
      return deal ? api.patch(`/api/deals/${deal.id}`, body) : api.post('/api/deals', { ...body, pipelineId: p!.id, contactId });
    },
    onSuccess: () => { toast('success', 'Oportunidade salva.'); done(); }, onError: e => toast('error', errorMessage(e)),
  });
  const del = useMutation({ mutationFn: () => api.del(`/api/deals/${deal!.id}`), onSuccess: done, onError: e => toast('error', errorMessage(e)) });
  const dealFields = fields.data?.fields.filter(x => x.entity === 'deal') ?? [];
  const STAGE_EVENT: Record<string, (d: any) => string> = {
    created: d => `Criada em ${d.stage}`, stage_changed: d => `${d.from} → ${d.to}${d.lostReason ? ` (motivo: ${d.lostReason})` : ''}`, updated: () => 'Dados alterados',
    automation_message: d => `Mensagem automática da etapa ${d.stage} enviada`, automation_skipped: d => `Mensagem automática não enviada: ${d.reason}`,
  };

  return (
    <Modal open onClose={onClose} size="lg" title={deal ? deal.title : 'Nova oportunidade'} description={deal ? `${deal.contact.name} · criada em ${fmtDate(deal.createdAt)}` : undefined}
      footer={<>
        {deal && <Button variant="ghost" className="mr-auto text-danger" icon={<Trash2 className="size-4" />} onClick={() => setConfirmDelete(true)}>Excluir</Button>}
        <Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!f.title.trim() || !contactId || !p} onClick={() => save.mutate()}>Salvar</Button>
      </>}>
      <div className="space-y-4">
        {!deal && !contact && (
          <Field label="Cliente">{id => (
            <div>
              <Input id={id} placeholder="Buscar por nome ou telefone" value={contactSearch} onChange={e => { setContactSearch(e.target.value); setContactId(''); }} />
              {contacts.data && !contactId && <div className="mt-1 rounded-lg border border-border">{contacts.data.contacts.map(c => <button key={c.id} type="button" onClick={() => { setContactId(c.id); setContactSearch(c.name); }} className="block w-full px-3 py-1.5 text-left text-sm hover:bg-surface-2 cursor-pointer">{c.name} <span className="text-xs text-muted">{c.phone ? `+${c.phone}` : ''}</span></button>)}
                {contacts.data.contacts.length === 0 && <p className="px-3 py-2 text-xs text-muted">Nenhum contato. Cadastre em Contatos.</p>}</div>}
            </div>
          )}</Field>
        )}
        {contact && <p className="text-sm text-muted">Cliente: <b className="text-text">{contact.name}</b></p>}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Título">{id => <Input id={id} value={f.title} placeholder="Ex.: Notebook para escritório" onChange={e => setF(x => ({ ...x, title: e.target.value }))} />}</Field>
          <Field label="Valor (R$)">{id => <Input id={id} inputMode="decimal" value={f.value} placeholder="0,00" onChange={e => setF(x => ({ ...x, value: e.target.value }))} />}</Field>
          <Field label="Produto de interesse">{id => <Input id={id} value={f.product} onChange={e => setF(x => ({ ...x, product: e.target.value }))} />}</Field>
          <Field label="Responsável">{id => <Select id={id} value={f.ownerUserId} onChange={e => setF(x => ({ ...x, ownerUserId: e.target.value }))}><option value="">{deal ? 'Nenhum' : 'Eu'}</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
          {p && <Field label="Etapa">{id => <Select id={id} value={f.stageId} onChange={e => setF(x => ({ ...x, stageId: e.target.value }))}>{!deal && <option value="">Primeira etapa</option>}{p.stages.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</Select>}</Field>}
        </div>
        <Field label="Etiquetas">{() => <TagPicker value={tagIds} onChange={setTagIds} />}</Field>
        {dealFields.length > 0 && <div className="grid gap-4 sm:grid-cols-2">{dealFields.map(field => <Field key={field.id} label={field.label}>{() => <CustomFieldInput field={field} value={cf[field.key]} onChange={v => setCf(x => ({ ...x, [field.key]: v }))} />}</Field>)}</div>}
        <Field label="Observações">{id => <Textarea id={id} rows={3} value={f.notes} onChange={e => setF(x => ({ ...x, notes: e.target.value }))} />}</Field>
        {deal && events.data && (
          <div>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted">Histórico</p>
            <ul className="space-y-1 text-[13px]">{events.data.events.map(e => <li key={e.id} className="flex justify-between gap-2"><span className="text-text">{(STAGE_EVENT[e.type] ?? (() => e.type))(e.data)}</span><span className="shrink-0 text-xs text-muted">{e.actor_name ?? 'Sistema'} · {fmtRelative(e.created_at)}</span></li>)}</ul>
          </div>
        )}
      </div>
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => del.mutate()} title="Excluir oportunidade" message="A oportunidade e o histórico dela serão apagados." />
    </Modal>
  );
}

// ================================================================= pipeline / etapas
function PipelineModal({ pipeline, onClose, onSaved }: { pipeline: Pipeline | null; onClose: () => void; onSaved: (id?: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState(pipeline?.name ?? '');
  const [stages, setStages] = useState<(Partial<Stage> & { name: string; kind: Stage['kind']; color: string; automation: Stage['automation'] })[]>(
    pipeline?.stages.map(s => ({ ...s, automation: { addTagIds: [], removeTagIds: [], message: '', ...s.automation } })) ??
    [{ name: 'Novo', kind: 'open', color: '#64748b', automation: {} }, { name: 'Ganho', kind: 'won', color: '#10b981', automation: {} }, { name: 'Perdido', kind: 'lost', color: '#ef4444', automation: {} }],
  );
  const [openAuto, setOpenAuto] = useState<number | null>(null);
  const save = useMutation({
    mutationFn: () => {
      const body = { name, stages: stages.map(s => ({ id: s.id, name: s.name, kind: s.kind, color: s.color, automation: { addTagIds: s.automation.addTagIds ?? [], removeTagIds: s.automation.removeTagIds ?? [], message: s.automation.message ?? '' } })) };
      return pipeline ? api.put(`/api/pipelines/${pipeline.id}`, body).then(() => ({ id: pipeline.id })) : api.post<{ id: string }>('/api/pipelines', body);
    },
    onSuccess: r => { toast('success', 'Pipeline salvo.'); onSaved(r.id); onClose(); }, onError: e => toast('error', errorMessage(e)),
  });
  const upd = (i: number, patch: Partial<(typeof stages)[number]>) => setStages(s => s.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const moveStage = (i: number, d: -1 | 1) => setStages(s => { const n = [...s]; const t = n[i + d]; if (!t) return s; n[i + d] = n[i]; n[i] = t; return n; });
  return (
    <Modal open onClose={onClose} size="lg" title={pipeline ? `Etapas de ${pipeline.name}` : 'Novo pipeline'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={name.trim().length < 2 || stages.length < 2} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-4">
        <Field label="Nome do pipeline">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
        <div className="space-y-2">
          {stages.map((s, i) => (
            <div key={s.id ?? `new-${i}`} className="rounded-lg border border-border p-2">
              <div className="flex flex-wrap items-center gap-2">
                <input type="color" value={s.color} onChange={e => upd(i, { color: e.target.value })} className="h-8 w-9 cursor-pointer rounded border border-border bg-surface p-0.5" aria-label="Cor" />
                <Input className="h-8 min-w-36 flex-1" value={s.name} onChange={e => upd(i, { name: e.target.value })} />
                <Select aria-label="Tipo da etapa" className="h-8 w-36" value={s.kind} onChange={e => upd(i, { kind: e.target.value as Stage['kind'] })}><option value="open">Em andamento</option><option value="won">Ganho (venda)</option><option value="lost">Perdido</option></Select>
                <Button size="sm" variant={openAuto === i ? 'primary' : 'ghost'} onClick={() => setOpenAuto(openAuto === i ? null : i)}>Automação{(s.automation.message || s.automation.addTagIds?.length || s.automation.removeTagIds?.length) ? ' •' : ''}</Button>
                <Button size="sm" variant="ghost" disabled={i === 0} onClick={() => moveStage(i, -1)} aria-label="Subir"><ArrowUp className="size-4" /></Button>
                <Button size="sm" variant="ghost" disabled={i === stages.length - 1} onClick={() => moveStage(i, 1)} aria-label="Descer"><ArrowDown className="size-4" /></Button>
                <Button size="sm" variant="ghost" onClick={() => setStages(st => st.filter((_, j) => j !== i))} aria-label="Remover"><Trash2 className="size-4" /></Button>
              </div>
              {openAuto === i && (
                <div className="mt-3 space-y-3 border-t border-border pt-3">
                  <p className="text-xs text-muted">Quando uma oportunidade entrar nesta etapa:</p>
                  <Field label="Adicionar etiquetas ao cliente">{() => <TagPicker value={s.automation.addTagIds ?? []} onChange={ids => upd(i, { automation: { ...s.automation, addTagIds: ids } })} />}</Field>
                  <Field label="Remover etiquetas do cliente">{() => <TagPicker value={s.automation.removeTagIds ?? []} onChange={ids => upd(i, { automation: { ...s.automation, removeTagIds: ids } })} />}</Field>
                  <Field label="Enviar mensagem no WhatsApp (opcional)" hint="Vai pela conversa mais recente do cliente. Variáveis: {{nome}}, {{primeiro_nome}}, {{atendente}}…">{id => <Textarea id={id} rows={2} value={s.automation.message ?? ''} onChange={e => upd(i, { automation: { ...s.automation, message: e.target.value } })} />}</Field>
                </div>
              )}
            </div>
          ))}
        </div>
        <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => setStages(s => [...s, { name: 'Nova etapa', kind: 'open', color: '#64748b', automation: {} }])}>Adicionar etapa</Button>
        <p className="text-xs text-muted">Etapas com oportunidades não podem ser removidas. Ganho/Perdido fecham a oportunidade e entram nos indicadores.</p>
      </div>
    </Modal>
  );
}

