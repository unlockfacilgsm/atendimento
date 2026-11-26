import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { io, type Socket } from 'socket.io-client';
import { api } from './api';

// Conexão em tempo real com a API. Usa o mesmo token de acesso do painel e
// renova sozinha quando o token vence. Se cair, reconecta e avisa quem usa
// (para recarregar o que pode ter mudado no meio tempo).

type Handler = (data: any) => void;
interface Ctx {
  connected: boolean;
  on: (event: string, handler: Handler) => () => void;
  /** Chamado a cada reconexão: quem depende de dados ao vivo recarrega. */
  onReconnect: (fn: () => void) => () => void;
}

const RealtimeCtx = createContext<Ctx>({ connected: false, on: () => () => {}, onReconnect: () => () => {} });

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const socketRef = useRef<Socket | null>(null);
  const handlers = useRef(new Map<string, Set<Handler>>());
  const reconnectFns = useRef(new Set<() => void>());

  useEffect(() => {
    let firstConnect = true;
    const socket = io({
      path: '/api/socket.io',
      transports: ['websocket', 'polling'],
      auth: cb => cb({ token: api.getToken() }),
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10_000,
    });
    socketRef.current = socket;
    socket.on('connect', () => {
      setConnected(true);
      if (!firstConnect) reconnectFns.current.forEach(fn => fn());
      firstConnect = false;
    });
    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', async err => {
      setConnected(false);
      // Token vencido: renova e tenta de novo (o "auth" acima lê o token novo).
      if (err.message === 'unauthorized' && (await api.refresh())) socket.connect();
    });
    socket.onAny((event: string, data: unknown) => handlers.current.get(event)?.forEach(h => h(data)));
    return () => { socket.removeAllListeners(); socket.disconnect(); socketRef.current = null; };
  }, []);

  const on = useCallback((event: string, handler: Handler) => {
    if (!handlers.current.has(event)) handlers.current.set(event, new Set());
    handlers.current.get(event)!.add(handler);
    return () => { handlers.current.get(event)?.delete(handler); };
  }, []);
  const onReconnect = useCallback((fn: () => void) => { reconnectFns.current.add(fn); return () => { reconnectFns.current.delete(fn); }; }, []);
  const value = useMemo<Ctx>(() => ({ connected, on, onReconnect }), [connected, on, onReconnect]);
  return <RealtimeCtx.Provider value={value}>{children}</RealtimeCtx.Provider>;
}

export const useRealtime = () => useContext(RealtimeCtx);

/** Assina um evento enquanto o componente estiver na tela. */
export function useRealtimeEvent(event: string, handler: Handler) {
  const { on } = useRealtime();
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => on(event, d => ref.current(d)), [event, on]);
}
