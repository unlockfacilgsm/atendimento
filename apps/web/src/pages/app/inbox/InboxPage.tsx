import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Bell, BellOff, Flag, Lock, MessageSquarePlus, PauseCircle, Search, Smartphone, WifiOff } from 'lucide-react';
import { api } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { useRealtime, useRealtimeEvent } from '../../../lib/realtime';
import { Avatar, Button, EmptyState, Input, Select, Spinner, cx } from '../../../components/ui';
import { TABS, type ConvPage, type Conversation, type Department, type Message, type Tab } from './types';
import { ContactAvatar, ping, relShort, setSoundEnabled, soundEnabled, waitingFor } from './util';
import { ChatPane } from './ChatPane';
import { StartConversationModal } from './StartConversation';

export function InboxPage() {
  const { can, me } = useAuth();
  const qc = useQueryClient();
  const { connected, onReconnect } = useRealtime();
  const [params, setParams] = useSearchParams();
  const selected = params.get('c');
  const setSelected = (id: string | null) => setParams(p => { const n = new URLSearchParams(p); if (id) n.set('c', id); else n.delete('c'); return n; }, { replace: true });
  const [tab, setTab] = useState<Tab>(() => (params.get('aba') as Tab) || 'all');
  const [department, setDepartment] = useState('');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [starting, setStarting] = useState(false);
  const [sound, setSound] = useState(soundEnabled());
  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 300); return () => clearTimeout(t); }, [search]);

  const listKey = ['conversations', tab, department, debounced];
  const list = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => {
      const q = new URLSearchParams({ tab, limit: '40' });
      if (debounced) q.set('q', debounced);
      if (department) q.set('departmentId', department);
      if (pageParam) q.set('before', pageParam);
      return api.get<ConvPage>(`/api/conversations?${q}`);
    },
    getNextPageParam: p => p.nextBefore,
  });
  const counts = useQuery({ queryKey: ['conv-counts'], queryFn: () => api.get<Record<string, number>>('/api/conversations/counts'), refetchInterval: 60_000 });
  const status = useQuery({ queryKey: ['wa-status'], queryFn: () => api.get<{ connections: { id: string; name: string; status: string }[] }>('/api/whatsapp/status') });
  const departments = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: Department[] }>('/api/departments') });

  // Atualizações em tempo real: recarrega lista e contadores com um pequeno atraso
  // (várias mensagens seguidas viram uma recarga só).
  const refreshTimer = useRef<number>(0);
  const scheduleRefresh = () => {
    window.clearTimeout(refreshTimer.current);
    refreshTimer.current = window.setTimeout(() => {
      void qc.invalidateQueries({ queryKey: ['conversations'] });
      void qc.invalidateQueries({ queryKey: ['conv-counts'] });
      void qc.invalidateQueries({ queryKey: ['conversation'] });
    }, 400);
  };
  useRealtimeEvent('conversation.updated', (conv: Conversation) => {
    // Atualiza na hora se já está na lista; a recarga confere se ainda pertence à aba.
    qc.setQueryData<InfiniteData<ConvPage>>(listKey, old => old && ({ ...old, pages: old.pages.map(p => ({ ...p, conversations: p.conversations.map(c => (c.id === conv.id ? (c.id === selected ? { ...conv, unreadCount: 0 } : conv) : c)) })) }));
    scheduleRefresh();
  });
  useRealtimeEvent('conversation.hidden', ({ id }: { id: string }) => {
    qc.setQueryData<InfiniteData<ConvPage>>(listKey, old => old && ({ ...old, pages: old.pages.map(p => ({ ...p, conversations: p.conversations.filter(c => c.id !== id) })) }));
    if (id === selected) setSelected(null);
    scheduleRefresh();
  });
  useRealtimeEvent('message.created', (m: Message) => {
    if (m.direction === 'in' && (m.conversationId !== selected || document.visibilityState !== 'visible')) ping();
  });
  useRealtimeEvent('whatsapp.status', () => void qc.invalidateQueries({ queryKey: ['wa-status'] }));
  useRealtimeEvent('departments.changed', () => { void qc.invalidateQueries({ queryKey: ['departments'] }); scheduleRefresh(); });
  useEffect(() => onReconnect(() => { scheduleRefresh(); void qc.invalidateQueries({ queryKey: ['messages'] }); }), [onReconnect]); // eslint-disable-line react-hooks/exhaustive-deps

  const conversations = useMemo(() => list.data?.pages.flatMap(p => p.conversations) ?? [], [list.data]);
  const currentFromList = conversations.find(c => c.id === selected);
  // Conversa aberta por link ou que saiu da aba atual: busca direto.
  const single = useQuery({
    queryKey: ['conversation', selected], enabled: !!selected && !currentFromList,
    queryFn: () => api.get<Conversation>(`/api/conversations/${selected}`), retry: false,
  });
  // Ao buscar, trocar de aba ou sair da fila, a conversa some da lista por um instante. Sem guardar a última
  // versão, o painel seria desmontado e o texto que o atendente está digitando se perderia.
  const last = useRef<Conversation | null>(null);
  const found = currentFromList ?? single.data ?? null;
  if (found) last.current = found;
  const current = found ?? (!single.isError && last.current?.id === selected ? last.current : null);
  const offline = status.data?.connections.filter(c => c.status !== 'connected') ?? [];
  const noNumbers = status.data && status.data.connections.length === 0;
  const c = counts.data ?? {};

  return (
    <div className="flex h-full flex-col">
      {(offline.length > 0 || !connected) && (
        <div className="flex items-center gap-2 border-b border-border bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-4 py-1.5 text-[13px] text-text">
          <WifiOff className="size-4 shrink-0 text-warning" />
          {!connected ? 'Reconectando ao servidor… as mensagens novas aparecem assim que voltar.' : `WhatsApp desconectado: ${offline.map(o => o.name).join(', ')}. As mensagens enviadas ficam na fila até reconectar.`}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        {/* lista */}
        <section className={cx('flex w-full shrink-0 flex-col border-r border-border bg-surface md:w-80 lg:w-96', selected && 'hidden md:flex')}>
          <div className="space-y-2 border-b border-border p-3">
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
                <Input className="h-9 pl-9" placeholder="Buscar nome, telefone ou mensagem" value={search} onChange={e => setSearch(e.target.value)} />
              </div>
              <button onClick={() => { setSoundEnabled(!sound); setSound(!sound); }} title={sound ? 'Som ligado' : 'Som desligado'} className="rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer">
                {sound ? <Bell className="size-4" /> : <BellOff className="size-4" />}
              </button>
              {can('conversations.reply') && <Button size="sm" variant="secondary" title="Nova conversa" onClick={() => setStarting(true)} disabled={!status.data?.connections.length}><MessageSquarePlus className="size-4" /></Button>}
            </div>
            <div className="-mx-1 flex gap-1 overflow-x-auto pb-1">
              {TABS.filter(t => t.value !== 'bot' || (c.bot ?? 0) > 0).map(t => {
                const n = t.value === 'closed' ? undefined : c[t.value];
                return (
                  <button key={t.value} onClick={() => { setTab(t.value); setParams(p => { const x = new URLSearchParams(p); x.set('aba', t.value); return x; }, { replace: true }); }}
                    className={cx('flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition cursor-pointer',
                      tab === t.value ? 'border-primary bg-[color-mix(in_srgb,var(--primary)_12%,transparent)] text-primary' : 'border-border text-muted hover:text-text')}>
                    {t.label}{n ? <span className={cx('rounded-full px-1.5 text-[10px]', tab === t.value ? 'bg-primary text-primary-fg' : 'bg-surface-2')}>{n}</span> : null}
                  </button>
                );
              })}
            </div>
            {(departments.data?.departments.length ?? 0) > 0 && (
              <Select className="h-8 text-xs" value={department} onChange={e => setDepartment(e.target.value)} aria-label="Filtrar por departamento">
                <option value="">Todos os departamentos</option>
                <option value="none">Sem departamento</option>
                {departments.data!.departments.map(d => <option key={d.id} value={d.id}>{d.name}{d.waiting ? ` (${d.waiting} na fila)` : ''}</option>)}
              </Select>
            )}
          </div>
          <div className="flex-1 overflow-y-auto">
            {list.isLoading ? <div className="flex justify-center py-10"><Spinner /></div>
              : conversations.length === 0 ? (
                <EmptyState icon={<Smartphone className="size-5" />} title={debounced ? 'Nada encontrado' : 'Nenhuma conversa aqui'}
                  description={debounced ? undefined : noNumbers ? 'Conecte um número em Configurações → WhatsApp para começar a receber mensagens.' : undefined} />
              ) : (
                <ul>
                  {conversations.map(cv => (
                    <li key={cv.id}>
                      <button onClick={() => setSelected(cv.id)} className={cx('flex w-full items-start gap-3 border-b border-border/60 px-3 py-3 text-left transition hover:bg-surface-2 cursor-pointer', cv.id === selected && 'bg-surface-2')}>
                        <div className="relative">
                          <ContactAvatar contact={cv.contact} />
                          {cv.assignedUser && <span className="absolute -bottom-1 -right-1 rounded-full ring-2 ring-surface" title={`Com ${cv.assignedUser.name}`}><Avatar name={cv.assignedUser.name} size={18} /></span>}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className={cx('flex min-w-0 items-center gap-1 text-sm text-text', cv.unreadCount > 0 ? 'font-semibold' : 'font-medium')}>
                              {cv.priority && <Flag className="size-3.5 shrink-0 fill-danger text-danger" />}
                              {cv.isPrivate && <Lock className="size-3 shrink-0 text-muted" />}
                              <span className="truncate">{cv.contact.name}</span>
                            </span>
                            <span className={cx('shrink-0 text-[11px]', cv.unreadCount > 0 ? 'text-primary' : 'text-muted')}>{cv.lastMessageAt ? relShort(cv.lastMessageAt) : ''}</span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2">
                            <span className="truncate text-[13px] text-muted">{cv.lastMessageDirection === 'out' && '↪ '}{cv.lastMessagePreview ?? ''}</span>
                            {cv.unreadCount > 0 && <span className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-fg">{cv.unreadCount}</span>}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted">
                            {cv.department && <span className="rounded px-1.5 py-px font-medium" style={{ background: `${cv.department.color}22`, color: cv.department.color }}>{cv.department.name}</span>}
                            {cv.status === 'open' && cv.handler === 'waiting' && <span className="text-warning">aguardando {waitingFor(cv.waitingSince ?? cv.lastMessageAt)}</span>}
                            {cv.transferPending && cv.assignedUser?.id === me?.user.id && <span className="font-medium text-primary">transferida para você</span>}
                            {cv.onHold && <span className="flex items-center gap-0.5"><PauseCircle className="size-3" />em espera</span>}
                            {cv.assignedUser && cv.assignedUser.id !== me?.user.id && <span>com {cv.assignedUser.name.split(' ')[0]}</span>}
                            {(status.data?.connections.length ?? 0) > 1 && cv.connection && <span>· {cv.connection.name}</span>}
                          </div>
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
          {current ? <ChatPane key={current.id} conversation={current} onBack={() => setSelected(null)} onChanged={scheduleRefresh} /> : (
            <div className="flex flex-1 items-center justify-center p-6">
              {selected && single.isError ? <EmptyState icon={<Lock className="size-5" />} title="Conversa indisponível" description="Ela foi transferida ou você não tem acesso." />
                : <EmptyState icon={<MessageSquarePlus className="size-5" />} title="Selecione uma conversa" description="Escolha uma conversa na lista para atender." />}
            </div>
          )}
        </section>
      </div>
      {starting && <StartConversationModal connections={status.data?.connections ?? []} onClose={() => setStarting(false)} onStarted={id => { setStarting(false); setSearch(''); setSelected(id); scheduleRefresh(); }} />}
    </div>
  );
}
