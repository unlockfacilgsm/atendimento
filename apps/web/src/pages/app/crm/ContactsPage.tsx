import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Contact as ContactIcon, Copy, Download, Merge, Pencil, Plus, Search, SlidersHorizontal, Tags, Trash2, Upload, Users } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { fmtDate, fmtRelative } from '../../../lib/format';
import { Avatar, Badge, Button, Card, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Tabs, Textarea, cx, useToast } from '../../../components/ui';
import { SOURCE_LABEL, TagChip, TagPicker, useMembers, useTags, type Contact, type CustomField, type Tag } from './types';
import { ContactModal } from './ContactModal';

type Tab = 'contacts' | 'tags' | 'fields' | 'duplicates';

export function ContactsPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<Tab>('contacts');
  return (
    <div className="animate-in">
      <PageHeader title="Contatos" description="A ficha de cada cliente: dados, etiquetas, campos personalizados e histórico." />
      <Tabs value={tab} onChange={setTab} items={[
        { value: 'contacts', label: 'Contatos', icon: <Users className="size-4" /> },
        { value: 'tags', label: 'Etiquetas', icon: <Tags className="size-4" /> },
        ...(can('settings.manage') ? [{ value: 'fields' as const, label: 'Campos personalizados', icon: <SlidersHorizontal className="size-4" /> }] : []),
        { value: 'duplicates', label: 'Duplicados', icon: <Copy className="size-4" /> },
      ]} />
      {tab === 'contacts' && <ContactsTab />}
      {tab === 'tags' && <TagsTab />}
      {tab === 'fields' && <FieldsTab />}
      {tab === 'duplicates' && <DuplicatesTab />}
    </div>
  );
}

// ================================================================= lista
function ContactsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const tags = useTags();
  const members = useMembers();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [tagId, setTagId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [inactive, setInactive] = useState('');
  const [deal, setDeal] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | 'new' | null>(null);
  const [importing, setImporting] = useState(false);
  const [bulk, setBulk] = useState<'add_tags' | 'remove_tags' | 'set_owner' | 'delete' | 'portfolio' | null>(null);
  useEffect(() => { const t = setTimeout(() => { setQ(search.trim()); setPage(0); }, 300); return () => clearTimeout(t); }, [search]);
  const LIMIT = 50;
  const params = new URLSearchParams({ limit: String(LIMIT), offset: String(page * LIMIT) });
  if (q) params.set('q', q);
  if (tagId) params.set('tagIds', tagId);
  if (ownerId) params.set('ownerId', ownerId);
  if (inactive) params.set('inactiveDays', inactive);
  if (deal) params.set('hasOpenDeal', deal);
  const list = useQuery({ queryKey: ['contacts', params.toString()], queryFn: () => api.get<{ contacts: Contact[]; total: number }>(`/api/contacts?${params}`), placeholderData: p => p });
  const contacts = list.data?.contacts ?? [];
  const total = list.data?.total ?? 0;
  const allSelected = contacts.length > 0 && contacts.every(c => selected.has(c.id));

  async function exportCsv() {
    const p = new URLSearchParams(params); p.delete('limit'); p.delete('offset');
    try { await api.download(`/api/contacts/export.csv?${p}`, 'contatos.csv'); } catch (e) { toast('error', errorMessage(e)); }
  }

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input className="pl-9" placeholder="Nome, telefone, e-mail ou empresa" value={search} onChange={e => setSearch(e.target.value)} /></div>
        <Button variant="secondary" icon={<Upload className="size-4" />} onClick={() => setImporting(true)}>Importar</Button>
        <Button variant="secondary" icon={<Download className="size-4" />} onClick={() => void exportCsv()}>Exportar</Button>
        <Button icon={<Plus className="size-4" />} onClick={() => setOpen('new')}>Novo contato</Button>
      </div>
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Select aria-label="Etiqueta" value={tagId} onChange={e => { setTagId(e.target.value); setPage(0); }}><option value="">Todas as etiquetas</option>{tags.data?.tags.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>
        <Select aria-label="Responsável" value={ownerId} onChange={e => { setOwnerId(e.target.value); setPage(0); }}><option value="">Qualquer responsável</option><option value="none">Sem responsável</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>
        <Select aria-label="Última interação" value={inactive} onChange={e => { setInactive(e.target.value); setPage(0); }}><option value="">Qualquer última interação</option><option value="7">Sem conversar há 7+ dias</option><option value="30">Sem conversar há 30+ dias</option><option value="90">Sem conversar há 90+ dias</option></Select>
        <Select aria-label="Oportunidade" value={deal} onChange={e => { setDeal(e.target.value); setPage(0); }}><option value="">Com ou sem oportunidade</option><option value="yes">Com oportunidade aberta</option><option value="no">Sem oportunidade aberta</option></Select>
      </div>

      {selected.size > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-primary/40 bg-[color-mix(in_srgb,var(--primary)_8%,transparent)] px-3 py-2 text-sm">
          <span className="font-medium text-text">{selected.size} selecionado(s)</span>
          <Button size="sm" variant="secondary" onClick={() => setBulk('add_tags')}>Adicionar etiqueta</Button>
          <Button size="sm" variant="secondary" onClick={() => setBulk('remove_tags')}>Remover etiqueta</Button>
          <Button size="sm" variant="secondary" onClick={() => setBulk('set_owner')}>Definir responsável</Button>
          <Button size="sm" variant="danger" onClick={() => setBulk('delete')}>Excluir</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Limpar</Button>
        </div>
      )}

      <Card>
        {list.isLoading ? <LoadingBlock /> : list.error ? <ErrorBlock error={list.error} onRetry={() => void list.refetch()} /> : contacts.length === 0 ? (
          <EmptyState icon={<ContactIcon className="size-5" />} title="Nenhum contato encontrado" description="Os contatos do WhatsApp entram sozinhos. Você também pode cadastrar ou importar uma planilha." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-sm">
              <thead className="text-left text-xs text-muted"><tr className="border-b border-border">
                <th className="w-10 px-3 py-2.5"><label className="-m-2 inline-flex cursor-pointer p-2"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={allSelected} onChange={e => setSelected(e.target.checked ? new Set([...selected, ...contacts.map(c => c.id)]) : new Set([...selected].filter(id => !contacts.some(c => c.id === id))))} aria-label="Selecionar todos" /></label></th>
                <th className="px-3 py-2.5 font-medium">Contato</th><th className="px-3 py-2.5 font-medium">Etiquetas</th><th className="px-3 py-2.5 font-medium">Responsável</th>
                <th className="px-3 py-2.5 font-medium">Origem</th><th className="px-3 py-2.5 font-medium">Última interação</th>
              </tr></thead>
              <tbody className="divide-y divide-border">
                {contacts.map(c => (
                  <tr key={c.id} className={cx('hover:bg-surface-2', selected.has(c.id) && 'bg-surface-2')}>
                    <td className="px-3 py-2.5"><label className="-m-2 inline-flex cursor-pointer p-2"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={selected.has(c.id)} onChange={e => setSelected(s => { const n = new Set(s); e.target.checked ? n.add(c.id) : n.delete(c.id); return n; })} aria-label={`Selecionar ${c.name}`} /></label></td>
                    <td className="px-3 py-2.5">
                      <button onClick={() => setOpen(c.id)} className="flex items-center gap-2.5 text-left cursor-pointer">
                        {c.avatarUrl ? <img src={c.avatarUrl} alt="" className="size-8 rounded-full object-cover" /> : <Avatar name={c.name} size={32} />}
                        <span><span className="block font-medium text-text hover:text-primary">{c.name}{c.lastName ? ` ${c.lastName}` : ''}</span>
                          <span className="text-xs text-muted">{c.phone ? `+${c.phone}` : c.email ?? ''}{c.company ? ` · ${c.company}` : ''}</span></span>
                      </button>
                    </td>
                    <td className="px-3 py-2.5"><div className="flex max-w-56 flex-wrap gap-1">{c.tags.slice(0, 3).map(t => <TagChip key={t.id} tag={t} />)}{c.tags.length > 3 && <span className="text-xs text-muted">+{c.tags.length - 3}</span>}</div></td>
                    <td className="px-3 py-2.5 text-text">{c.owner?.name ?? <span className="text-muted">—</span>}</td>
                    <td className="px-3 py-2.5 text-muted">{SOURCE_LABEL[c.source] ?? c.source}{c.optOut && <Badge tone="warning">não quer campanhas</Badge>}</td>
                    <td className="px-3 py-2.5 text-muted">{fmtRelative(c.lastInteractionAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {total > LIMIT && (
          <div className="flex items-center justify-between border-t border-border px-4 py-2 text-xs text-muted">
            <span>{page * LIMIT + 1}–{Math.min(total, (page + 1) * LIMIT)} de {total}</span>
            <div className="flex gap-1"><Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage(p => p - 1)}>Anterior</Button><Button size="sm" variant="ghost" disabled={(page + 1) * LIMIT >= total} onClick={() => setPage(p => p + 1)}>Próxima</Button></div>
          </div>
        )}
      </Card>
      <p className="mt-2 text-xs text-muted">{total} contato(s){can('team.manage') && <> · <button className="py-1.5 underline cursor-pointer" onClick={() => setBulk('portfolio')}>Transferir carteira de um vendedor</button></>}</p>

      {open && <ContactModal contactId={open === 'new' ? null : open} onClose={() => setOpen(null)} onSaved={() => void qc.invalidateQueries({ queryKey: ['contacts'] })} />}
      {importing && <ImportModal onClose={() => setImporting(false)} onDone={() => void qc.invalidateQueries({ queryKey: ['contacts'] })} />}
      {bulk && <BulkModal action={bulk} ids={[...selected]} onClose={() => setBulk(null)} onDone={msg => { setBulk(null); setSelected(new Set()); toast('success', msg); void qc.invalidateQueries({ queryKey: ['contacts'] }); }} />}
    </>
  );
}

function BulkModal({ action, ids, onClose, onDone }: { action: 'add_tags' | 'remove_tags' | 'set_owner' | 'delete' | 'portfolio'; ids: string[]; onClose: () => void; onDone: (msg: string) => void }) {
  const toast = useToast();
  const members = useMembers();
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [owner, setOwner] = useState('');
  const [from, setFrom] = useState('');
  const run = useMutation({
    mutationFn: () => action === 'portfolio'
      ? api.post<{ contacts: number; deals: number }>('/api/contacts/transfer-portfolio', { fromUserId: from, toUserId: owner })
      : api.post<{ done: number; skipped: number }>('/api/contacts/bulk', { ids, action, tagIds, ownerUserId: owner || null }),
    onSuccess: (r: any) => onDone(action === 'portfolio' ? `${r.contacts} contato(s) e ${r.deals} oportunidade(s) transferidos.`
      : action === 'delete' ? `${r.done} excluído(s)${r.skipped ? `; ${r.skipped} com conversa aberta ficaram` : ''}.` : `${r.done} contato(s) atualizados.`),
    onError: e => toast('error', errorMessage(e)),
  });
  const title = { add_tags: 'Adicionar etiquetas', remove_tags: 'Remover etiquetas', set_owner: 'Definir responsável', delete: 'Excluir contatos', portfolio: 'Transferir carteira' }[action];
  return (
    <Modal open onClose={onClose} title={title} description={action === 'portfolio' ? 'Passa todos os contatos e oportunidades abertas de um vendedor para outro.' : `${ids.length} contato(s) selecionado(s).`}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button variant={action === 'delete' ? 'danger' : 'primary'} loading={run.isPending}
        disabled={(action.endsWith('tags') && !tagIds.length) || (action === 'portfolio' && (!from || !owner || from === owner))} onClick={() => run.mutate()}>Confirmar</Button></>}>
      {action.endsWith('tags') && <TagPicker value={tagIds} onChange={setTagIds} />}
      {action === 'set_owner' && <Field label="Responsável">{id => <Select id={id} value={owner} onChange={e => setOwner(e.target.value)}><option value="">Nenhum</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>}
      {action === 'delete' && <p className="text-sm text-muted">Apaga os contatos e <b className="text-text">todo o histórico deles</b> (conversas, mensagens, arquivos, notas e oportunidades). Não dá para desfazer. Contatos com conversa aberta são mantidos.</p>}
      {action === 'portfolio' && (
        <div className="space-y-4">
          <Field label="De">{id => <Select id={id} value={from} onChange={e => setFrom(e.target.value)}><option value="">Escolha…</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
          <Field label="Para">{id => <Select id={id} value={owner} onChange={e => setOwner(e.target.value)}><option value="">Escolha…</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
        </div>
      )}
    </Modal>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [result, setResult] = useState<{ created: number; updated: number; skipped: number; errors: { line: number; error: string }[] } | null>(null);
  const run = useMutation({
    mutationFn: () => {
      const f = new FormData();
      f.append('overwrite', overwrite ? '1' : '0');
      if (tagIds[0]) f.append('tagId', tagIds[0]);
      f.append('file', file!, file!.name);
      return api.upload<NonNullable<typeof result>>('/api/contacts/import', f);
    },
    onSuccess: r => { setResult(r); onDone(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Importar contatos (CSV)" size="lg"
      footer={result ? <Button onClick={onClose}>Fechar</Button> : <><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={run.isPending} disabled={!file} onClick={() => run.mutate()}>Importar</Button></>}>
      {result ? (
        <div className="space-y-3 text-sm">
          <div className="flex gap-2"><Badge tone="success">{result.created} criados</Badge><Badge tone="primary">{result.updated} atualizados</Badge><Badge tone={result.skipped ? 'warning' : 'neutral'}>{result.skipped} ignorados</Badge></div>
          {result.errors.length > 0 && <ul className="max-h-48 space-y-1 overflow-y-auto rounded-lg bg-surface-2 p-3 text-xs text-muted">{result.errors.map((e, i) => <li key={i}>Linha {e.line}: {e.error}</li>)}</ul>}
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-muted">Planilha salva como CSV (Excel: Arquivo → Salvar como → CSV). Primeira linha com os nomes das colunas:
            <code className="ml-1 text-text">nome, sobrenome, telefone, email, empresa, cidade, estado, origem, etiquetas, observacoes</code> e o identificador de campos personalizados.
            Contato com o mesmo telefone (ou e-mail) é atualizado, não duplicado. Etiquetas: separe por vírgula; precisam existir.</p>
          <input type="file" accept=".csv,text/csv" onChange={e => setFile(e.target.files?.[0] ?? null)} className="text-sm text-muted file:mr-2 file:rounded-md file:border-0 file:bg-surface-2 file:px-3 file:py-1.5 file:text-text" />
          <Checkbox checked={overwrite} onChange={setOverwrite} label="Sobrescrever dados de contatos existentes" description="Desmarcado: só completa o que estiver vazio." />
          <Field label="Etiquetar todos os importados (opcional)">{() => <TagPicker value={tagIds} onChange={ids => setTagIds(ids.slice(-1))} />}</Field>
        </div>
      )}
    </Modal>
  );
}

// ================================================================= etiquetas
const COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b', '#14b8a6', '#84cc16'];
const SUGGESTED = ['Cliente promissor', 'Cliente VIP', 'Cliente recorrente', 'Interessado', 'Aguardando pagamento', 'Pagamento aprovado', 'Já comprou', 'Não interessado', 'Retornar contato', 'Alta prioridade'];

function TagsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const tags = useTags();
  const [editing, setEditing] = useState<Tag | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Tag | null>(null);
  const del = useMutation({
    mutationFn: (t: Tag) => api.del(`/api/tags/${t.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['tags'] }); }, onError: e => toast('error', errorMessage(e)),
  });
  const createSuggested = useMutation({
    mutationFn: async () => { for (const [i, name] of SUGGESTED.entries()) await api.post('/api/tags', { name, color: COLORS[i % COLORS.length] }).catch(() => {}); },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['tags'] }),
  });
  if (tags.isLoading) return <LoadingBlock />;
  const list = tags.data?.tags ?? [];
  return (
    <>
      <div className="mb-4 flex justify-end gap-2">
        {list.length === 0 && <Button variant="secondary" loading={createSuggested.isPending} onClick={() => createSuggested.mutate()}>Criar etiquetas sugeridas</Button>}
        <Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Nova etiqueta</Button>
      </div>
      {list.length === 0 ? <Card><EmptyState icon={<Tags className="size-5" />} title="Nenhuma etiqueta" description="Etiquetas organizam os clientes (VIP, Interessado, Aguardando pagamento…)." /></Card> : (
        <Card className="divide-y divide-border">
          {list.map(t => (
            <div key={t.id} className="flex items-center gap-3 px-4 py-3">
              <TagChip tag={t} /><span className="flex-1 truncate text-[13px] text-muted">{t.description}</span>
              <span className="text-xs text-muted">{t.contacts} contato(s)</span>
              <Button size="sm" variant="ghost" onClick={() => setEditing(t)} aria-label="Editar"><Pencil className="size-4" /></Button>
              <Button size="sm" variant="ghost" onClick={() => setDeleting(t)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
            </div>
          ))}
        </Card>
      )}
      {editing && <TagModal tag={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir etiqueta" message={<>A etiqueta <b className="text-text">{deleting?.name}</b> sai de {deleting?.contacts ?? 0} contato(s).</>} />
    </>
  );
}

function TagModal({ tag, onClose }: { tag: Tag | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({ name: tag?.name ?? '', color: tag?.color ?? COLORS[0], description: tag?.description ?? '' });
  const save = useMutation({
    mutationFn: () => (tag ? api.put(`/api/tags/${tag.id}`, f) : api.post('/api/tags', f)),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['tags'] }); onClose(); }, onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={tag ? 'Editar etiqueta' : 'Nova etiqueta'} footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!f.name.trim()} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-4">
        <Field label="Nome">{id => <Input id={id} value={f.name} onChange={e => setF(x => ({ ...x, name: e.target.value }))} />}</Field>
        <div className="space-y-1.5"><span className="block text-[13px] font-medium text-text">Cor</span>
          <div className="flex flex-wrap gap-1.5">{COLORS.map(c => <button key={c} type="button" onClick={() => setF(x => ({ ...x, color: c }))} className={cx('size-7 rounded-full cursor-pointer', f.color === c && 'ring-2 ring-text ring-offset-2 ring-offset-surface')} style={{ background: c }} aria-label={c} />)}</div></div>
        <Field label="Descrição (opcional)">{id => <Textarea id={id} rows={2} value={f.description} onChange={e => setF(x => ({ ...x, description: e.target.value }))} />}</Field>
        <div><TagChip tag={{ id: 'x', name: f.name || 'Prévia', color: f.color }} /></div>
      </div>
    </Modal>
  );
}

// ================================================================= campos personalizados
const TYPE_LABEL = { text: 'Texto', number: 'Número', currency: 'Valor (R$)', date: 'Data', select: 'Lista de opções', boolean: 'Sim/Não' } as const;

function FieldsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['custom-fields'], queryFn: () => api.get<{ fields: CustomField[] }>('/api/custom-fields') });
  const [editing, setEditing] = useState<CustomField | 'contact' | 'deal' | null>(null);
  const [deleting, setDeleting] = useState<CustomField | null>(null);
  const del = useMutation({
    mutationFn: (f: CustomField) => api.del(`/api/custom-fields/${f.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['custom-fields'] }); }, onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading) return <LoadingBlock />;
  const fields = q.data?.fields ?? [];
  return (
    <div className="space-y-6">
      {(['contact', 'deal'] as const).map(entity => (
        <Card key={entity}>
          <div className="flex items-center justify-between border-b border-border px-5 py-3">
            <p className="font-medium text-text">{entity === 'contact' ? 'Campos do contato' : 'Campos da oportunidade'}</p>
            <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEditing(entity)}>Novo campo</Button>
          </div>
          {fields.filter(f => f.entity === entity).length === 0 ? <p className="px-5 py-6 text-sm text-muted">Nenhum campo. Ex.: {entity === 'contact' ? 'Produto de interesse, Tipo de cliente, Última compra' : 'Forma de pagamento, Previsão de fechamento'}.</p> : (
            <ul className="divide-y divide-border">
              {fields.filter(f => f.entity === entity).map(f => (
                <li key={f.id} className="flex items-center gap-3 px-5 py-2.5 text-sm">
                  <span className="flex-1"><span className="text-text">{f.label}</span> <code className="text-xs text-muted">{f.key}</code></span>
                  <Badge>{TYPE_LABEL[f.type]}{f.type === 'select' ? `: ${f.options.join(', ')}` : ''}</Badge>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(f)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleting(f)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ))}
      {editing && <FieldModal field={typeof editing === 'string' ? null : editing} entity={typeof editing === 'string' ? editing : editing.entity} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir campo" message={<>O campo <b className="text-text">{deleting?.label}</b> e os valores preenchidos em todos os registros serão apagados.</>} />
    </div>
  );
}

function FieldModal({ field, entity, onClose }: { field: CustomField | null; entity: 'contact' | 'deal'; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({ label: field?.label ?? '', key: field?.key ?? '', type: field?.type ?? 'text', options: field?.options.join('\n') ?? '' });
  const autoKey = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'c_$1').slice(0, 40);
  const save = useMutation({
    mutationFn: () => {
      const options = f.options.split('\n').map(s => s.trim()).filter(Boolean);
      return field ? api.put(`/api/custom-fields/${field.id}`, { label: f.label, options, sortOrder: field.sort_order })
        : api.post('/api/custom-fields', { entity, key: f.key, label: f.label, type: f.type, options });
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['custom-fields'] }); onClose(); }, onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={field ? 'Editar campo' : 'Novo campo'} footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!f.label || !f.key} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-4">
        <Field label="Nome do campo">{id => <Input id={id} value={f.label} onChange={e => setF(x => ({ ...x, label: e.target.value, key: field ? x.key : autoKey(e.target.value) }))} />}</Field>
        <Field label="Identificador" hint="Usado em importações e variáveis. Não muda depois.">{id => <Input id={id} value={f.key} disabled={!!field} onChange={e => setF(x => ({ ...x, key: autoKey(e.target.value) }))} className="font-mono" />}</Field>
        <Field label="Tipo">{id => <Select id={id} value={f.type} disabled={!!field} onChange={e => setF(x => ({ ...x, type: e.target.value as CustomField['type'] }))}>{Object.entries(TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>}</Field>
        {f.type === 'select' && <Field label="Opções (uma por linha)">{id => <Textarea id={id} rows={4} value={f.options} onChange={e => setF(x => ({ ...x, options: e.target.value }))} />}</Field>}
      </div>
    </Modal>
  );
}

// ================================================================= duplicados
function DuplicatesTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['duplicates'], queryFn: () => api.get<{ groups: { reason: string; key: string; contacts: Contact[] }[] }>('/api/contacts/duplicates') });
  const merge = useMutation({
    mutationFn: (b: { keepId: string; mergeId: string }) => api.post('/api/contacts/merge', b),
    onSuccess: () => { toast('success', 'Contatos mesclados.'); void qc.invalidateQueries({ queryKey: ['duplicates'] }); void qc.invalidateQueries({ queryKey: ['contacts'] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} />;
  const groups = q.data!.groups;
  if (!groups.length) return <Card><EmptyState icon={<Copy className="size-5" />} title="Nenhum duplicado encontrado" description="Procuramos contatos com o mesmo e-mail ou o mesmo nome (sem telefones diferentes)." /></Card>;
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">Mesclar junta conversas, notas, oportunidades e etiquetas no contato que fica, e completa os campos vazios. Contatos com telefones diferentes não podem ser mesclados.</p>
      {groups.map(g => (
        <Card key={`${g.reason}-${g.key}`} className="p-4">
          <p className="mb-3 text-xs text-muted">Mesmo {g.reason === 'email' ? 'e-mail' : 'nome'}: <b className="text-text">{g.key}</b></p>
          <div className="grid gap-2 sm:grid-cols-2">
            {g.contacts.map((c, i) => (
              <div key={c.id} className="rounded-lg border border-border p-3 text-sm">
                <p className="font-medium text-text">{c.name}</p>
                <p className="text-xs text-muted">{c.phone ? `+${c.phone}` : 'sem telefone'} · {c.email ?? 'sem e-mail'} · desde {fmtDate(c.createdAt)}</p>
                {i > 0 && <Button size="sm" variant="secondary" className="mt-2" icon={<Merge className="size-4" />} loading={merge.isPending}
                  onClick={() => merge.mutate({ keepId: g.contacts[0].id, mergeId: c.id })}>Mesclar no primeiro</Button>}
              </div>
            ))}
          </div>
        </Card>
      ))}
    </div>
  );
}
