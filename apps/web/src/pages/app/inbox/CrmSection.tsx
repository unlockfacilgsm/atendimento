import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { useRealtimeEvent } from '../../../lib/realtime';
import { Badge, Button, useToast } from '../../../components/ui';
import { TagPicker, fieldDisplay, money, useFields, type Contact, type Deal } from '../crm/types';
import { DealModal } from '../crm/CrmPage';
import { ContactModal } from '../crm/ContactModal';

/** Painel do atendimento: etiquetas, campos personalizados e oportunidades do cliente. */
export function CrmSection({ contactId, contactName }: { contactId: string; contactName: string }) {
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const fields = useFields();
  const [newDeal, setNewDeal] = useState(false);
  const [openDeal, setOpenDeal] = useState<Deal | null>(null);
  const [editContact, setEditContact] = useState(false);
  const contact = useQuery({ queryKey: ['contact', contactId], queryFn: () => api.get<{ contact: Contact }>(`/api/contacts/${contactId}`) });
  const deals = useQuery({ queryKey: ['contact-deals', contactId], queryFn: () => api.get<{ deals: Deal[] }>(`/api/contacts/${contactId}/deals`) });
  useRealtimeEvent('contact.updated', (d: { id: string }) => { if (d.id === contactId) void qc.invalidateQueries({ queryKey: ['contact', contactId] }); });

  const setTags = useMutation({
    mutationFn: (ids: string[]) => {
      const cur = contact.data?.contact.tags.map(t => t.id) ?? [];
      return api.put(`/api/contacts/${contactId}/tags`, { add: ids.filter(i => !cur.includes(i)), remove: cur.filter(i => !ids.includes(i)) });
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['contact', contactId] }),
    onError: e => toast('error', errorMessage(e)),
  });

  const c = contact.data?.contact;
  const filled = (fields.data?.fields ?? []).filter(f => f.entity === 'contact');

  return (
    <>
      <section className="border-b border-border px-5 py-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Etiquetas</h3>
        {c ? (can('conversations.reply') ? <TagPicker value={c.tags.map(t => t.id)} onChange={ids => setTags.mutate(ids)} /> : <p className="text-[13px] text-muted">{c.tags.map(t => t.name).join(', ') || 'Nenhuma'}</p>) : null}
      </section>

      {c && (filled.length > 0 || c.email || c.company || c.observations) && (
        <section className="border-b border-border px-5 py-4">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Ficha do cliente</h3>
            {can('contacts.manage') && <button onClick={() => setEditContact(true)} className="text-xs text-primary hover:underline cursor-pointer">Editar</button>}
          </div>
          <dl className="space-y-1.5 text-[13px]">
            {c.email && <Row label="E-mail" value={c.email} />}
            {c.company && <Row label="Empresa" value={c.company} />}
            {(c.city || c.state) && <Row label="Cidade" value={[c.city, c.state].filter(Boolean).join(' / ')} />}
            {c.owner && <Row label="Vendedor" value={c.owner.name} />}
            {filled.map(f => <Row key={f.id} label={f.label} value={fieldDisplay(f, c.customFields[f.key])} />)}
          </dl>
          {c.observations && <p className="mt-2 whitespace-pre-wrap text-[12px] text-muted">{c.observations}</p>}
        </section>
      )}
      {c && !(filled.length > 0 || c.email || c.company || c.observations) && can('contacts.manage') && (
        <section className="border-b border-border px-5 py-3"><button onClick={() => setEditContact(true)} className="py-1.5 text-xs text-primary hover:underline cursor-pointer">Completar ficha do cliente</button></section>
      )}

      <section className="border-b border-border px-5 py-4">
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">Oportunidades</h3>
          {can('crm.manage') && <Button size="sm" variant="ghost" className="h-7 px-2" onClick={() => setNewDeal(true)}><Plus className="size-3.5" />Nova</Button>}
        </div>
        {deals.data?.deals.length ? (
          <ul className="space-y-2">
            {deals.data.deals.map(d => (
              <li key={d.id}>
                <button disabled={!can('crm.manage')} onClick={() => setOpenDeal(d)} className="w-full rounded-lg border border-border px-3 py-2 text-left text-[13px] hover:border-primary/50 cursor-pointer disabled:cursor-default">
                  <span className="flex items-center justify-between gap-2"><span className="truncate font-medium text-text">{d.title}</span><span className="shrink-0 text-text">{money(d.valueCents)}</span></span>
                  <span className="mt-1 flex items-center gap-1.5"><Badge tone={d.status === 'won' ? 'success' : d.status === 'lost' ? 'danger' : 'neutral'}>{d.stageName}</Badge>{d.owner && <span className="text-[11px] text-muted">{d.owner.name}</span>}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">Nenhuma.</p>}
      </section>

      {newDeal && <DealModal deal={null} contact={{ id: contactId, name: contactName }} onClose={() => { setNewDeal(false); void qc.invalidateQueries({ queryKey: ['contact-deals', contactId] }); }} />}
      {openDeal && <DealModal deal={openDeal} onClose={() => { setOpenDeal(null); void qc.invalidateQueries({ queryKey: ['contact-deals', contactId] }); }} />}
      {editContact && <ContactModal contactId={contactId} onClose={() => setEditContact(false)} onSaved={() => { void qc.invalidateQueries({ queryKey: ['contact', contactId] }); void qc.invalidateQueries({ queryKey: ['conversations'] }); }} />}
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-3"><dt className="text-muted">{label}</dt><dd className="truncate text-right text-text">{value}</dd></div>;
}
