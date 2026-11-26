import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ImageIcon, Pencil, Plus, Search, Trash2, Zap } from 'lucide-react';
import { TEMPLATE_VARS, renderTemplate, timeValues } from '@plataforma/shared';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { Badge, Button, Card, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Textarea, useToast } from '../../components/ui';
import type { Department, QuickReply } from './inbox/types';
import { formatWa } from './inbox/util';

const SCOPE_LABEL = { team: 'Equipe toda', department: 'Departamento', personal: 'Só eu' } as const;

export function QuickRepliesPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['quick-replies'], queryFn: () => api.get<{ quickReplies: QuickReply[] }>('/api/quick-replies') });
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [editing, setEditing] = useState<QuickReply | 'new' | null>(null);
  const [deleting, setDeleting] = useState<QuickReply | null>(null);
  const del = useMutation({
    mutationFn: (r: QuickReply) => api.del(`/api/quick-replies/${r.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['quick-replies'] }); toast('success', 'Resposta excluída.'); },
    onError: e => { setDeleting(null); toast('error', errorMessage(e)); },
  });
  const list = q.data?.quickReplies ?? [];
  const categories = [...new Set(list.map(r => r.category).filter(Boolean))].sort();
  const filtered = list.filter(r => (!category || r.category === category) && (!search || `${r.shortcut} ${r.title} ${r.body}`.toLowerCase().includes(search.toLowerCase())));
  const canEdit = (r: QuickReply) => (r.scope === 'personal' ? true : can('quick_replies.manage'));

  return (
    <div className="animate-in">
      <PageHeader title="Respostas rápidas" description="Mensagens prontas. No atendimento, digite / e o atalho." actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Nova resposta</Button>} />
      <div className="mb-4 flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input className="pl-9" placeholder="Buscar atalho ou texto" value={search} onChange={e => setSearch(e.target.value)} /></div>
        {categories.length > 0 && <Select className="w-48" value={category} onChange={e => setCategory(e.target.value)}><option value="">Todas as categorias</option>{categories.map(c => <option key={c} value={c}>{c}</option>)}</Select>}
      </div>
      {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : filtered.length === 0 ? (
        <Card><EmptyState icon={<Zap className="size-5" />} title={list.length ? 'Nada encontrado' : 'Nenhuma resposta rápida'} description={list.length ? undefined : 'Crie mensagens prontas como /pagamento, /horario, /endereco.'} /></Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {filtered.map(r => (
            <Card key={r.id} className="flex flex-col p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-sm font-semibold text-primary">/{r.shortcut}</p>
                  {r.title && <p className="text-sm text-text">{r.title}</p>}
                </div>
                {canEdit(r) && <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(r)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleting(r)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>}
              </div>
              <p className="mt-2 line-clamp-3 whitespace-pre-wrap text-[13px] text-muted">{r.body}</p>
              <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
                <Badge tone={r.scope === 'personal' ? 'neutral' : 'primary'}>{r.scope === 'department' ? r.department?.name : SCOPE_LABEL[r.scope]}</Badge>
                {r.category && <Badge>{r.category}</Badge>}
                {r.media && <Badge><ImageIcon className="size-3" />imagem</Badge>}
                <span className="ml-auto text-[11px] text-muted">usada {r.useCount}×</span>
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <QuickReplyModal reply={editing === 'new' ? null : editing} categories={categories} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending}
        onConfirm={() => deleting && del.mutate(deleting)} title="Excluir resposta" message={<>Excluir <b className="text-text">/{deleting?.shortcut}</b>?</>} />
    </div>
  );
}

function QuickReplyModal({ reply, categories, onClose }: { reply: QuickReply | null; categories: string[]; onClose: () => void }) {
  const { can, me } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: Department[] }>('/api/departments') });
  const [f, setF] = useState({
    shortcut: reply?.shortcut ?? '', title: reply?.title ?? '', body: reply?.body ?? '', category: reply?.category ?? '',
    scope: reply?.scope ?? (can('quick_replies.manage') ? 'team' : 'personal'), departmentId: reply?.department?.id ?? '',
  });
  const [image, setImage] = useState<File | null>(null);
  const [removeImage, setRemoveImage] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const preview = useMemo(() => renderTemplate(f.body, {
    nome: 'Maria Souza', primeiro_nome: 'Maria', telefone: '+55 11 91234-5678', atendente: me?.user.name ?? '', departamento: 'Vendas',
    empresa: me?.tenant.settings.platformName || me?.tenant.name || '', ...timeValues(me?.tenant.settings.timezone ?? 'America/Sao_Paulo'),
  }), [f.body, me]);

  function insertVar(v: string) {
    const el = bodyRef.current;
    const tag = `{{${v}}}`;
    if (!el) { setF(x => ({ ...x, body: x.body + tag })); return; }
    const s = el.selectionStart, e = el.selectionEnd;
    const next = f.body.slice(0, s) + tag + f.body.slice(e);
    setF(x => ({ ...x, body: next }));
    requestAnimationFrame(() => { el.focus(); el.selectionStart = el.selectionEnd = s + tag.length; });
  }

  const save = useMutation({
    mutationFn: async () => {
      const payload = { ...f, departmentId: f.scope === 'department' ? f.departmentId : null };
      const saved = reply ? await api.put<QuickReply>(`/api/quick-replies/${reply.id}`, payload) : await api.post<QuickReply>('/api/quick-replies', payload);
      if (image) { const form = new FormData(); form.append('file', image, image.name); await api.upload(`/api/quick-replies/${saved.id}/media`, form); }
      else if (removeImage && reply?.media) await api.del(`/api/quick-replies/${saved.id}/media`);
      return saved;
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['quick-replies'] }); toast('success', 'Resposta salva.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });

  return (
    <Modal open onClose={onClose} size="lg" title={reply ? `Editar /${reply.shortcut}` : 'Nova resposta rápida'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!f.shortcut || !f.body.trim()} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="grid gap-5 md:grid-cols-[1fr_15rem]">
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Atalho" hint="Sem espaço. No chat: /atalho">{id => (
              <div className="flex items-center"><span className="mr-1 text-muted">/</span><Input id={id} value={f.shortcut} placeholder="pagamento" onChange={e => setF(x => ({ ...x, shortcut: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') }))} /></div>
            )}</Field>
            <Field label="Título (opcional)">{id => <Input id={id} value={f.title} onChange={e => setF(x => ({ ...x, title: e.target.value }))} />}</Field>
          </div>
          <Field label="Mensagem">{id => <Textarea id={id} ref={bodyRef} rows={5} value={f.body} onChange={e => setF(x => ({ ...x, body: e.target.value }))} />}</Field>
          <div>
            <p className="mb-1.5 text-xs text-muted">Clique para inserir uma variável:</p>
            <div className="flex flex-wrap gap-1">{Object.entries(TEMPLATE_VARS).map(([k, label]) => <button key={k} type="button" title={label} onClick={() => insertVar(k)} className="rounded-md border border-border px-1.5 py-0.5 font-mono text-[11px] text-muted hover:border-primary hover:text-primary cursor-pointer">{`{{${k}}}`}</button>)}</div>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Quem pode usar">{id => (
              <Select id={id} value={f.scope} onChange={e => setF(x => ({ ...x, scope: e.target.value as typeof f.scope }))}>
                <option value="personal">Só eu</option>
                {can('quick_replies.manage') && <option value="team">Equipe toda</option>}
                {can('quick_replies.manage') && <option value="department">Um departamento</option>}
              </Select>
            )}</Field>
            {f.scope === 'department' ? (
              <Field label="Departamento">{id => <Select id={id} value={f.departmentId} onChange={e => setF(x => ({ ...x, departmentId: e.target.value }))}><option value="">Escolha…</option>{depts.data?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field>
            ) : (
              <Field label="Categoria (opcional)">{id => <><Input id={id} list="qr-cats" value={f.category} onChange={e => setF(x => ({ ...x, category: e.target.value }))} /><datalist id="qr-cats">{categories.map(c => <option key={c} value={c} />)}</datalist></>}</Field>
            )}
          </div>
          <Field label="Imagem (opcional)" hint="Vai como foto, com a mensagem de legenda. JPG, PNG ou WEBP até 5 MB.">{id => (
            <div className="flex items-center gap-2">
              <input id={id} type="file" accept="image/jpeg,image/png,image/webp" className="text-sm text-muted file:mr-2 file:rounded-md file:border-0 file:bg-surface-2 file:px-2 file:py-1 file:text-text" onChange={e => { setImage(e.target.files?.[0] ?? null); setRemoveImage(false); }} />
              {reply?.media && !image && !removeImage && <Button size="sm" variant="ghost" onClick={() => setRemoveImage(true)}>Remover imagem atual</Button>}
            </div>
          )}</Field>
        </div>
        <div>
          <p className="mb-2 text-xs font-medium text-muted">Prévia (com dados de exemplo)</p>
          <div className="rounded-xl bg-[color-mix(in_srgb,var(--primary)_16%,var(--surface))] p-3 text-sm text-text shadow-sm">
            {(image || (reply?.media && !removeImage)) && <div className="mb-2 flex h-24 items-center justify-center rounded-lg bg-black/10 text-xs text-muted"><ImageIcon className="mr-1 size-4" />imagem</div>}
            <p className="whitespace-pre-wrap break-words">{preview ? formatWa(preview) : <span className="text-muted">A mensagem aparece aqui.</span>}</p>
          </div>
        </div>
      </div>
    </Modal>
  );
}
