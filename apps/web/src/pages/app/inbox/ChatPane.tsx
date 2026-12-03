import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import {
  AlertCircle, ArrowLeft, Bot as BotIcon, Check, CheckCheck, CheckCircle2, ChevronDown, Clock3, Download, FileText, Flag, Lock, PanelRightClose,
  PanelRightOpen, PauseCircle, Reply, RotateCw, Undo2, UserCheck, UserMinus, Users, X,
  CalendarClock, MessageCircle,
} from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { fmtDate } from '../../../lib/format';
import { useRealtimeEvent } from '../../../lib/realtime';
import { Badge, Button, ConfirmDialog, Spinner, cx, useToast } from '../../../components/ui';
import { HANDLER_LABEL, type Conversation, type ConvEvent, type Message, type MsgPage } from './types';
import { ContactAvatar, eventText, fmtSize, formatWa, timeOnly } from './util';
import { Composer } from './Composer';
import { SidePanel } from './SidePanel';
import { TransferModal } from './StartConversation';
import { BotModal } from './BotModal';
import { ShareConversationModal } from '../../../components/TeamChat';
import { ScheduleModal } from '../campaigns/SchedulesPage';

const msgTime = (m: Message) => m.waTimestamp ?? m.createdAt;

export function ChatPane({ conversation: c, onBack, onChanged }: { conversation: Conversation; onBack: () => void; onChanged: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { can, me } = useAuth();
  const key = ['messages', c.id];
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [menu, setMenu] = useState(false);
  const [side, setSide] = useState(() => { try { return localStorage.getItem('inbox-side') !== '0'; } catch { return true; } });
  const [busy, setBusy] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [botModal, setBotModal] = useState(false);
  const [shareModal, setShareModal] = useState(false);
  const [scheduleModal, setScheduleModal] = useState(false);

  const q = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<MsgPage>(`/api/conversations/${c.id}/messages?limit=50${pageParam ? `&before=${encodeURIComponent(pageParam)}` : ''}`),
    getNextPageParam: p => (p.hasMore && p.messages[0] ? p.messages[0].createdAt : null),
  });
  const events = useQuery({ queryKey: ['conv-events', c.id], queryFn: () => api.get<{ events: ConvEvent[] }>(`/api/conversations/${c.id}/events`) });
  const messages = useMemo(() => {
    const seen = new Set<string>();
    return [...(q.data?.pages ?? [])].reverse().flatMap(p => p.messages).filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }, [q.data]);

  // Linha do tempo: mensagens + eventos (assumiu, transferiu...) a partir da mensagem mais antiga carregada.
  const timeline = useMemo(() => {
    const oldest = messages[0] ? new Date(msgTime(messages[0])).getTime() : 0;
    const items: ({ kind: 'm'; at: number; m: Message } | { kind: 'e'; at: number; e: ConvEvent })[] = messages.map(m => ({ kind: 'm' as const, at: new Date(msgTime(m)).getTime(), m }));
    for (const e of events.data?.events ?? []) {
      const at = new Date(e.created_at).getTime();
      if (e.type !== 'note_added' && (at >= oldest || !q.hasNextPage)) items.push({ kind: 'e', at, e });
    }
    // Mesmo instante (mesma transação): o evento vem antes da mensagem (ex.: "assumiu" antes da resposta).
    return items.sort((a, b) => a.at - b.at || (a.kind === b.kind ? 0 : a.kind === 'e' ? -1 : 1));
  }, [messages, events.data, q.hasNextPage]);

  const markRead = useCallback(() => { void api.post(`/api/conversations/${c.id}/read`).catch(() => {}); }, [c.id]);
  useEffect(() => { if (c.unreadCount > 0) markRead(); }, [c.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const upsert = useCallback((m: Message) => {
    qc.setQueryData<InfiniteData<MsgPage>>(key, old => {
      if (!old) return old;
      if (old.pages.some(p => p.messages.some(x => x.id === m.id))) return { ...old, pages: old.pages.map(p => ({ ...p, messages: p.messages.map(x => (x.id === m.id ? { ...x, ...m } : x)) })) };
      const [first, ...rest] = old.pages;
      return { ...old, pages: [{ ...first, messages: [...first.messages, m] }, ...rest] };
    });
  }, [qc, c.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // "digitando…" do cliente: pede ao WhatsApp para avisar e some sozinho depois de alguns segundos sem sinal.
  const [typing, setTyping] = useState<'typing' | 'recording' | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setTyping(null);
    if (c.status === 'open') void api.post(`/api/conversations/${c.id}/typing`, { state: 'subscribe' }).catch(() => {});
  }, [c.id, c.status]);
  useRealtimeEvent('conversation.typing', (t: { conversationId: string; typing: boolean; recording: boolean }) => {
    if (t.conversationId !== c.id) return;
    if (typingTimer.current) clearTimeout(typingTimer.current);
    setTyping(t.typing ? (t.recording ? 'recording' : 'typing') : null);
    if (t.typing) typingTimer.current = setTimeout(() => setTyping(null), 8000);
  });

  useRealtimeEvent('message.created', (m: Message) => {
    if (m.conversationId !== c.id) return;
    if (m.direction === 'in') setTyping(null);
    upsert(m);
    if (m.direction === 'in' && document.visibilityState === 'visible') markRead();
  });
  useRealtimeEvent('message.status', (s: { id: string; conversationId: string; status: string; error: string | null }) => {
    if (s.conversationId !== c.id) return;
    qc.setQueryData<InfiniteData<MsgPage>>(key, old => old && ({ ...old, pages: old.pages.map(p => ({ ...p, messages: p.messages.map(x => (x.id === s.id ? { ...x, status: s.status, error: s.error } : x)) })) }));
  });
  useRealtimeEvent('conversation.updated', (u: Conversation) => {
    if (u.id === c.id) { void qc.invalidateQueries({ queryKey: ['conv-events', c.id] }); void qc.invalidateQueries({ queryKey: ['conversation', c.id] }); }
  });

  const lastId = timeline[timeline.length - 1]?.kind === 'm' ? (timeline[timeline.length - 1] as any).m.id : timeline.length;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [lastId, q.isLoading]);
  const prevHeight = useRef(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && prevHeight.current && !stickToBottom.current) el.scrollTop += el.scrollHeight - prevHeight.current;
    prevHeight.current = 0;
  }, [q.data?.pages.length]);
  function onScroll() {
    const el = scroller.current!;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (el.scrollTop < 120 && q.hasNextPage && !q.isFetchingNextPage) { prevHeight.current = el.scrollHeight; void q.fetchNextPage(); }
  }

  async function action(path: string, body?: object, method: 'post' | 'patch' = 'post', ok?: string) {
    setBusy(true);
    setMenu(false);
    try {
      const updated = method === 'patch' ? await api.patch<Conversation>(`/api/conversations/${c.id}`, body) : await api.post<Conversation>(`/api/conversations/${c.id}/${path}`, body);
      qc.setQueryData(['conversation', c.id], updated);
      void qc.invalidateQueries({ queryKey: ['conv-events', c.id] });
      onChanged();
      if (ok) toast('success', ok);
    } catch (e) { toast('error', errorMessage(e)); } finally { setBusy(false); }
  }

  const mine = c.assignedUser?.id === me?.user.id;
  const open = c.status === 'open';
  const handler = HANDLER_LABEL[c.handler];
  const canReply = can('conversations.reply');
  let lastDay = '';

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border bg-surface px-3 py-2">
          <button onClick={onBack} className="rounded-md p-1.5 text-muted hover:bg-surface-2 md:hidden cursor-pointer" aria-label="Voltar"><ArrowLeft className="size-5" /></button>
          <ContactAvatar contact={c.contact} size={36} />
          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-1.5 truncate text-sm font-semibold text-text">
              {c.priority && <Flag className="size-3.5 fill-danger text-danger" />}{c.isPrivate && <Lock className="size-3.5 text-muted" />}{c.contact.name}
            </p>
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted">
              {open ? <Badge tone={handler.tone}>{c.handler === 'human' && c.assignedUser ? `Com ${mine ? 'você' : c.assignedUser.name}` : c.handler === 'bot' && c.aiAgent ? `IA: ${c.aiAgent.name}` : handler.label}</Badge> : <Badge>Finalizada</Badge>}
              {c.onHold && <Badge><PauseCircle className="size-3" />em espera</Badge>}
              {c.department && <span>{c.department.name}</span>}
              {typing ? <span className="font-medium text-success">{typing === 'recording' ? 'gravando áudio…' : 'digitando…'}</span>
                : <span className="hidden sm:inline">{c.contact.phone ? `+${c.contact.phone}` : ''}{c.connection ? ` · via ${c.connection.name}` : ''}</span>}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {open && canReply && !c.assignedUser && <Button size="sm" icon={<UserCheck className="size-4" />} loading={busy} onClick={() => void action('assign', {}, 'post', 'Você assumiu o atendimento.')}>Atender</Button>}
            {open && canReply && c.assignedUser && !mine && can('conversations.transfer') && <Button size="sm" variant="secondary" icon={<UserCheck className="size-4" />} loading={busy} onClick={() => void action('assign', {}, 'post', 'Você assumiu o atendimento.')}>Assumir</Button>}
            {open && can('conversations.transfer') && <Button size="sm" variant="secondary" icon={<Users className="size-4" />} onClick={() => setTransferring(true)}>Transferir</Button>}
            {open && can('conversations.close') && (mine || !c.assignedUser || can('conversations.transfer')) && <Button size="sm" variant="secondary" icon={<CheckCircle2 className="size-4" />} onClick={() => setConfirmClose(true)}>Finalizar</Button>}
            {!open && canReply && <Button size="sm" icon={<Undo2 className="size-4" />} loading={busy} onClick={() => void action('reopen', {}, 'post', 'Conversa reaberta.')}>Reabrir</Button>}
            {open && canReply && (
              <div className="relative">
                <Button size="sm" variant="ghost" onClick={() => setMenu(m => !m)} aria-label="Mais ações"><ChevronDown className="size-4" /></Button>
                {menu && (
                  <div className="animate-in absolute right-0 z-30 mt-1 w-56 rounded-xl border border-border bg-surface p-1 shadow-xl" onMouseLeave={() => setMenu(false)}>
                    <MenuItem icon={<Flag className="size-4" />} onClick={() => void action('', { priority: !c.priority }, 'patch')}>{c.priority ? 'Tirar prioridade' : 'Marcar como prioritária'}</MenuItem>
                    <MenuItem icon={<PauseCircle className="size-4" />} onClick={() => void action('', { onHold: !c.onHold }, 'patch')}>{c.onHold ? 'Tirar da espera' : 'Colocar em espera'}</MenuItem>
                    {(mine || can('team.manage')) && c.assignedUser && <MenuItem icon={<Lock className="size-4" />} onClick={() => void action('', { isPrivate: !c.isPrivate }, 'patch')}>{c.isPrivate ? 'Liberar para a equipe' : 'Privar conversa'}</MenuItem>}
                    {c.handler !== 'bot' && (!c.assignedUser || mine || can('conversations.transfer')) && <MenuItem icon={<BotIcon className="size-4" />} onClick={() => { setMenu(false); setBotModal(true); }}>Devolver ao robô</MenuItem>}
                    {c.contact.phone && <MenuItem icon={<CalendarClock className="size-4" />} onClick={() => { setMenu(false); setScheduleModal(true); }}>Agendar mensagem</MenuItem>}
                    <MenuItem icon={<MessageCircle className="size-4" />} onClick={() => { setMenu(false); setShareModal(true); }}>Compartilhar com a equipe</MenuItem>
                    {c.assignedUser && (mine || can('conversations.transfer')) && <MenuItem icon={<UserMinus className="size-4" />} onClick={() => void action('unassign', {}, 'post', 'Conversa liberada para a fila.')}>Tirar responsável</MenuItem>}
                  </div>
                )}
              </div>
            )}
            <button onClick={() => {
              if (window.innerWidth < 1280) { setDrawer(d => !d); return; }
              setSide(!side); try { localStorage.setItem('inbox-side', side ? '0' : '1'); } catch { /* */ }
            }} className="rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label="Painel do cliente" title="Dados do cliente">
              {side ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
            </button>
          </div>
        </header>

        <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-y-auto px-3 py-4 sm:px-6">
          {q.isFetchingNextPage && <div className="flex justify-center pb-3"><Spinner className="size-4" /></div>}
          {q.isLoading ? <div className="flex justify-center py-10"><Spinner /></div> : (
            <div className="mx-auto flex max-w-3xl flex-col gap-1">
              {timeline.map(item => {
                const day = fmtDate(new Date(item.at));
                const sep = day !== lastDay ? (lastDay = day, <div key={`d-${item.at}-${day}`} className="my-3 flex justify-center"><span className="rounded-full bg-surface px-3 py-1 text-[11px] text-muted shadow-sm">{day}</span></div>) : null;
                if (item.kind === 'e') {
                  return [sep, <div key={`e-${item.e.id}`} className="my-1 flex justify-center"><span className="rounded-md bg-surface-2 px-2.5 py-1 text-[11px] text-muted">{eventText(item.e)} · {timeOnly(item.e.created_at)}</span></div>];
                }
                return [sep, <Bubble key={item.m.id} m={item.m} onReply={canReply && open ? () => setReplyTo(item.m) : undefined} onRetry={() => void api.post(`/api/messages/${item.m.id}/retry`).catch(e => toast('error', errorMessage(e)))} />];
              })}
            </div>
          )}
        </div>

        {!canReply ? <p className="border-t border-border bg-surface p-3 text-center text-xs text-muted">Você pode ver, mas não responder conversas.</p>
          : !open ? <p className="border-t border-border bg-surface p-3 text-center text-sm text-muted">Conversa finalizada. Reabra para responder.</p>
          : c.assignedUser && !mine ? (
            <div className="flex flex-wrap items-center justify-center gap-3 border-t border-border bg-surface p-3 text-sm text-muted">
              Em atendimento por <b className="text-text">{c.assignedUser.name}</b>.
              {can('conversations.transfer') && <Button size="sm" variant="secondary" onClick={() => void action('assign', {}, 'post', 'Você assumiu o atendimento.')}>Assumir conversa</Button>}
            </div>
          ) : <Composer conversation={c} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} onSent={m => { stickToBottom.current = true; setReplyTo(null); upsert(m); onChanged(); }} />}
      </div>
      {side && <SidePanel conversation={c} />}
      {drawer && <SidePanel conversation={c} overlay onClose={() => setDrawer(false)} />}
      {transferring && <TransferModal conversationId={c.id} currentDepartmentId={c.department?.id ?? null} onClose={() => setTransferring(false)} onDone={() => { setTransferring(false); onChanged(); void qc.invalidateQueries({ queryKey: ['conversation', c.id] }); void qc.invalidateQueries({ queryKey: ['conv-events', c.id] }); }} />}
      {shareModal && <ShareConversationModal conversationId={c.id} contactName={c.contact.name} onClose={() => setShareModal(false)} />}
      {scheduleModal && <ScheduleModal item={null} preset={null} presetContact={{ id: c.contact.id, label: c.contact.name, connectionId: c.connection?.id ?? null }} onClose={() => setScheduleModal(false)} />}
      {botModal && <BotModal conversationId={c.id} onClose={() => setBotModal(false)} onDone={() => { setBotModal(false); onChanged(); void qc.invalidateQueries({ queryKey: ['conversation', c.id] }); void qc.invalidateQueries({ queryKey: ['conv-events', c.id] }); }} />}
      <ConfirmDialog open={confirmClose} onClose={() => setConfirmClose(false)} loading={busy} title="Finalizar atendimento" confirmLabel="Finalizar"
        onConfirm={() => { setConfirmClose(false); void action('close', {}, 'post', 'Atendimento finalizado.'); }}
        message="A conversa vai para Finalizadas. Se o cliente escrever de novo, abre uma conversa nova. A mensagem de encerramento (se configurada) é enviada." />
    </div>
  );
}

function MenuItem({ icon, children, onClick }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void }) {
  return <button onClick={onClick} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-text hover:bg-surface-2 cursor-pointer"><span className="text-muted">{icon}</span>{children}</button>;
}

const SENDER_LABEL: Record<string, string> = { phone: 'Celular', bot: 'Robô', system: 'Mensagem automática', campaign: 'Campanha' };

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
  const label = out ? (m.senderType === 'agent' ? m.senderName : m.aiAgent ? `IA · ${m.aiAgent}` : SENDER_LABEL[m.senderType]) : null;
  const replyBtn = onReply && <button onClick={onReply} className="mb-2 hidden rounded p-1 text-muted hover:text-text group-hover:block cursor-pointer" aria-label="Responder"><Reply className="size-4" /></button>;
  return (
    <div className={cx('group flex items-end gap-1', out ? 'justify-end' : 'justify-start')}>
      {out && replyBtn}
      <div className={cx('max-w-[85%] rounded-2xl px-3 py-2 text-sm shadow-sm sm:max-w-[70%]',
        out ? (m.senderType === 'system' ? 'rounded-br-md border border-dashed border-border bg-surface text-text' : 'rounded-br-md bg-[color-mix(in_srgb,var(--primary)_16%,var(--surface))] text-text') : 'rounded-bl-md bg-surface text-text')}>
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
            {(m.senderType === 'agent' || m.senderType === 'system') && <button onClick={onRetry} className="inline-flex items-center gap-1 font-medium underline cursor-pointer"><RotateCw className="size-3" />Reenviar</button>}
          </div>
        )}
      </div>
      {!out && replyBtn}
    </div>
  );
}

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
