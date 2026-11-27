import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Hash, MessageCircle, MessagesSquare, Pencil, Plus, Send, Trash2, Users, X } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useRealtimeEvent } from '../lib/realtime';
import { Avatar, Button, Checkbox, Field, Input, Modal, cx, useToast } from './ui';

interface Channel { id: string; kind: 'general' | 'group' | 'direct'; name: string; otherUserId: string | null; members: string | null; unread: number; lastMessage: string | null; lastMessageAt: string | null }
export interface TeamMessage { id: number; channelId: string; userId: string | null; userName: string; body: string | null; deleted: boolean; edited: boolean; createdAt: string; conversation: { id: string; contactName: string | null } | null }

const hm = (s: string) => new Date(s).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const day = (s: string) => new Date(s).toLocaleDateString('pt-BR');

/** Botão do topo com o total de não lidas; abre o painel do chat da equipe. */
export function TeamChatButton() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const unread = useQuery({ queryKey: ['teamchat-unread'], queryFn: () => api.get<{ unread: number }>('/api/team-chat/unread'), refetchInterval: 60_000 });
  useRealtimeEvent('teamchat.message', () => { void qc.invalidateQueries({ queryKey: ['teamchat-unread'] }); void qc.invalidateQueries({ queryKey: ['teamchat-channels'] }); });
  useRealtimeEvent('teamchat.channels', () => void qc.invalidateQueries({ queryKey: ['teamchat-channels'] }));
  const n = unread.data?.unread ?? 0;
  return (
    <>
      <button onClick={() => setOpen(true)} className="relative rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label={`Chat da equipe${n ? ` (${n} não lidas)` : ''}`} title="Chat da equipe">
        <MessageCircle className="size-5" />
        {n > 0 && <span className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-bold text-white">{n > 99 ? '99+' : n}</span>}
      </button>
      {open && <TeamChatPanel onClose={() => setOpen(false)} />}
    </>
  );
}

function TeamChatPanel({ onClose }: { onClose: () => void }) {
  const [channel, setChannel] = useState<Channel | null>(null);
  const [newChat, setNewChat] = useState<'direct' | 'group' | null>(null);
  const channels = useQuery({ queryKey: ['teamchat-channels'], queryFn: () => api.get<{ channels: Channel[] }>('/api/team-chat/channels') });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onClick={onClose}>
      <aside className="flex h-full w-full max-w-md flex-col border-l border-border bg-surface shadow-xl" onClick={e => e.stopPropagation()} role="dialog" aria-label="Chat da equipe">
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
          {channel ? (
            <>
              <button onClick={() => setChannel(null)} className="rounded p-1 text-muted hover:bg-surface-2 cursor-pointer" aria-label="Voltar"><ArrowLeft className="size-4" /></button>
              <p className="min-w-0 flex-1 truncate font-semibold text-text">{channel.kind === 'general' ? '# Geral' : channel.name}</p>
            </>
          ) : <p className="flex-1 font-semibold text-text">Chat da equipe</p>}
          <button onClick={onClose} className="rounded p-1 text-muted hover:bg-surface-2 cursor-pointer" aria-label="Fechar"><X className="size-4" /></button>
        </div>
        {channel ? <ChannelView channel={channel} /> : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex gap-2 border-b border-border p-3">
              <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => setNewChat('direct')}>Conversa</Button>
              <Button size="sm" variant="secondary" icon={<Users className="size-4" />} onClick={() => setNewChat('group')}>Grupo</Button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {channels.data?.channels.map(c => (
                <button key={c.id} onClick={() => setChannel(c)} className="flex w-full items-center gap-3 border-b border-border px-3 py-2.5 text-left hover:bg-surface-2 cursor-pointer">
                  {c.kind === 'general' ? <span className="flex size-8 items-center justify-center rounded-full bg-surface-2"><Hash className="size-4 text-muted" /></span>
                    : c.kind === 'group' ? <span className="flex size-8 items-center justify-center rounded-full bg-surface-2"><Users className="size-4 text-muted" /></span>
                      : <Avatar name={c.name} />}
                  <div className="min-w-0 flex-1">
                    <p className={cx('truncate text-sm', c.unread ? 'font-semibold text-text' : 'text-text')}>{c.kind === 'general' ? 'Geral' : c.name}</p>
                    <p className="truncate text-[12px] text-muted">{c.lastMessage ?? (c.kind === 'group' ? c.members : 'Sem mensagens')}</p>
                  </div>
                  {c.unread > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-bold text-white">{c.unread}</span>}
                </button>
              ))}
            </div>
          </div>
        )}
      </aside>
      {newChat && <NewChatModal kind={newChat} onClose={() => setNewChat(null)} onOpen={c => { setNewChat(null); setChannel(c); }} />}
    </div>
  );
}

function ChannelView({ channel }: { channel: Channel }) {
  const { me } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const [items, setItems] = useState<TeamMessage[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [text, setText] = useState('');
  const [editing, setEditing] = useState<TeamMessage | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const markRead = () => api.post(`/api/team-chat/channels/${channel.id}/read`).then(() => {
    void qc.invalidateQueries({ queryKey: ['teamchat-unread'] }); void qc.invalidateQueries({ queryKey: ['teamchat-channels'] });
  }).catch(() => {});
  useEffect(() => {
    let alive = true;
    api.get<{ messages: TeamMessage[]; hasMore: boolean }>(`/api/team-chat/channels/${channel.id}/messages`).then(r => {
      if (!alive) return;
      setItems(r.messages); setHasMore(r.hasMore);
      setTimeout(() => bottom.current?.scrollIntoView(), 0);
      void markRead();
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);
  useRealtimeEvent('teamchat.message', (m: TeamMessage) => {
    if (m.channelId !== channel.id) return;
    setItems(list => (list.some(x => x.id === m.id) ? list : [...list, m]));
    setTimeout(() => bottom.current?.scrollIntoView({ behavior: 'smooth' }), 0);
    void markRead();
  });
  useRealtimeEvent('teamchat.updated', (m: TeamMessage) => { if (m.channelId === channel.id) setItems(list => list.map(x => (x.id === m.id ? m : x))); });
  async function older() {
    const r = await api.get<{ messages: TeamMessage[]; hasMore: boolean }>(`/api/team-chat/channels/${channel.id}/messages?before=${items[0]?.id ?? ''}`);
    setItems(list => [...r.messages, ...list]); setHasMore(r.hasMore);
  }
  const send = useMutation({
    mutationFn: () => (editing ? api.patch<TeamMessage>(`/api/team-chat/messages/${editing.id}`, { body: text }) : api.post<TeamMessage>(`/api/team-chat/channels/${channel.id}/messages`, { body: text })),
    onSuccess: m => {
      setItems(list => (list.some(x => x.id === m.id) ? list.map(x => (x.id === m.id ? m : x)) : [...list, m]));
      setText(''); setEditing(null);
      setTimeout(() => bottom.current?.scrollIntoView({ behavior: 'smooth' }), 0);
    },
    onError: e => toast('error', errorMessage(e)),
  });
  const del = useMutation({ mutationFn: (m: TeamMessage) => api.del(`/api/team-chat/messages/${m.id}`), onError: e => toast('error', errorMessage(e)) });
  let lastDay = '';
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {hasMore && <button className="w-full text-center text-[12px] text-primary cursor-pointer" onClick={() => void older()}>Carregar anteriores</button>}
        {items.length === 0 && <p className="pt-16 text-center text-sm text-muted">Nenhuma mensagem ainda.</p>}
        {items.map(m => {
          const mine = m.userId === me?.user.id;
          const d = day(m.createdAt);
          const sep = d !== lastDay ? (lastDay = d) : null;
          return (
            <div key={m.id}>
              {sep && <p className="my-2 text-center text-[11px] text-muted">{sep}</p>}
              <div className={cx('group flex flex-col', mine ? 'items-end' : 'items-start')}>
                {!mine && <span className="mb-0.5 text-[11px] text-muted">{m.userName}</span>}
                <div className={cx('max-w-[85%] rounded-lg px-3 py-1.5 text-sm', mine ? 'bg-primary text-white' : 'bg-surface-2 text-text', m.deleted && 'italic opacity-60')}>
                  <p className="whitespace-pre-wrap break-words">{m.deleted ? 'Mensagem apagada' : m.body}</p>
                  {m.conversation && !m.deleted && (
                    <Link to={`/atendimento?c=${m.conversation.id}`} className={cx('mt-1 flex items-center gap-1 rounded px-1.5 py-0.5 text-[12px] underline', mine ? 'bg-white/15' : 'bg-surface')}>
                      <MessagesSquare className="size-3" />Conversa com {m.conversation.contactName ?? 'cliente'}
                    </Link>
                  )}
                  <p className={cx('mt-0.5 text-right text-[10px]', mine ? 'text-white/70' : 'text-muted')}>{m.edited && !m.deleted ? 'editada · ' : ''}{hm(m.createdAt)}</p>
                </div>
                {mine && !m.deleted && (
                  <div className="mt-0.5 hidden gap-1 group-hover:flex">
                    <button className="text-muted hover:text-text cursor-pointer" onClick={() => { setEditing(m); setText(m.body ?? ''); }} aria-label="Editar"><Pencil className="size-3" /></button>
                    <button className="text-muted hover:text-danger cursor-pointer" onClick={() => del.mutate(m)} aria-label="Apagar"><Trash2 className="size-3" /></button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottom} />
      </div>
      <form className="flex gap-2 border-t border-border p-3" onSubmit={e => { e.preventDefault(); if (text.trim()) send.mutate(); }}>
        {editing && <button type="button" className="text-[12px] text-muted cursor-pointer" onClick={() => { setEditing(null); setText(''); }}>cancelar</button>}
        <Input value={text} onChange={e => setText(e.target.value)} placeholder={editing ? 'Editar mensagem' : 'Mensagem para a equipe'} autoFocus />
        <Button type="submit" loading={send.isPending} disabled={!text.trim()} aria-label="Enviar"><Send className="size-4" /></Button>
      </form>
    </div>
  );
}

function NewChatModal({ kind, onClose, onOpen }: { kind: 'direct' | 'group'; onClose: () => void; onOpen: (c: Channel) => void }) {
  const { me } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const people = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: { id: string; name: string; online?: boolean }[] }>('/api/agents') });
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const others = (people.data?.agents ?? []).filter(a => a.id !== me?.user.id);
  async function openDirect(id: string, label: string) {
    try {
      const r = await api.post<{ id: string }>('/api/team-chat/direct', { userId: id });
      void qc.invalidateQueries({ queryKey: ['teamchat-channels'] });
      onOpen({ id: r.id, kind: 'direct', name: label, otherUserId: id, members: null, unread: 0, lastMessage: null, lastMessageAt: null });
    } catch (e) { toast('error', errorMessage(e)); }
  }
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>('/api/team-chat/groups', { name, userIds: picked }),
    onSuccess: r => { void qc.invalidateQueries({ queryKey: ['teamchat-channels'] }); onOpen({ id: r.id, kind: 'group', name, otherUserId: null, members: null, unread: 0, lastMessage: null, lastMessageAt: null }); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={kind === 'direct' ? 'Conversar com' : 'Novo grupo'}
      footer={kind === 'group' ? <><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={create.isPending} disabled={name.trim().length < 2 || !picked.length} onClick={() => create.mutate()}>Criar grupo</Button></> : undefined}>
      {kind === 'group' && <Field label="Nome do grupo" className="mb-3">{i => <Input id={i} value={name} onChange={e => setName(e.target.value)} placeholder="Ex.: Gerência" />}</Field>}
      <div className="max-h-80 space-y-1 overflow-y-auto">
        {others.length === 0 && <p className="text-sm text-muted">Nenhum outro funcionário ainda.</p>}
        {others.map(a => kind === 'direct' ? (
          <button key={a.id} onClick={() => void openDirect(a.id, a.name)} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-surface-2 cursor-pointer">
            <Avatar name={a.name} /><span className="flex-1 text-sm">{a.name}</span>{a.online && <span className="size-2 rounded-full bg-success" title="online" />}
          </button>
        ) : (
          <Checkbox key={a.id} checked={picked.includes(a.id)} label={a.name} onChange={v => setPicked(v ? [...picked, a.id] : picked.filter(x => x !== a.id))} />
        ))}
      </div>
    </Modal>
  );
}

/** Manda um link da conversa (com um recado) para um canal do chat da equipe. */
export function ShareConversationModal({ conversationId, contactName, onClose }: { conversationId: string; contactName: string; onClose: () => void }) {
  const toast = useToast();
  const channels = useQuery({ queryKey: ['teamchat-channels'], queryFn: () => api.get<{ channels: Channel[] }>('/api/team-chat/channels') });
  const [channelId, setChannelId] = useState('');
  const [body, setBody] = useState(`Podem dar uma olhada na conversa com ${contactName}?`);
  const send = useMutation({
    mutationFn: () => api.post(`/api/team-chat/channels/${channelId || channels.data!.channels[0].id}/messages`, { body, conversationId }),
    onSuccess: () => { toast('success', 'Enviado para a equipe.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Compartilhar com a equipe" description="Só a equipe vê. Quem não tiver acesso à conversa vê o recado, mas não abre a conversa."
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={send.isPending} disabled={!body.trim() || !channels.data?.channels.length} onClick={() => send.mutate()}>Enviar</Button></>}>
      <Field label="Para" className="mb-3">{i => (
        <select id={i} className="h-10 w-full rounded-lg border border-border bg-surface px-3 text-sm" value={channelId} onChange={e => setChannelId(e.target.value)}>
          {channels.data?.channels.map(c => <option key={c.id} value={c.id}>{c.kind === 'general' ? '# Geral' : c.name}</option>)}
        </select>
      )}</Field>
      <Field label="Recado">{i => <Input id={i} value={body} onChange={e => setBody(e.target.value)} />}</Field>
    </Modal>
  );
}
