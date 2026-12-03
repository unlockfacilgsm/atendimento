import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, ChevronLeft, ChevronRight, List, Megaphone, Pencil, Plus, Repeat, Search, Trash2, TimerReset } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { Badge, Button, Card, Checkbox, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Switch, Tabs, Textarea, cx, useToast } from '../../../components/ui';

interface Scheduled {
  id: string; contactId: string; contactName: string | null; phone: string; connectionId: string | null; connectionName: string | null; body: string;
  sendAt: string; recurrence: 'none' | 'daily' | 'weekly' | 'monthly'; status: 'pending' | 'sent' | 'failed' | 'cancelled'; sentCount: number; error: string | null;
  note: string; createdByName: string | null;
}
interface CalCampaign { id: string; name: string; status: string; at: string }
interface Rule { id: string; name: string; active: boolean; trigger: 'no_reply' | 'after_close'; delayMinutes: number; body: string; connectionIds: string[]; departmentIds: string[]; respectOptOut: boolean; onlyInHours: boolean; sentLast30: number }

const REC = { none: 'Uma vez', daily: 'Todo dia', weekly: 'Toda semana', monthly: 'Todo mês' } as const;
const STATUS = { pending: ['Pendente', 'primary'], sent: ['Enviada', 'success'], failed: ['Falhou', 'danger'], cancelled: ['Cancelada', 'neutral'] } as const;
const WEEK = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const hm = (s: string) => new Date(s).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const localInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

export function SchedulesPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'calendar' | 'list' | 'followup'>('calendar');
  const [editing, setEditing] = useState<Scheduled | 'new' | null>(null);
  const [preset, setPreset] = useState<Date | null>(null);
  const items = [
    { value: 'calendar' as const, label: 'Calendário', icon: <CalendarClock className="size-4" /> },
    { value: 'list' as const, label: 'Lista', icon: <List className="size-4" /> },
    ...(can('settings.manage') ? [{ value: 'followup' as const, label: 'Acompanhamento automático', icon: <TimerReset className="size-4" /> }] : []),
  ];
  return (
    <div className="animate-in">
      <PageHeader title="Mensagens agendadas" description="Lembretes e retornos programados para um contato, inclusive repetidos. Enviam mesmo com o painel fechado."
        actions={tab !== 'followup' && <Button icon={<Plus className="size-4" />} onClick={() => { setPreset(null); setEditing('new'); }}>Agendar mensagem</Button>} />
      <div className="mb-4"><Tabs value={tab} onChange={setTab} items={items} /></div>
      {tab === 'calendar' && <CalendarView onOpen={s => setEditing(s)} onNew={d => { setPreset(d); setEditing('new'); }} />}
      {tab === 'list' && <ListView onOpen={s => setEditing(s)} />}
      {tab === 'followup' && <FollowupRules />}
      {editing && <ScheduleModal item={editing === 'new' ? null : editing} preset={preset} onClose={() => setEditing(null)} />}
    </div>
  );
}

function useRange(from: Date, to: Date) {
  return useQuery({
    queryKey: ['scheduled', from.toISOString(), to.toISOString()],
    queryFn: () => api.get<{ scheduled: Scheduled[]; campaigns: CalCampaign[] }>(`/api/scheduled-messages?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`),
  });
}

function CalendarView({ onOpen, onNew }: { onOpen: (s: Scheduled) => void; onNew: (d: Date) => void }) {
  const [month, setMonth] = useState(() => { const d = new Date(); d.setDate(1); d.setHours(0, 0, 0, 0); return d; });
  const start = useMemo(() => { const d = new Date(month); d.setDate(1 - d.getDay()); return d; }, [month]);
  const end = useMemo(() => { const d = new Date(start); d.setDate(d.getDate() + 42); return d; }, [start]);
  const q = useRange(start, end);
  const days = Array.from({ length: 42 }, (_, i) => { const d = new Date(start); d.setDate(d.getDate() + i); return d; });
  const key = (d: Date) => d.toDateString();
  const byDay = new Map<string, { s: Scheduled[]; c: CalCampaign[] }>();
  for (const s of q.data?.scheduled ?? []) { if (s.status === 'cancelled') continue; const k = key(new Date(s.sendAt)); byDay.set(k, { s: [...(byDay.get(k)?.s ?? []), s], c: byDay.get(k)?.c ?? [] }); }
  for (const c of q.data?.campaigns ?? []) { const k = key(new Date(c.at)); byDay.set(k, { s: byDay.get(k)?.s ?? [], c: [...(byDay.get(k)?.c ?? []), c] }); }
  const shift = (n: number) => setMonth(m => { const d = new Date(m); d.setMonth(d.getMonth() + n); return d; });
  const today = key(new Date());
  return (
    <Card className="p-3">
      <div className="mb-3 flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={() => shift(-1)} aria-label="Mês anterior"><ChevronLeft className="size-4" /></Button>
        <p className="min-w-44 text-center font-semibold text-text">{month.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' }).replace(/^./, ch => ch.toUpperCase())}</p>
        <Button size="sm" variant="ghost" onClick={() => shift(1)} aria-label="Próximo mês"><ChevronRight className="size-4" /></Button>
        {q.isFetching && <span className="text-[12px] text-muted">atualizando…</span>}
      </div>
      {q.error ? <ErrorBlock error={q.error} /> : (
        <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg border border-border bg-border text-[12px]">
          {WEEK.map(w => <div key={w} className="bg-surface-2 px-2 py-1 text-center font-medium text-muted">{w}</div>)}
          {days.map(d => {
            const e = byDay.get(key(d));
            const other = d.getMonth() !== month.getMonth();
            return (
              <div key={d.toISOString()} className={cx('group min-h-24 bg-surface p-1.5', other && 'opacity-75')}>
                <div className="flex items-center justify-between">
                  <span className={cx('flex size-6 items-center justify-center rounded-full', key(d) === today && 'bg-primary text-white')}>{d.getDate()}</span>
                  <button className="hidden size-6 shrink-0 items-center justify-center text-muted hover:text-primary group-hover:flex" onClick={() => { const x = new Date(d); x.setHours(9, 0, 0, 0); onNew(x); }} aria-label="Agendar neste dia"><Plus className="size-3.5" /></button>
                </div>
                <div className="mt-1 space-y-0.5">
                  {e?.c.map(c => <div key={c.id} className="truncate rounded bg-[color-mix(in_srgb,var(--warning)_15%,transparent)] px-1 text-warning" title={`Campanha: ${c.name}`}><Megaphone className="mr-0.5 inline size-3" />{c.name}</div>)}
                  {e?.s.slice(0, 4).map(s => (
                    <button key={s.id} onClick={() => onOpen(s)} className={cx('block w-full truncate rounded px-1 py-1 text-left', s.status === 'failed' ? 'bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-danger' : s.status === 'sent' ? 'text-muted line-through' : 'bg-[color-mix(in_srgb,var(--primary)_12%,transparent)] text-primary')}>
                      {hm(s.sendAt)} {s.contactName || `+${s.phone}`}
                    </button>
                  ))}
                  {(e?.s.length ?? 0) > 4 && <p className="px-1 text-muted">+{e!.s.length - 4}</p>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function ListView({ onOpen }: { onOpen: (s: Scheduled) => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [status, setStatus] = useState<'pending' | 'sent' | 'failed' | 'cancelled'>('pending');
  const q = useQuery({ queryKey: ['scheduled-list', status], queryFn: () => api.get<{ scheduled: Scheduled[] }>(`/api/scheduled-messages?status=${status}`) });
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/api/scheduled-messages/${id}/cancel`),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['scheduled-list'] }); void qc.invalidateQueries({ queryKey: ['scheduled'] }); toast('success', 'Agendamento cancelado.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Card>
      <div className="flex gap-1 border-b border-border p-2">
        {(['pending', 'sent', 'failed', 'cancelled'] as const).map(s => <button key={s} aria-pressed={status === s} onClick={() => setStatus(s)} className={cx('rounded-lg px-3 py-1 text-[13px]', status === s ? 'bg-surface-2 font-medium text-text' : 'text-muted')}>{STATUS[s][0]}</button>)}
      </div>
      {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorBlock error={q.error} /> : q.data!.scheduled.length === 0 ? (
        <EmptyState icon={<CalendarClock className="size-5" />} title="Nada aqui" />
      ) : (
        <div className="divide-y divide-border">
          {q.data!.scheduled.map(s => (
            <div key={s.id} className="flex items-center gap-3 px-4 py-2.5">
              <div className="w-28 shrink-0 text-[13px]"><p className="font-medium text-text">{new Date(s.sendAt).toLocaleDateString('pt-BR')}</p><p className="text-muted">{hm(s.sendAt)}</p></div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-text">{s.contactName || `+${s.phone}`} {s.recurrence !== 'none' && <Badge><Repeat className="size-3" />{REC[s.recurrence]}</Badge>}</p>
                <p className="truncate text-[12px] text-muted">{s.body}</p>
                {s.error && <p className="text-[12px] text-danger">{s.error}</p>}
              </div>
              <span className="hidden text-[12px] text-muted md:block">{s.createdByName}</span>
              {['pending', 'failed'].includes(s.status) && <>
                <Button size="sm" variant="ghost" onClick={() => onOpen(s)} aria-label="Editar"><Pencil className="size-4" /></Button>
                <Button size="sm" variant="ghost" onClick={() => cancel.mutate(s.id)} aria-label="Cancelar"><Trash2 className="size-4" /></Button>
              </>}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

export function ScheduleModal({ item, preset, onClose, presetContact }: { item: Scheduled | null; preset: Date | null; onClose: () => void; presetContact?: { id: string; label: string; connectionId?: string | null } }) {
  const qc = useQueryClient();
  const toast = useToast();
  const conns = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: { id: string; name: string }[] }>('/api/whatsapp/connections') });
  const [contact, setContact] = useState<{ id: string; label: string } | null>(item ? { id: item.contactId, label: item.contactName || `+${item.phone}` } : presetContact ?? null);
  const [search, setSearch] = useState('');
  const found = useQuery({
    queryKey: ['contact-search', search], enabled: search.trim().length >= 2,
    queryFn: () => api.get<{ contacts: { id: string; name: string | null; displayName?: string; phone: string | null }[] }>(`/api/contacts?q=${encodeURIComponent(search)}&limit=8`),
  });
  const [f, setF] = useState({
    connectionId: item?.connectionId ?? presetContact?.connectionId ?? null as string | null, body: item?.body ?? '', recurrence: item?.recurrence ?? 'none' as Scheduled['recurrence'], note: item?.note ?? '',
    sendAt: localInput(item ? new Date(item.sendAt) : preset ?? new Date(Date.now() + 3600_000)),
  });
  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, contactId: contact!.id, sendAt: new Date(f.sendAt).toISOString() };
      return item ? api.put(`/api/scheduled-messages/${item.id}`, body) : api.post('/api/scheduled-messages', body);
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['scheduled'] }); void qc.invalidateQueries({ queryKey: ['scheduled-list'] }); toast('success', 'Mensagem agendada.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={item ? 'Editar agendamento' : 'Agendar mensagem'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!contact || !f.body.trim()} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-3">
        <Field label="Contato">{i => contact ? (
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm"><span>{contact.label}</span>{!item && <button className="text-[12px] text-primary" onClick={() => setContact(null)}>trocar</button>}</div>
        ) : (
          <div>
            <div className="relative"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input id={i} className="pl-9" value={search} onChange={e => setSearch(e.target.value)} placeholder="Nome ou telefone" /></div>
            {found.error && <p className="mt-1 text-[12px] text-muted">Sem permissão para buscar contatos. Agende pela conversa do cliente.</p>}
            <div className="mt-1 divide-y divide-border rounded-lg border border-border empty:hidden">
              {found.data?.contacts.filter(c => c.phone).map(c => (
                <button key={c.id} className="block w-full px-3 py-1.5 text-left text-sm hover:bg-surface-2" onClick={() => setContact({ id: c.id, label: c.displayName || c.name || `+${c.phone}` })}>
                  {c.displayName || c.name || 'Sem nome'} <span className="text-muted">+{c.phone}</span>
                </button>
              ))}
            </div>
          </div>
        )}</Field>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Quando">{i => <Input id={i} type="datetime-local" value={f.sendAt} onChange={e => setF({ ...f, sendAt: e.target.value })} />}</Field>
          <Field label="Repetir">{i => <Select id={i} value={f.recurrence} onChange={e => setF({ ...f, recurrence: e.target.value as Scheduled['recurrence'] })}>{Object.entries(REC).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>}</Field>
        </div>
        <Field label="Número que envia" hint="Vazio = o primeiro número conectado.">{i => (
          <Select id={i} value={f.connectionId ?? ''} onChange={e => setF({ ...f, connectionId: e.target.value || null })}><option value="">Automático</option>{conns.data?.connections.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
        )}</Field>
        <Field label="Mensagem" hint="Variáveis: {{nome}} {{primeiro_nome}} {{atendente}} {{saudacao}} {{data}} {{hora}} {{empresa}}">{i => <Textarea id={i} rows={5} value={f.body} onChange={e => setF({ ...f, body: e.target.value })} />}</Field>
        <Field label="Anotação interna (opcional)">{i => <Input id={i} value={f.note} onChange={e => setF({ ...f, note: e.target.value })} />}</Field>
        {item?.error && <p className="text-[13px] text-danger">Última tentativa: {item.error}</p>}
      </div>
    </Modal>
  );
}

// ================================================================ acompanhamento automático
const TRIGGER = { no_reply: 'Cliente não respondeu nossa última mensagem', after_close: 'Depois que o atendimento foi finalizado' } as const;
const fmtDelay = (m: number) => (m % 1440 === 0 ? `${m / 1440} dia(s)` : m % 60 === 0 ? `${m / 60} hora(s)` : `${m} min`);

function FollowupRules() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['followup-rules'], queryFn: () => api.get<{ rules: Rule[] }>('/api/followup-rules') });
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);
  const del = useMutation({ mutationFn: (id: string) => api.del(`/api/followup-rules/${id}`), onSuccess: () => void qc.invalidateQueries({ queryKey: ['followup-rules'] }), onError: e => toast('error', errorMessage(e)) });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} />;
  return (
    <>
      <div className="mb-3 flex justify-end"><Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Nova regra</Button></div>
      {q.data!.rules.length === 0 ? (
        <Card><EmptyState icon={<TimerReset className="size-5" />} title="Nenhuma regra" description="Ex.: se o cliente não responder um orçamento em 24 horas, mandar “Oi {{primeiro_nome}}, conseguiu ver o orçamento?”." /></Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {q.data!.rules.map(r => (
            <Card key={r.id} className="p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold text-text">{r.name}</p>
                  <p className="text-[13px] text-muted">{TRIGGER[r.trigger]} · após {fmtDelay(r.delayMinutes)}</p>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(r)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => del.mutate(r.id)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>
              </div>
              <p className="mt-2 line-clamp-2 text-[13px] text-text">{r.body}</p>
              <div className="mt-2 flex items-center gap-2"><Badge tone={r.active ? 'success' : 'neutral'}>{r.active ? 'Ativa' : 'Desativada'}</Badge><span className="text-[12px] text-muted">{r.sentLast30} envio(s) em 30 dias</span></div>
            </Card>
          ))}
        </div>
      )}
      {editing && <RuleModal rule={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function RuleModal({ rule, onClose }: { rule: Rule | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const conns = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: { id: string; name: string }[] }>('/api/whatsapp/connections') });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string }[] }>('/api/departments') });
  const initUnit = rule && rule.delayMinutes % 1440 === 0 ? 'days' : rule && rule.delayMinutes % 60 === 0 ? 'hours' : rule ? 'minutes' : 'hours';
  const mult = { minutes: 1, hours: 60, days: 1440 } as const;
  const [unit, setUnit] = useState<keyof typeof mult>(initUnit);
  const [amount, setAmount] = useState(rule ? rule.delayMinutes / mult[initUnit] : 24);
  const [f, setF] = useState({
    name: rule?.name ?? '', active: rule?.active ?? true, trigger: rule?.trigger ?? 'no_reply' as Rule['trigger'], body: rule?.body ?? '',
    connectionIds: rule?.connectionIds ?? [], departmentIds: rule?.departmentIds ?? [], respectOptOut: rule?.respectOptOut ?? true, onlyInHours: rule?.onlyInHours ?? false,
  });
  const save = useMutation({
    mutationFn: () => { const body = { ...f, delayMinutes: Math.round(amount * mult[unit]) }; return rule ? api.put(`/api/followup-rules/${rule.id}`, body) : api.post('/api/followup-rules', body); },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['followup-rules'] }); toast('success', 'Regra salva.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter(x => x !== v) : [...list, v]);
  return (
    <Modal open onClose={onClose} title={rule ? 'Editar regra' : 'Nova regra de acompanhamento'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={f.name.trim().length < 2 || !f.body.trim()} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-3">
        <div className="flex items-end gap-3">
          <Field label="Nome" className="flex-1">{i => <Input id={i} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Ex.: Retomar orçamento" />}</Field>
          <div className="pb-2"><Switch checked={f.active} onChange={v => setF({ ...f, active: v })} label="Ativa" /></div>
        </div>
        <Field label="Quando">{i => <Select id={i} value={f.trigger} onChange={e => setF({ ...f, trigger: e.target.value as Rule['trigger'] })}>{Object.entries(TRIGGER).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>}</Field>
        <Field label="Depois de">{() => (
          <div className="flex gap-2"><Input type="number" min={1} className="w-28" value={amount} onChange={e => setAmount(Number(e.target.value))} />
            <Select value={unit} onChange={e => setUnit(e.target.value as keyof typeof mult)}><option value="minutes">minutos</option><option value="hours">horas</option><option value="days">dias</option></Select></div>
        )}</Field>
        <Field label="Mensagem" hint="Vai uma vez por silêncio do cliente (ou por atendimento finalizado). Variáveis: {{primeiro_nome}} {{atendente}} {{empresa}}…">{i => <Textarea id={i} rows={4} value={f.body} onChange={e => setF({ ...f, body: e.target.value })} />}</Field>
        <Field label="Só nestes números (nenhum = todos)">{() => <div className="flex flex-wrap gap-3">{conns.data?.connections.map(c => <Checkbox key={c.id} checked={f.connectionIds.includes(c.id)} onChange={() => setF({ ...f, connectionIds: toggle(f.connectionIds, c.id) })} label={c.name} />)}</div>}</Field>
        <Field label="Só nestes departamentos (nenhum = todos)">{() => <div className="flex flex-wrap gap-3">{depts.data?.departments.map(d => <Checkbox key={d.id} checked={f.departmentIds.includes(d.id)} onChange={() => setF({ ...f, departmentIds: toggle(f.departmentIds, d.id) })} label={d.name} />)}</div>}</Field>
        <Checkbox checked={f.respectOptOut} onChange={v => setF({ ...f, respectOptOut: v })} label="Não enviar para quem se descadastrou" />
        <Checkbox checked={f.onlyInHours} onChange={v => setF({ ...f, onlyInHours: v })} label="Só no horário de funcionamento do departamento" description="Fora do horário (e em feriados), espera abrir — até 1 dia depois do prazo." />
      </div>
    </Modal>
  );
}
