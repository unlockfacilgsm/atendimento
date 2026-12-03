import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bot, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { TRIGGER_TYPES, type TriggerType } from '@jarvis/shared';
import { api, errorMessage } from '../../../lib/api';
import { isMobileDevice } from '../../../lib/device';
import { fmtRelative } from '../../../lib/format';
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Switch, useToast } from '../../../components/ui';

export interface ChatbotRow {
  id: string; name: string; description: string; category: string; active: boolean; trigger: { type: TriggerType; keywords?: string; match?: string };
  connection_ids: string[]; department_id: string | null; priority: number; published: boolean; published_version: number | null; published_at: string | null;
  has_unpublished_changes: boolean; runs_7d: number; errors_7d: number; active_now: number; updated_at: string;
}

export function ChatbotsPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [mobile] = useState(isMobileDevice);
  const q = useQuery({ queryKey: ['chatbots'], queryFn: () => api.get<{ chatbots: ChatbotRow[] }>('/api/chatbots') });
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ChatbotRow | null>(null);
  const [category, setCategory] = useState('');
  const refresh = () => void qc.invalidateQueries({ queryKey: ['chatbots'] });
  const toggle = useMutation({
    mutationFn: (b: ChatbotRow) => api.post(`/api/chatbots/${b.id}/active`, { active: !b.active }),
    onSuccess: refresh, onError: e => toast('error', errorMessage(e)),
  });
  const clone = useMutation({
    mutationFn: (b: ChatbotRow) => api.post<{ id: string }>(`/api/chatbots/${b.id}/clone`),
    onSuccess: r => { refresh(); if (mobile) toast('success', 'Chatbot duplicado.'); else navigate(`/chatbots/${r.id}`); }, onError: e => toast('error', errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: (b: ChatbotRow) => api.del(`/api/chatbots/${b.id}`),
    onSuccess: () => { setDeleting(null); refresh(); toast('success', 'Chatbot excluído.'); }, onError: e => { setDeleting(null); toast('error', errorMessage(e)); },
  });

  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data!.chatbots;
  const categories = [...new Set(list.map(b => b.category).filter(Boolean))].sort();
  const shown = list.filter(b => !category || b.category === category);

  return (
    <div className="animate-in">
      <PageHeader title="Chatbots" description="Fluxos automáticos montados com blocos. O robô responde até um atendente assumir."
        actions={!mobile && <Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Novo chatbot</Button>} />
      {mobile && <p className="mb-4 rounded-lg border border-border bg-surface p-3 text-sm text-muted">Para criar ou editar fluxos, abra o Jarvis em um computador.</p>}
      {categories.length > 0 && <Select className="mb-4 w-56" value={category} onChange={e => setCategory(e.target.value)}><option value="">Todas as categorias</option>{categories.map(c => <option key={c} value={c}>{c}</option>)}</Select>}
      {shown.length === 0 ? (
        <Card><EmptyState icon={<Bot className="size-5" />} title="Nenhum chatbot" description="Comece com o modelo de menu (Comercial, Suporte, Financeiro, Falar com atendente) e ajuste no editor."
          action={!mobile && <Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Criar chatbot</Button>} /></Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {shown.map(b => (
            <Card key={b.id} className="flex flex-col p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-2 font-medium text-text">{b.name}
                    {b.published ? <Badge tone="neutral">v{b.published_version}</Badge> : <Badge tone="warning">não publicado</Badge>}
                    {b.has_unpublished_changes && b.published && <Badge tone="primary">alterações não publicadas</Badge>}
                  </p>
                  <p className="mt-0.5 text-xs text-muted">{TRIGGER_TYPES[b.trigger.type]}{b.trigger.type === 'keyword' && b.trigger.keywords ? `: ${b.trigger.keywords}` : ''}</p>
                </div>
                <Switch checked={b.active} onChange={() => toggle.mutate(b)} disabled={!b.published} label={b.active ? 'Ativo' : 'Inativo'} />
              </div>
              {b.description && <p className="mt-2 text-[13px] text-muted">{b.description}</p>}
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-muted">
                <span>{b.runs_7d} execução(ões) em 7 dias</span>
                {b.active_now > 0 && <Badge tone="primary">{b.active_now} conversa(s) agora</Badge>}
                {b.errors_7d > 0 && <Badge tone="danger"><AlertTriangle className="size-3" />{b.errors_7d} com erro</Badge>}
                {b.category && <Badge>{b.category}</Badge>}
              </div>
              <div className="mt-auto flex gap-1 pt-3">
                {!mobile && <Button size="sm" icon={<Pencil className="size-4" />} onClick={() => navigate(`/chatbots/${b.id}`)}>Editar</Button>}
                <Button size="sm" variant="ghost" title="Duplicar" onClick={() => clone.mutate(b)}><Copy className="size-4" /></Button>
                <Button size="sm" variant="ghost" title="Excluir" onClick={() => setDeleting(b)}><Trash2 className="size-4" /></Button>
                <span className="ml-auto self-center text-[11px] text-muted">editado {fmtRelative(b.updated_at)}</span>
              </div>
            </Card>
          ))}
        </div>
      )}
      {creating && <CreateModal onClose={() => setCreating(false)} onCreated={id => navigate(`/chatbots/${id}`)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir chatbot" message={<>Excluir <b className="text-text">{deleting?.name}</b> e as versões publicadas? Conversas que estiverem no meio deste fluxo passam para os atendentes.</>} />
    </div>
  );
}

function CreateModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [template, setTemplate] = useState<'menu' | 'blank'>('menu');
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>('/api/chatbots', { name, template, trigger: { type: 'new_conversation' } }),
    onSuccess: r => onCreated(r.id), onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Novo chatbot" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={create.isPending} disabled={name.trim().length < 2} onClick={() => create.mutate()}>Criar e editar</Button></>}>
      <div className="space-y-4">
        <Field label="Nome">{id => <Input id={id} value={name} placeholder="Ex.: Boas-vindas" onChange={e => setName(e.target.value)} />}</Field>
        <Field label="Começar com">{id => <Select id={id} value={template} onChange={e => setTemplate(e.target.value as 'menu' | 'blank')}><option value="menu">Modelo de menu (Comercial / Suporte / Financeiro / Atendente)</option><option value="blank">Em branco</option></Select>}</Field>
      </div>
    </Modal>
  );
}
