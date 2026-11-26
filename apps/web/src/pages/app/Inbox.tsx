import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import {
  AlertCircle, ArrowLeft, Check, CheckCheck, Clock3, Download, FileText, MessageSquarePlus, Paperclip, Reply, RotateCw, Search,
  SendHorizontal, Smartphone, Smile, WifiOff, X,
} from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { fmtDate, fmtDateTime } from '../../lib/format';
import { useRealtime, useRealtimeEvent } from '../../lib/realtime';
import { Avatar, Badge, Button, EmptyState, Field, Input, Modal, Select, Spinner, Textarea, cx, useToast } from '../../components/ui';

// ------------------------------------------------------------------ tipos (iguais aos da API)
interface Contact { id: string; name: string; phone: string | null; avatarUrl: string | null; pushName: string | null }
interface Conversation {
  id: string; status: string; unreadCount: number; lastMessageAt: string | null; lastMessagePreview: string | null; lastMessageDirection: string | null;
  contact: Contact; connection: { id: string; name: string; status: string } | null;
}
interface Message {
  id: string; conversationId: string; direction: 'in' | 'out'; senderType: string; senderName: string | null; type: string; body: string | null;
  status: string; error: string | null; createdAt: string; waTimestamp: string | null; automated: boolean;
  media: { id: string; url: string; downloadUrl: string; mime: string; filename: string | null; size: number } | null;
  quoted: { id: string | null; preview: string | null } | null;
}
type ConvPage = { conversations: Conversation[]; nextBefore: string | null };
type MsgPage = { messages: Message[]; hasMore: boolean };

const msgTime = (m: Message) => m.waTimestamp ?? m.createdAt;
const timeOnly = (iso: string) => fmtDateTime(iso).split(' ').slice(1).join(' ');

// ------------------------------------------------------------------ página
export function InboxPage() {
  const { can } = useAuth();
  const qc = useQueryClient();
  const { connected, onReconnect } = useRealtime();
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [starting, setStarting] = useState(false);
  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 300); return () => clearTimeout(t); }, [search]);

  const listKey = ['conversations', debounced];
  const list = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<ConvPage>(`/api/conversations?limit=40${debounced ? `&q=${encodeURIComponent(debounced)}` : ''}${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: p => p.nextBefore,
  });
  const status = useQuery({ queryKey: ['wa-status'], queryFn: () => api.get<{ connections: { id: string; name: string; status: string }[] }>('/api/whatsapp/status') });
  useRealtimeEvent('whatsapp.status', () => void qc.invalidateQueries({ queryKey: ['wa-status'] }));
  useEffect(() => onReconnect(() => { void qc.invalidateQueries({ queryKey: ['conversations'] }); void qc.invalidateQueries({ queryKey: ['messages'] }); }), [onReconnect, qc]);

  // Conversa atualizada em tempo real: sobe para o topo da lista.
  useRealtimeEvent('conversation.updated', (conv: Conversation) => {
    if (debounced) { void qc.invalidateQueries({ queryKey: ['conversations'] }); return; }
    qc.setQueryData<InfiniteData<ConvPage>>(listKey, old => {
      if (!old) return old;
      const all = old.pages.flatMap(p => p.conversations).filter(c => c.id !== conv.id);
      const merged = conv.id === selected ? { ...conv, unreadCount: 0 } : conv;
      all.unshift(merged);
      all.sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''));
      return { ...old, pages: [{ ...old.pages[0], conversations: all }, ...old.pages.slice(1).map(p => ({ ...p, conversations: [] }))] };
    });
  });

  const conversations = useMemo(() => list.data?.pages.flatMap(p => p.conversations) ?? [], [list.data]);
  const current = conversations.find(c => c.id === selected) ?? null;
  const offline = status.data?.connections.filter(c => c.status !== 'connected') ?? [];
  const noNumbers = status.data && status.data.connections.length === 0;

  return (
    <div className="flex h-full flex-col">
      {(offline.length > 0 || !connected) && (
        <div className="flex items-center gap-2 border-b border-border bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-4 py-1.5 text-[13px] text-text">
          <WifiOff className="size-4 text-warning" />
          {!connected ? 'Reconectando ao servidor… as mensagens novas aparecem assim que voltar.' : `WhatsApp desconectado: ${offline.map(o => o.name).join(', ')}. As mensagens enviadas ficam na fila até reconectar.`}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {/* lista */}
        <section className={cx('flex w-full shrink-0 flex-col border-r border-border bg-surface md:w-80 lg:w-96', selected && 'hidden md:flex')}>
          <div className="flex items-center gap-2 border-b border-border p-3">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
              <Input className="h-9 pl-9" placeholder="Buscar nome, telefone ou mensagem" value={search} onChange={e => setSearch(e.target.value)} />
            </div>
            {can('conversations.reply') && <Button size="sm" variant="secondary" title="Nova conversa" onClick={() => setStarting(true)} disabled={!status.data?.connections.length}><MessageSquarePlus className="size-4" /></Button>}
          </div>
          <div className="flex-1 overflow-y-auto">
            {list.isLoading ? <div className="flex justify-center py-10"><Spinner /></div>
              : conversations.length === 0 ? (
                <EmptyState icon={<Smartphone className="size-5" />} title={debounced ? 'Nada encontrado' : 'Nenhuma conversa ainda'}
                  description={debounced ? undefined : noNumbers ? 'Conecte um número em Configurações → WhatsApp para começar a receber mensagens.' : 'As conversas aparecem aqui assim que os clientes escreverem.'} />
              ) : (
                <ul>
                  {conversations.map(c => (
                    <li key={c.id}>
                      <button onClick={() => setSelected(c.id)} className={cx('flex w-full items-center gap-3 border-b border-border/60 px-3 py-3 text-left transition hover:bg-surface-2 cursor-pointer', c.id === selected && 'bg-surface-2')}>
                        <ContactAvatar contact={c.contact} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className={cx('truncate text-sm text-text', c.unreadCount > 0 ? 'font-semibold' : 'font-medium')}>{c.contact.name}</span>
                            <span className={cx('shrink-0 text-[11px]', c.unreadCount > 0 ? 'text-primary' : 'text-muted')}>{c.lastMessageAt ? relShort(c.lastMessageAt) : ''}</span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] text-muted">{c.lastMessageDirection === 'out' && '↪ '}{c.lastMessagePreview ?? ''}</span>
                            {c.unreadCount > 0 && <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-fg">{c.unreadCount}</span>}
                          </div>
                          {(status.data?.connections.length ?? 0) > 1 && c.connection && <span className="mt-1 inline-block text-[10px] text-muted">{c.connection.name}</span>}
                        </div>
                      </button>
                    </li>
                  ))}
                  {list.hasNextPage && <li className="p-3 text-center"><Button size="sm" variant="ghost" loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>Carregar mais</Button></li>}
                </ul>
              )}
          </div>
        </section>

        {/* conversa */}
        <section className={cx('min-w-0 flex-1 flex-col bg-bg', selected ? 'flex' : 'hidden md:flex')}>
          {current ? <ChatPane key={current.id} conversation={current} onBack={() => setSelected(null)} /> : (
            <div className="flex flex-1 items-center justify-center p-6">
              <EmptyState icon={<MessageSquarePlus className="size-5" />} title="Selecione uma conversa" description="Atribuição, transferências, departamentos, notas internas e respostas rápidas chegam na Fase 4." />
            </div>
          )}
        </section>
      </div>
      {starting && <StartConversationModal connections={status.data?.connections ?? []} onClose={() => setStarting(false)} onStarted={id => { setStarting(false); setSearch(''); setSelected(id); void qc.invalidateQueries({ queryKey: ['conversations'] }); }} />}
    </div>
  );
}

function relShort(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return timeOnly(iso);
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'ontem';
  return fmtDate(iso).slice(0, 5);
}

function ContactAvatar({ contact, size = 40 }: { contact: Contact; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (contact.avatarUrl && !broken) return <img src={contact.avatarUrl} onError={() => setBroken(true)} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return <Avatar name={contact.name} size={size} />;
}

// ------------------------------------------------------------------ chat
function ChatPane({ conversation: c, onBack }: { conversation: Conversation; onBack: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const key = ['messages', c.id];
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [replyTo, setReplyTo] = useState<Message | null>(null);

  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<MsgPage>(`/api/conversations/${c.id}/messages?limit=50${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    // Páginas mais antigas: o cursor é a data da primeira mensagem da página mais antiga.
    getNextPageParam: p => (p.hasMore && p.messages[0] ? p.messages[0].createdAt : null),
  });
  const messages = useMemo(() => {
    const pages = q.data?.pages ?? [];
    const seen = new Set<string>();
    return [...pages].reverse().flatMap(p => p.messages).filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }, [q.data]);

  // Marca como lida ao abrir e quando chega mensagem nova com a conversa aberta.
  const markRead = useCallback(() => { void api.post(`/api/conversations/${c.id}/read`).catch(() => {}); }, [c.id]);
  useEffect(() => { if (c.unreadCount > 0) markRead(); }, [c.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const upsert = useCallback((m: Message) => {
    qc.setQueryData<InfiniteData<MsgPage>>(key, old => {
      if (!old) return old;
      const exists = old.pages.some(p => p.messages.some(x => x.id === m.id));
      if (exists) return { ...old, pages: old.pages.map(p => ({ ...p, messages: p.messages.map(x => (x.id === m.id ? { ...x, ...m } : x)) })) };
      const [first, ...rest] = old.pages;
      return { ...old, pages: [{ ...first, messages: [...first.messages, m] }, ...rest] };
    });
  }, [qc, c.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useRealtimeEvent('message.created', (m: Message) => {
    if (m.conversationId !== c.id) return;
    upsert(m);
    if (m.direction === 'in' && document.visibilityState === 'visible') markRead();
  });
  useRealtimeEvent('message.status', (s: { id: string; conversationId: string; status: string; error: string | null }) => {
    if (s.conversationId !== c.id) return;
    qc.setQueryData<InfiniteData<MsgPage>>(key, old => old && ({ ...old, pages: old.pages.map(p => ({ ...p, messages: p.messages.map(x => (x.id === s.id ? { ...x, status: s.status, error: s.error } : x)) })) }));
  });

  // Rolagem: vai para o fim ao abrir e quando chega mensagem (se a pessoa já estava no fim).
  const lastId = messages[messages.length - 1]?.id;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId, q.isLoading]);
  const prevHeight = useRef(0);
  useLayoutEffect(() => {
    // Mantém a posição ao carregar mensagens antigas no topo.
    const el = scroller.current;
    if (el && prevHeight.current && !stickToBottom.current) el.scrollTop += el.scrollHeight - prevHeight.current;
    prevHeight.current = 0;
  }, [q.data?.pages.length]);
  function onScroll() {
    const el = scroller.current!;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 120 && q.hasNextPage && !q.isFetchingNextPage) { prevHeight.current = el.scrollHeight; void q.fetchNextPage(); }
  }

  async function retry(m: Message) {
    try { await api.post(`/api/messages/${m.id}/retry`); } catch (e) { toast('error', errorMessage(e)); }
  }

  let lastDay = '';
  return (
    <>
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-surface px-3">
        <button onClick={onBack} className="rounded-md p-1.5 text-muted hover:bg-surface-2 md:hidden cursor-pointer" aria-label="Voltar"><ArrowLeft className="size-5" /></button>
        <ContactAvatar contact={c.contact} size={36} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-text">{c.contact.name}</p>
          <p className="truncate text-xs text-muted">{c.contact.phone ? `+${c.contact.phone}` : 'sem número'}{c.connection ? ` · via ${c.connection.name}` : ''}</p>
        </div>
      </header>
      <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        {q.isFetchingNextPage && <div className="flex justify-center pb-3"><Spinner className="size-4" /></div>}
        {q.isLoading ? <div className="flex justify-center py-10"><Spinner /></div> : (
          <div className="mx-auto flex max-w-3xl flex-col gap-1">
            {messages.map(m => {
              const day = fmtDate(msgTime(m));
              const sep = day !== lastDay ? (lastDay = day, <div key={`d-${m.id}`} className="my-3 flex justify-center"><span className="rounded-full bg-surface px-3 py-1 text-[11px] text-muted shadow-sm">{day}</span></div>) : null;
              return [sep, <Bubble key={m.id} m={m} onReply={can('conversations.reply') ? () => setReplyTo(m) : undefined} onRetry={() => void retry(m)} />];
            })}
          </div>
        )}
      </div>
      {can('conversations.reply') ? (
        <Composer conversation={c} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} onSent={m => { stickToBottom.current = true; setReplyTo(null); upsert(m); }} />
      ) : <p className="border-t border-border bg-surface p-3 text-center text-xs text-muted">Você pode ver, mas não responder conversas.</p>}
    </>
  );
}

const SENDER_LABEL: Record<string, string> = { phone: 'Celular', bot: 'Robô', system: 'Sistema' };

function StatusIcon({ status }: { status: string }) {
  if (status === 'queued' || status === 'sending') return <Clock3 className="size-3.5" aria-label="Na fila" />;
  if (status === 'sent') return <Check className="size-3.5" aria-label="Enviada" />;
  if (status === 'delivered') return <CheckCheck className="size-3.5" aria-label="Entregue" />;
  if (status === 'read') return <CheckCheck className="size-3.5 text-sky-400" aria-label="Lida" />;
  if (status === 'failed') return <AlertCircle className="size-3.5 text-danger" aria-label="Falhou" />;
  return null;
}

function Bubble({ m, onReply, onRetry }: { m: Message; onReply?: () => void; onRetry: () => void }) {
  const out = m.direction === 'out';
  const label = out ? (m.senderType === 'agent' ? m.senderName : SENDER_LABEL[m.senderType]) : null;
  return (
    <div className={cx('group flex items-end gap-1', out ? 'justify-end' : 'justify-start')}>
      {out && onReply && <button onClick={onReply} className="mb-2 hidden rounded p-1 text-muted hover:text-text group-hover:block cursor-pointer" aria-label="Responder"><Reply className="size-4" /></button>}
      <div className={cx('max-w-[85%] rounded-2xl px-3 py-2 text-sm shadow-sm sm:max-w-[70%]',
        out ? 'rounded-br-md bg-[color-mix(in_srgb,var(--primary)_16%,var(--surface))] text-text' : 'rounded-bl-md bg-surface text-text')}>
        {label && <p className="mb-0.5 text-[11px] font-semibold text-primary">{label}{m.automated ? ' (automático)' : ''}</p>}
        {m.quoted?.preview && <div className="mb-1.5 rounded-md border-l-2 border-primary bg-black/5 px-2 py-1 text-xs text-muted dark:bg-white/5">{m.quoted.preview}</div>}
        <MediaView m={m} />
        {m.body && <p className="whitespace-pre-wrap break-words">{formatWa(m.body)}</p>}
        <div className="mt-0.5 flex items-center justify-end gap-1 text-[10.5px] text-muted">
          <span>{timeOnly(msgTime(m))}</span>
          {out && m.senderType !== 'phone' && <StatusIcon status={m.status} />}
        </div>
        {m.status === 'failed' && (
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-danger">
            <span>{m.error ?? 'Não enviada'}</span>
            {m.senderType === 'agent' && <button onClick={onRetry} className="inline-flex items-center gap-1 font-medium underline cursor-pointer"><RotateCw className="size-3" />Reenviar</button>}
          </div>
        )}
      </div>
      {!out && onReply && <button onClick={onReply} className="mb-2 hidden rounded p-1 text-muted hover:text-text group-hover:block cursor-pointer" aria-label="Responder"><Reply className="size-4" /></button>}
    </div>
  );
}

// Formatação do WhatsApp: *negrito*, _itálico_, ~riscado~ (sem HTML: React escapa tudo).
function formatWa(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|https?:\/\/[^\s]+)/g;
  let last = 0;
  let k = 0;
  for (const match of text.matchAll(re)) {
    const t = match[0];
    if (match.index! > last) parts.push(text.slice(last, match.index));
    if (t.startsWith('http')) parts.push(<a key={k++} href={t} target="_blank" rel="noopener noreferrer nofollow" className="text-primary underline break-all">{t}</a>);
    else if (t[0] === '*') parts.push(<strong key={k++}>{t.slice(1, -1)}</strong>);
    else if (t[0] === '_') parts.push(<em key={k++}>{t.slice(1, -1)}</em>);
    else parts.push(<s key={k++}>{t.slice(1, -1)}</s>);
    last = match.index! + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function fmtSize(n: number) { return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }

function MediaView({ m }: { m: Message }) {
  const [open, setOpen] = useState(false);
  if (!m.media) return null;
  const { url, downloadUrl, filename, size } = m.media;
  if (m.type === 'image' || m.type === 'sticker') {
    return (
      <>
        <button onClick={() => setOpen(true)} className="mb-1 block cursor-zoom-in"><img src={url} alt={filename ?? 'Imagem'} loading="lazy" className={cx('rounded-lg object-cover', m.type === 'sticker' ? 'size-32 object-contain' : 'max-h-72 w-full max-w-xs')} /></button>
        {open && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4" onClick={() => setOpen(false)}><img src={url} alt="" className="max-h-full max-w-full rounded" /><button className="absolute right-4 top-4 text-white cursor-pointer" aria-label="Fechar"><X className="size-6" /></button></div>}
      </>
    );
  }
  if (m.type === 'video') return <video src={url} controls preload="metadata" className="mb-1 max-h-72 w-full max-w-xs rounded-lg" />;
  if (m.type === 'audio') return <audio src={url} controls preload="metadata" className="mb-1 w-64 max-w-full" />;
  return (
    <a href={downloadUrl} className="mb-1 flex items-center gap-2 rounded-lg bg-black/5 px-3 py-2 hover:bg-black/10 dark:bg-white/5 dark:hover:bg-white/10" download>
      <FileText className="size-6 shrink-0 text-muted" />
      <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-medium text-text">{filename ?? 'Documento'}</span><span className="text-[11px] text-muted">{fmtSize(size)}</span></span>
      <Download className="size-4 text-muted" />
    </a>
  );
}

// ------------------------------------------------------------------ campo de mensagem
const EMOJIS = ['😀', '😂', '😊', '😍', '🙏', '👍', '👏', '🙌', '🎉', '❤️', '🔥', '✅', '⚠️', '📌', '📞', '💬', '🕐', '📦', '💰', '🛒', '😉', '🤝', '😢', '😅'];

function Composer({ conversation, replyTo, onCancelReply, onSent }: { conversation: Conversation; replyTo: Message | null; onCancelReply: () => void; onSent: (m: Message) => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ta.current?.focus(); }, [conversation.id, replyTo]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  function pick(f: File | undefined | null) {
    if (!f) return;
    if (f.size > 16 * 1024 * 1024) { toast('error', 'O arquivo pode ter no máximo 16 MB.'); return; }
    setFile(f);
  }

  async function send() {
    if (sending || (!text.trim() && !file)) return;
    setSending(true);
    try {
      let m: Message;
      if (file) {
        const form = new FormData();
        form.append('caption', text.trim());
        form.append('file', file, file.name);
        m = await api.upload<Message>(`/api/conversations/${conversation.id}/media`, form);
      } else {
        m = await api.post<Message>(`/api/conversations/${conversation.id}/messages`, { text: text.trim(), quotedMessageId: replyTo?.id });
      }
      setText(''); setFile(null);
      onSent(m);
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="shrink-0 border-t border-border bg-surface p-2 sm:p-3"
      onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); pick(e.dataTransfer.files[0]); }}>
      {replyTo && (
        <div className="mb-2 flex items-center gap-2 rounded-lg border-l-2 border-primary bg-surface-2 px-3 py-1.5 text-xs text-muted">
          <Reply className="size-3.5 shrink-0" /><span className="flex-1 truncate">{replyTo.body ?? replyTo.type}</span>
          <button onClick={onCancelReply} className="cursor-pointer" aria-label="Cancelar resposta"><X className="size-3.5" /></button>
        </div>
      )}
      {file && (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-sm">
          <Paperclip className="size-4 text-muted" /><span className="flex-1 truncate text-text">{file.name}</span><span className="text-xs text-muted">{fmtSize(file.size)}</span>
          <button onClick={() => setFile(null)} className="cursor-pointer text-muted" aria-label="Remover anexo"><X className="size-4" /></button>
        </div>
      )}
      {emoji && (
        <div className="mb-2 flex flex-wrap gap-1 rounded-lg border border-border bg-surface p-2">
          {EMOJIS.map(e => <button key={e} onClick={() => { setText(t => t + e); ta.current?.focus(); }} className="rounded p-1 text-lg hover:bg-surface-2 cursor-pointer">{e}</button>)}
        </div>
      )}
      <div className="flex items-end gap-1.5">
        <input ref={fileRef} type="file" className="hidden" onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }} />
        <button onClick={() => setEmoji(v => !v)} className="mb-1 rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label="Emojis"><Smile className="size-5" /></button>
        <button onClick={() => fileRef.current?.click()} className="mb-1 rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label="Anexar arquivo"><Paperclip className="size-5" /></button>
        <Textarea ref={ta} rows={1} value={text} placeholder={file ? 'Legenda (opcional)' : 'Escreva uma mensagem'} className="min-h-10 flex-1 resize-none py-2.5"
          onChange={e => setText(e.target.value)}
          onPaste={e => { const f = [...e.clipboardData.files][0]; if (f) { e.preventDefault(); pick(f); } }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
        <Button className="mb-0.5 size-10 px-0" loading={sending} disabled={!text.trim() && !file} onClick={() => void send()} aria-label="Enviar"><SendHorizontal className="size-4" /></Button>
      </div>
      <p className="mt-1 hidden text-[11px] text-muted sm:block">Enter envia · Shift+Enter quebra linha · arraste ou cole arquivos · *negrito* _itálico_</p>
    </div>
  );
}

// ------------------------------------------------------------------ nova conversa
function StartConversationModal({ connections, onClose, onStarted }: { connections: { id: string; name: string; status: string }[]; onClose: () => void; onStarted: (id: string) => void }) {
  const toast = useToast();
  const [connectionId, setConnectionId] = useState(connections.find(c => c.status === 'connected')?.id ?? connections[0]?.id ?? '');
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  async function start() {
    setLoading(true);
    try {
      const r = await api.post<{ conversationId: string }>('/api/conversations/start', { connectionId, phone, text, name: name || undefined });
      onStarted(r.conversationId);
    } catch (e) { toast('error', errorMessage(e)); } finally { setLoading(false); }
  }
  return (
    <Modal open onClose={onClose} title="Nova conversa" description="Envia a primeira mensagem para um número."
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={loading} disabled={!phone || !text.trim() || !connectionId} onClick={() => void start()}>Enviar</Button></>}>
      <div className="space-y-4">
        {connections.length > 1 && <Field label="Enviar pelo número">{id => <Select id={id} value={connectionId} onChange={e => setConnectionId(e.target.value)}>{connections.map(c => <option key={c.id} value={c.id}>{c.name}{c.status !== 'connected' ? ' (desconectado)' : ''}</option>)}</Select>}</Field>}
        <Field label="Telefone" hint="DDD + número. Números de fora do Brasil: com o código do país.">{id => <Input id={id} inputMode="tel" placeholder="11 91234-5678" value={phone} onChange={e => setPhone(e.target.value)} />}</Field>
        <Field label="Nome (opcional)">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
        <Field label="Mensagem">{id => <Textarea id={id} rows={3} value={text} onChange={e => setText(e.target.value)} />}</Field>
        <p className="text-xs text-muted"><Badge tone="warning">Atenção</Badge> Mensagens para quem nunca falou com o número aumentam o risco de restrição pelo WhatsApp.</p>
      </div>
    </Modal>
  );
}
