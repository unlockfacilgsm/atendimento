import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, MessageSquare, Trash2 } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { fmtDate, fmtDateTime } from '../../../lib/format';
import { Badge, Button, Checkbox, ConfirmDialog, Field, Input, LoadingBlock, Modal, Select, Tabs, Textarea, useToast } from '../../../components/ui';
import { CustomFieldInput, SOURCE_LABEL, TagPicker, money, useFields, useMembers, type Contact } from './types';

interface Detail {
  contact: Contact;
  events: { id: number; type: string; data: any; created_at: string; actor_name: string | null }[];
  conversations: { id: string; status: string; created_at: string; closed_at: string | null; last_message_preview: string | null; assigned_name: string | null; connection_name: string | null; messages: number }[];
  deals: { id: string; title: string; value_cents: number; status: string; stage_name: string; pipeline_name: string; created_at: string }[];
  purchases: { id: string; title: string; valueCents: number; date: string }[];
}

const EVENT: Record<string, (d: any) => string> = {
  created: () => 'Contato cadastrado', imported: () => 'Importado de planilha', updated: d => `Dados alterados (${(d.fields ?? []).join(', ')})`,
  owner_changed: () => 'Responsável alterado', tag_added: d => `Etiqueta "${d.tag}" adicionada`, tag_removed: d => `Etiqueta "${d.tag}" removida`,
  merged: d => `Mesclado com ${d.mergedName ?? 'outro contato'}${d.mergedPhone ? ` (+${d.mergedPhone})` : ''}`,
};

export function ContactModal({ contactId, onClose, onSaved }: { contactId: string | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const fields = useFields();
  const members = useMembers();
  const [tab, setTab] = useState<'data' | 'history'>('data');
  const detail = useQuery({ queryKey: ['contact', contactId], enabled: !!contactId, queryFn: () => api.get<Detail>(`/api/contacts/${contactId}`) });
  const [f, setF] = useState({ name: '', lastName: '', phone: '', email: '', company: '', city: '', state: '', observations: '', ownerUserId: '', optOut: false });
  const [cf, setCf] = useState<Record<string, unknown>>({});
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    const c = detail.data?.contact;
    if (!c) return;
    setF({ name: c.firstName ?? '', lastName: c.lastName ?? '', phone: c.phone ?? '', email: c.email ?? '', company: c.company ?? '', city: c.city ?? '', state: c.state ?? '',
      observations: c.observations ?? '', ownerUserId: c.owner?.id ?? '', optOut: c.optOut });
    setCf(c.customFields);
    setTagIds(c.tags.map(t => t.id));
  }, [detail.data]);

  const save = useMutation({
    mutationFn: () => {
      const body = { ...f, name: f.name || null, lastName: f.lastName || null, phone: f.phone || null, email: f.email || null, company: f.company || null,
        city: f.city || null, state: f.state || null, observations: f.observations || null, ownerUserId: f.ownerUserId || null, customFields: cf, tagIds };
      return contactId ? api.patch(`/api/contacts/${contactId}`, body) : api.post('/api/contacts', body);
    },
    onSuccess: () => { toast('success', 'Contato salvo.'); onSaved(); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/api/contacts/${contactId}`),
    onSuccess: () => { toast('success', 'Contato excluído.'); onSaved(); onClose(); },
    onError: e => { setConfirmDelete(false); toast('error', errorMessage(e)); },
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setF(x => ({ ...x, [k]: e.target.value }));
  const hasConversation = (detail.data?.conversations.length ?? 0) > 0;
  const contactFields = fields.data?.fields.filter(x => x.entity === 'contact') ?? [];

  if (contactId && detail.isLoading) return <Modal open onClose={onClose} title="Contato"><LoadingBlock /></Modal>;
  const c = detail.data?.contact;

  return (
    <Modal open onClose={onClose} size="lg" title={c ? c.name : 'Novo contato'}
      description={c ? `${SOURCE_LABEL[c.source] ?? c.source} · cadastrado em ${fmtDate(c.createdAt)}` : undefined}
      footer={tab === 'data' ? <>
        {c && <Button variant="ghost" className="mr-auto text-danger" icon={<Trash2 className="size-4" />} onClick={() => setConfirmDelete(true)}>Excluir</Button>}
        <Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button>
      </> : <Button variant="secondary" onClick={onClose}>Fechar</Button>}>
      {c && <Tabs value={tab} onChange={setTab} items={[{ value: 'data', label: 'Dados' }, { value: 'history', label: `Histórico (${detail.data!.conversations.length} conversas, ${detail.data!.deals.length} oportunidades)` }]} />}
      {tab === 'data' ? (
        <div className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Nome">{id => <Input id={id} value={f.name} placeholder={c?.pushName ?? ''} onChange={set('name')} />}</Field>
            <Field label="Sobrenome">{id => <Input id={id} value={f.lastName} onChange={set('lastName')} />}</Field>
            <Field label="Telefone (WhatsApp)" hint={hasConversation ? 'Já conversou pelo WhatsApp: o telefone não pode mudar.' : 'DDD + número.'}>{id => <Input id={id} inputMode="tel" value={f.phone} disabled={hasConversation} onChange={set('phone')} />}</Field>
            <Field label="E-mail">{id => <Input id={id} type="email" value={f.email} onChange={set('email')} />}</Field>
            <Field label="Empresa">{id => <Input id={id} value={f.company} onChange={set('company')} />}</Field>
            <Field label="Responsável (vendedor)">{id => <Select id={id} value={f.ownerUserId} onChange={set('ownerUserId')}><option value="">Nenhum</option>{members.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
            <Field label="Cidade">{id => <Input id={id} value={f.city} onChange={set('city')} />}</Field>
            <Field label="Estado">{id => <Input id={id} value={f.state} maxLength={40} onChange={set('state')} />}</Field>
          </div>
          <Field label="Etiquetas">{() => <TagPicker value={tagIds} onChange={setTagIds} />}</Field>
          {contactFields.length > 0 && (
            <div className="grid gap-4 sm:grid-cols-2">
              {contactFields.map(field => <Field key={field.id} label={field.label}>{() => <CustomFieldInput field={field} value={cf[field.key]} onChange={v => setCf(x => ({ ...x, [field.key]: v }))} />}</Field>)}
            </div>
          )}
          <Field label="Observações">{id => <Textarea id={id} rows={3} value={f.observations} onChange={set('observations')} />}</Field>
          <Checkbox checked={f.optOut} onChange={v => setF(x => ({ ...x, optOut: v }))} label="Não quer receber campanhas" description="Fica fora de qualquer disparo em massa (descadastro / LGPD)." />
        </div>
      ) : (
        <div className="space-y-6 text-sm">
          <div className="flex flex-wrap gap-2">
            {detail.data!.conversations[0] && <Link to={`/atendimento?c=${detail.data!.conversations[0].id}`} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[13px] text-text hover:bg-surface-2"><MessageSquare className="size-4" />Abrir última conversa</Link>}
            <Button size="sm" variant="secondary" icon={<Download className="size-4" />} onClick={() => api.download(`/api/contacts/${contactId}/export`, `contato-${contactId}.json`).catch(e => toast('error', errorMessage(e)))}>Exportar dados (LGPD)</Button>
          </div>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Compras</h3>
            {detail.data!.purchases.length ? <ul className="space-y-1">{detail.data!.purchases.map(p => <li key={p.id} className="flex justify-between"><span className="text-text">{p.title}</span><span className="text-muted">{money(p.valueCents)} · {fmtDate(p.date)}</span></li>)}</ul>
              : <p className="text-muted">Nenhuma venda registrada (oportunidades ganhas aparecem aqui).</p>}
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Oportunidades</h3>
            {detail.data!.deals.length ? <ul className="space-y-1">{detail.data!.deals.map(d => (
              <li key={d.id} className="flex flex-wrap justify-between gap-2"><span className="text-text">{d.title}</span>
                <span className="flex items-center gap-2 text-muted">{money(d.value_cents)}<Badge tone={d.status === 'won' ? 'success' : d.status === 'lost' ? 'danger' : 'neutral'}>{d.pipeline_name} · {d.stage_name}</Badge></span></li>
            ))}</ul> : <p className="text-muted">Nenhuma.</p>}
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Conversas</h3>
            {detail.data!.conversations.length ? <ul className="space-y-1.5">{detail.data!.conversations.map(cv => (
              <li key={cv.id}><Link to={`/atendimento?c=${cv.id}`} className="flex justify-between gap-2 rounded-md px-2 py-1 hover:bg-surface-2">
                <span className="truncate text-text">{cv.last_message_preview ?? '—'}</span>
                <span className="shrink-0 text-xs text-muted">{fmtDate(cv.created_at)} · {cv.messages} msg · {cv.status === 'open' ? 'aberta' : 'finalizada'}{cv.assigned_name ? ` · ${cv.assigned_name}` : ''}</span>
              </Link></li>
            ))}</ul> : <p className="text-muted">Nenhuma.</p>}
          </section>
          <section>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Alterações</h3>
            <ul className="space-y-1">{detail.data!.events.map(e => <li key={e.id} className="flex justify-between gap-2"><span className="text-text">{(EVENT[e.type] ?? (() => e.type))(e.data)}</span><span className="shrink-0 text-xs text-muted">{e.actor_name ?? 'Sistema'} · {fmtDateTime(e.created_at)}</span></li>)}</ul>
          </section>
        </div>
      )}
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} danger confirmLabel="Excluir definitivamente" loading={del.isPending} onConfirm={() => del.mutate()}
        title="Excluir contato" message={<>Apaga <b className="text-text">{c?.name}</b> e todo o histórico (conversas, mensagens, arquivos, notas e oportunidades). Não dá para desfazer. Para guardar uma cópia, use "Exportar dados" antes.</>} />
    </Modal>
  );
}
