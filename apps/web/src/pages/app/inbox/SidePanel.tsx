import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, Pencil, StickyNote, Trash2, X } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { fmtDate, fmtDateTime } from '../../../lib/format';
import { useRealtimeEvent } from '../../../lib/realtime';
import { Button, Input, Textarea, useToast } from '../../../components/ui';
import type { Conversation, Note } from './types';
import { ContactAvatar } from './util';
import { CrmSection } from './CrmSection';

/** Coluna fixa em telas largas; gaveta sobre o chat em telas menores (overlay). */
export function SidePanel({ conversation: c, overlay, onClose }: { conversation: Conversation; overlay?: boolean; onClose?: () => void }) {
  const { can, me } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(c.contact.savedName ?? '');
  const [note, setNote] = useState('');
  const [copied, setCopied] = useState(false);
  const notes = useQuery({ queryKey: ['notes', c.id], queryFn: () => api.get<{ notes: Note[] }>(`/api/conversations/${c.id}/notes`) });
  const history = useQuery({
    queryKey: ['contact-history', c.contact.id],
    queryFn: () => api.get<{ conversations: Conversation[] }>(`/api/conversations?tab=closed&contactId=${c.contact.id}&limit=10`),
  });
  useRealtimeEvent('conversation.updated', (u: Conversation) => { if (u.id === c.id) void qc.invalidateQueries({ queryKey: ['notes', c.id] }); });

  const saveName = useMutation({
    mutationFn: () => api.patch(`/api/contacts/${c.contact.id}`, { name: name.trim() || null }),
    onSuccess: () => { setEditing(false); void qc.invalidateQueries({ queryKey: ['conversations'] }); void qc.invalidateQueries({ queryKey: ['conversation', c.id] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  const addNote = useMutation({
    mutationFn: () => api.post(`/api/conversations/${c.id}/notes`, { body: note.trim() }),
    onSuccess: () => { setNote(''); void qc.invalidateQueries({ queryKey: ['notes', c.id] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  const delNote = useMutation({
    mutationFn: (id: string) => api.del(`/api/notes/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['notes', c.id] }),
    onError: e => toast('error', errorMessage(e)),
  });

  return (
    <>
    {overlay && <div className="fixed inset-0 z-30 bg-black/30 xl:hidden" onClick={onClose} />}
    <aside className={overlay
      ? "animate-in fixed inset-y-0 right-0 z-40 flex w-80 max-w-[90vw] flex-col overflow-y-auto border-l border-border bg-surface shadow-2xl xl:hidden"
      : "hidden w-80 shrink-0 flex-col overflow-y-auto border-l border-border bg-surface xl:flex"}>
      {overlay && <button onClick={onClose} className="self-end p-3 text-sm text-muted hover:text-text cursor-pointer">Fechar</button>}
      <div className="flex flex-col items-center border-b border-border px-5 py-5 text-center">
        <ContactAvatar contact={c.contact} size={64} />
        {editing ? (
          <div className="mt-3 flex w-full gap-1">
            <Input className="h-8" value={name} placeholder={c.contact.pushName ?? 'Nome do contato'} onChange={e => setName(e.target.value)} autoFocus />
            <Button size="sm" className="px-2" loading={saveName.isPending} onClick={() => saveName.mutate()} aria-label="Salvar nome"><Check className="size-4" /></Button>
            <Button size="sm" variant="ghost" className="px-2" onClick={() => setEditing(false)} aria-label="Cancelar"><X className="size-4" /></Button>
          </div>
        ) : (
          <p className="mt-3 flex items-center gap-1 font-semibold text-text">{c.contact.name}
            {can('contacts.manage') && <button onClick={() => setEditing(true)} className="rounded p-1.5 text-muted hover:text-text cursor-pointer" aria-label="Editar nome"><Pencil className="size-3.5" /></button>}
          </p>
        )}
        {c.contact.pushName && c.contact.pushName !== c.contact.name && <p className="text-xs text-muted">No WhatsApp: {c.contact.pushName}</p>}
        {c.contact.phone && (
          <button onClick={() => { void navigator.clipboard?.writeText(`+${c.contact.phone}`); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
            className="mt-0.5 inline-flex min-h-6 items-center gap-1 text-sm text-muted hover:text-text cursor-pointer">+{c.contact.phone}{copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}</button>
        )}
      </div>

      <dl className="space-y-2.5 border-b border-border px-5 py-4 text-[13px]">
        <Row label="Responsável" value={c.assignedUser ? (c.assignedUser.id === me?.user.id ? 'Você' : c.assignedUser.name) : 'Ninguém'} />
        <Row label="Departamento" value={c.department?.name ?? 'Sem departamento'} />
        <Row label="Número" value={c.connection?.name ?? '—'} />
        <Row label="Início" value={fmtDateTime(c.createdAt)} />
        <Row label="Situação" value={c.status === 'closed' ? `Finalizada${c.closedAt ? ` em ${fmtDate(c.closedAt)}` : ''}` : [c.priority && 'prioritária', c.onHold && 'em espera', c.isPrivate && 'privada'].filter(Boolean).join(', ') || 'Aberta'} />
      </dl>

      <section className="border-b border-border px-5 py-4">
        <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted"><StickyNote className="size-3.5" />Notas internas</h3>
        <p className="mb-2 text-[11px] text-muted">Só a equipe vê. Ficam no contato, entre conversas.</p>
        <Textarea rows={2} value={note} placeholder="Escreva uma nota…" onChange={e => setNote(e.target.value)} />
        <Button size="sm" className="mt-2" disabled={!note.trim()} loading={addNote.isPending} onClick={() => addNote.mutate()}>Adicionar nota</Button>
        <ul className="mt-3 space-y-2">
          {notes.data?.notes.map(n => (
            <li key={n.id} className="group rounded-lg bg-[color-mix(in_srgb,var(--warning)_10%,var(--surface))] px-3 py-2 text-[13px]">
              <p className="whitespace-pre-wrap break-words text-text">{n.body}</p>
              <p className="mt-1 flex items-center justify-between text-[11px] text-muted">
                <span>{n.author_name ?? '—'} · {fmtDateTime(n.created_at)}</span>
                {(n.author_user_id === me?.user.id || can('team.manage')) && <button onClick={() => delNote.mutate(n.id)} className="hidden text-muted hover:text-danger group-hover:block cursor-pointer" aria-label="Apagar nota"><Trash2 className="size-3.5" /></button>}
              </p>
            </li>
          ))}
        </ul>
      </section>

      <CrmSection contactId={c.contact.id} contactName={c.contact.name} />

      <section className="px-5 py-4">
        <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted">Atendimentos anteriores</h3>
        {history.data?.conversations.filter(h => h.id !== c.id).length ? (
          <ul className="space-y-1.5 text-[13px]">
            {history.data.conversations.filter(h => h.id !== c.id).map(h => (
              <li key={h.id} className="flex justify-between gap-2"><span className="truncate text-text">{h.lastMessagePreview ?? '—'}</span><span className="shrink-0 text-xs text-muted">{h.closedAt ? fmtDate(h.closedAt) : ''}</span></li>
            ))}
          </ul>
        ) : <p className="text-[13px] text-muted">Nenhum.</p>}
      </section>
    </aside>
    </>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-3"><dt className="text-muted">{label}</dt><dd className="truncate text-right text-text">{value}</dd></div>;
}
