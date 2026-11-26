import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building, Pencil, Plus, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import { Avatar, Badge, Button, Card, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, Select, Textarea, cx, useToast } from '../../components/ui';

interface Dept {
  id: string; name: string; description: string; color: string; manager_user_id: string | null; manager_name: string | null;
  distribution: 'manual' | 'least_busy' | 'round_robin'; max_per_agent: number | null; business_hours: Record<string, [string, string][]> | null;
  waiting_message: string | null; away_message: string | null; active: boolean; members: { id: string; name: string }[]; waiting: number;
}
interface Member { user_id: string; name: string; status: string; role_name: string }

const DIST = { least_busy: 'Automática: quem tem menos conversas', round_robin: 'Automática: rodízio', manual: 'Manual: fica na fila do departamento' } as const;
const DAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'];

export function DepartmentsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: Dept[] }>('/api/departments') });
  const [editing, setEditing] = useState<Dept | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Dept | null>(null);
  const del = useMutation({
    mutationFn: (d: Dept) => api.del(`/api/departments/${d.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['departments'] }); toast('success', 'Departamento excluído.'); },
    onError: e => { setDeleting(null); toast('error', errorMessage(e)); },
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data!.departments;
  return (
    <>
      <div className="mb-4 flex justify-end"><Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo departamento</Button></div>
      {list.length === 0 ? (
        <Card><EmptyState icon={<Building className="size-5" />} title="Nenhum departamento" description="Crie departamentos (Vendas, Suporte, Financeiro…) para organizar a fila e distribuir conversas automaticamente."
          action={<Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Criar departamento</Button>} /></Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {list.map(d => (
            <Card key={d.id} className="p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="size-3 rounded-full" style={{ background: d.color }} />
                  <p className="font-medium text-text">{d.name}</p>
                  {!d.active && <Badge tone="danger">inativo</Badge>}
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(d)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleting(d)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>
              </div>
              {d.description && <p className="mt-1 text-[13px] text-muted">{d.description}</p>}
              <p className="mt-2 text-xs text-muted">{DIST[d.distribution]}{d.max_per_agent ? ` · até ${d.max_per_agent} por atendente` : ''}{d.business_hours ? ' · com horário' : ''}</p>
              <div className="mt-3 flex items-center justify-between">
                <div className="flex -space-x-2">{d.members.slice(0, 6).map(m => <span key={m.id} title={m.name} className="rounded-full ring-2 ring-surface"><Avatar name={m.name} size={26} /></span>)}
                  {d.members.length === 0 && <span className="text-xs text-warning">sem membros</span>}</div>
                {d.waiting > 0 && <Badge tone="warning">{d.waiting} na fila</Badge>}
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <DeptModal dept={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir departamento" message={<>Excluir <b className="text-text">{deleting?.name}</b>? Só é possível sem conversas abertas nele.</>} />
    </>
  );
}

function DeptModal({ dept, onClose }: { dept: Dept | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const members = useQuery({ queryKey: ['team-members'], queryFn: () => api.get<{ members: Member[] }>('/api/team/members') });
  const [f, setF] = useState({
    name: dept?.name ?? '', description: dept?.description ?? '', color: dept?.color ?? COLORS[0], managerUserId: dept?.manager_user_id ?? '',
    distribution: dept?.distribution ?? 'least_busy', maxPerAgent: dept?.max_per_agent ? String(dept.max_per_agent) : '',
    waitingMessage: dept?.waiting_message ?? '', awayMessage: dept?.away_message ?? '', active: dept?.active ?? true,
  });
  const [memberIds, setMemberIds] = useState<Set<string>>(new Set(dept?.members.map(m => m.id) ?? []));
  const [useHours, setUseHours] = useState(!!dept?.business_hours);
  const [hours, setHours] = useState<Record<string, [string, string][]>>(dept?.business_hours ?? { 1: [['08:00', '18:00']], 2: [['08:00', '18:00']], 3: [['08:00', '18:00']], 4: [['08:00', '18:00']], 5: [['08:00', '18:00']] });

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: f.name, description: f.description, color: f.color, managerUserId: f.managerUserId || null, distribution: f.distribution,
        maxPerAgent: f.maxPerAgent ? Number(f.maxPerAgent) : null, businessHours: useHours ? hours : null,
        waitingMessage: f.waitingMessage.trim() || null, awayMessage: f.awayMessage.trim() || null, active: f.active, memberIds: [...memberIds],
      };
      return dept ? api.put(`/api/departments/${dept.id}`, body) : api.post('/api/departments', body);
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['departments'] }); toast('success', 'Departamento salvo.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const active = (members.data?.members ?? []).filter(m => m.status === 'active');
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF(x => ({ ...x, [k]: e.target.value }));

  return (
    <Modal open onClose={onClose} size="lg" title={dept ? `Editar ${dept.name}` : 'Novo departamento'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={f.name.trim().length < 2} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Nome">{id => <Input id={id} value={f.name} onChange={set('name')} placeholder="Ex.: Financeiro" />}</Field>
          <div className="space-y-1.5"><span className="block text-[13px] font-medium text-text">Cor</span>
            <div className="flex gap-1.5">{COLORS.map(c => <button key={c} type="button" onClick={() => setF(x => ({ ...x, color: c }))} className={cx('size-7 rounded-full cursor-pointer', f.color === c && 'ring-2 ring-offset-2 ring-offset-surface')} style={{ background: c, ['--tw-ring-color' as string]: c }} aria-label={c} />)}</div></div>
          <Field label="Descrição" className="sm:col-span-2">{id => <Input id={id} value={f.description} onChange={set('description')} />}</Field>
          <Field label="Distribuição das conversas">{id => <Select id={id} value={f.distribution} onChange={set('distribution')}>{Object.entries(DIST).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>}</Field>
          <Field label="Máximo de conversas por atendente" hint="Vazio = sem limite. Quem atingir não recebe novas.">{id => <Input id={id} inputMode="numeric" value={f.maxPerAgent} onChange={e => setF(x => ({ ...x, maxPerAgent: e.target.value.replace(/\D/g, '') }))} />}</Field>
          <Field label="Responsável pelo departamento">{id => <Select id={id} value={f.managerUserId} onChange={set('managerUserId')}><option value="">Nenhum</option>{active.map(m => <option key={m.user_id} value={m.user_id}>{m.name}</option>)}</Select>}</Field>
          <div className="flex items-end pb-2"><Checkbox checked={f.active} onChange={v => setF(x => ({ ...x, active: v }))} label="Departamento ativo" /></div>
        </div>

        <div>
          <p className="mb-2 text-[13px] font-medium text-text">Membros ({memberIds.size})</p>
          <p className="mb-2 text-xs text-muted">Recebem conversas deste departamento e as veem na caixa de entrada. A distribuição automática só escolhe quem está online e disponível.</p>
          <div className="grid max-h-44 gap-2 overflow-y-auto rounded-lg border border-border p-3 sm:grid-cols-2">
            {active.map(m => <Checkbox key={m.user_id} checked={memberIds.has(m.user_id)} label={m.name} description={m.role_name}
              onChange={v => setMemberIds(s => { const n = new Set(s); v ? n.add(m.user_id) : n.delete(m.user_id); return n; })} />)}
          </div>
        </div>

        <div>
          <Checkbox checked={useHours} onChange={setUseHours} label="Definir horário de funcionamento" description="Fora do horário, quem escrever recebe a mensagem de ausência." />
          {useHours && (
            <div className="mt-3 space-y-1.5">
              {DAYS.map((label, i) => {
                const k = String(i);
                const range = hours[k]?.[0];
                return (
                  <div key={k} className="flex items-center gap-2 text-sm">
                    <span className="w-10 text-muted">{label}</span>
                    <Checkbox checked={!!range} label="" onChange={v => setHours(h => { const n = { ...h }; if (v) n[k] = [['08:00', '18:00']]; else delete n[k]; return n; })} />
                    {range ? <>
                      <Input type="time" className="h-8 w-28" value={range[0]} onChange={e => setHours(h => ({ ...h, [k]: [[e.target.value, range[1]]] }))} />
                      <span className="text-muted">às</span>
                      <Input type="time" className="h-8 w-28" value={range[1]} onChange={e => setHours(h => ({ ...h, [k]: [[range[0], e.target.value]] }))} />
                    </> : <span className="text-xs text-muted">fechado</span>}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Mensagem de fila (opcional)" hint="Quando não há atendente disponível. Ex.: Olá {{primeiro_nome}}, já vamos te atender.">{id => <Textarea id={id} rows={3} value={f.waitingMessage} onChange={set('waitingMessage')} />}</Field>
          <Field label="Mensagem fora do horário (opcional)" hint="Usa a de fila se ficar vazia.">{id => <Textarea id={id} rows={3} value={f.awayMessage} onChange={set('awayMessage')} />}</Field>
        </div>
      </div>
    </Modal>
  );
}
