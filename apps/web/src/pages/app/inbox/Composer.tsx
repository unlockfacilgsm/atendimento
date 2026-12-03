import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ImageIcon, Paperclip, Reply, SendHorizontal, Smile, X, Zap } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import { Button, Textarea, cx, useToast } from '../../../components/ui';
import type { Conversation, Message, QuickReply } from './types';
import { fmtSize } from './util';

const EMOJIS = ['😀', '😂', '😊', '😍', '🙏', '👍', '👏', '🙌', '🎉', '❤️', '🔥', '✅', '⚠️', '📌', '📞', '💬', '🕐', '📦', '💰', '🛒', '😉', '🤝', '😢', '😅'];

export function Composer({ conversation, replyTo, onCancelReply, onSent }: { conversation: Conversation; replyTo: Message | null; onCancelReply: () => void; onSent: (m: Message) => void }) {
  const toast = useToast();
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  // Resposta rápida escolhida: o envio passa pela rota dela (conta o uso e leva a imagem, se houver).
  const [picked, setPicked] = useState<QuickReply | null>(null);
  const qrWithMedia = picked?.media ? picked : null;
  const [sending, setSending] = useState(false);
  const [emoji, setEmoji] = useState(false);
  const [pickIndex, setPickIndex] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const qrs = useQuery({ queryKey: ['quick-replies'], queryFn: () => api.get<{ quickReplies: QuickReply[] }>('/api/quick-replies'), staleTime: 60_000 });

  // "/atalho" no começo do campo abre o seletor de respostas rápidas.
  const slash = /^\/([a-z0-9_-]*)$/i.exec(text.trim());
  const matches = useMemo(() => {
    if (!slash) return [];
    const term = slash[1].toLowerCase();
    return (qrs.data?.quickReplies ?? []).filter(q => q.shortcut.includes(term) || q.title.toLowerCase().includes(term)).slice(0, 8);
  }, [slash?.[1], qrs.data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setPickIndex(0), [matches.length]);

  useEffect(() => { ta.current?.focus(); }, [conversation.id, replyTo]);
  useEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text]);

  async function pickQuickReply(q: QuickReply) {
    try {
      const r = await api.get<{ text: string }>(`/api/quick-replies/${q.id}/render?conversationId=${conversation.id}`);
      setText(r.text);
      setPicked(q);
      setFile(null);
      ta.current?.focus();
    } catch (e) { toast('error', errorMessage(e)); }
  }

  function pick(f: File | undefined | null) {
    if (!f) return;
    if (f.size > 16 * 1024 * 1024) { toast('error', 'O arquivo pode ter no máximo 16 MB.'); return; }
    setFile(f);
    setPicked(null);
  }

  // Avisa o cliente que o atendente está digitando (no máximo a cada 3 s; o servidor também limita).
  const lastTyping = useRef(0);
  function notifyTyping(value: string) {
    if (!value.trim() || value.startsWith('/') || conversation.status !== 'open') return;
    const now = Date.now();
    if (now - lastTyping.current < 3000) return;
    lastTyping.current = now;
    void api.post(`/api/conversations/${conversation.id}/typing`, { state: 'composing' }).catch(() => {});
  }

  async function send() {
    if (sending || slash || (!text.trim() && !file && !qrWithMedia)) return;
    lastTyping.current = 0;
    setSending(true);
    try {
      let m: Message;
      if (picked && !file && !replyTo) {
        m = await api.post<Message>(`/api/conversations/${conversation.id}/quick-reply/${picked.id}`, { text: text.trim() });
      } else if (file) {
        const form = new FormData();
        form.append('caption', text.trim());
        form.append('file', file, file.name);
        m = await api.upload<Message>(`/api/conversations/${conversation.id}/media`, form);
      } else {
        m = await api.post<Message>(`/api/conversations/${conversation.id}/messages`, { text: text.trim(), quotedMessageId: replyTo?.id });
      }
      setText(''); setFile(null); setPicked(null);
      onSent(m);
    } catch (e) {
      toast('error', errorMessage(e));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="relative shrink-0 border-t border-border bg-surface p-2 sm:p-3" onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); pick(e.dataTransfer.files[0]); }}>
      {slash && (
        <div className="absolute inset-x-2 bottom-full mb-1 max-h-72 overflow-y-auto rounded-xl border border-border bg-surface p-1 shadow-xl sm:inset-x-3">
          {matches.length === 0 ? <p className="px-3 py-3 text-sm text-muted">{qrs.data?.quickReplies.length ? 'Nenhuma resposta com esse atalho.' : 'Nenhuma resposta rápida cadastrada. Crie em Respostas rápidas.'}</p>
            : matches.map((q, i) => (
              <button key={q.id} onMouseDown={e => { e.preventDefault(); void pickQuickReply(q); }}
                className={cx('flex w-full items-start gap-2 rounded-lg px-3 py-2 text-left cursor-pointer', i === pickIndex ? 'bg-surface-2' : 'hover:bg-surface-2')}>
                <Zap className="mt-0.5 size-4 shrink-0 text-primary" />
                <span className="min-w-0 flex-1">
                  <span className="text-sm font-medium text-text">/{q.shortcut}</span>{q.title && <span className="text-sm text-muted"> · {q.title}</span>}
                  <span className="block truncate text-xs text-muted">{q.body}</span>
                </span>
                {q.media && <ImageIcon className="size-4 text-muted" />}
              </button>
            ))}
        </div>
      )}
      {replyTo && (
        <div className="mb-2 flex items-center gap-2 rounded-lg border-l-2 border-primary bg-surface-2 px-3 py-1.5 text-xs text-muted">
          <Reply className="size-3.5 shrink-0" /><span className="flex-1 truncate">{replyTo.body ?? replyTo.type}</span>
          <button onClick={onCancelReply} className="-m-1.5 cursor-pointer p-1.5" aria-label="Cancelar resposta"><X className="size-3.5" /></button>
        </div>
      )}
      {(file || qrWithMedia) && (
        <div className="mb-2 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2 text-sm">
          {qrWithMedia ? <img src={qrWithMedia.media!.url} alt="" className="size-8 rounded object-cover" /> : <Paperclip className="size-4 text-muted" />}
          <span className="flex-1 truncate text-text">{file ? file.name : `Imagem da resposta /${qrWithMedia!.shortcut}`}</span>
          {file && <span className="text-xs text-muted">{fmtSize(file.size)}</span>}
          <button onClick={() => { setFile(null); setPicked(null); }} className="cursor-pointer text-muted" aria-label="Remover anexo"><X className="size-4" /></button>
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
        <button onClick={() => { setText('/'); ta.current?.focus(); }} className="mb-1 rounded-lg p-2 text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label="Respostas rápidas" title="Respostas rápidas (/)"><Zap className="size-5" /></button>
        <Textarea ref={ta} rows={1} value={text} placeholder={file || qrWithMedia ? 'Legenda (opcional)' : 'Escreva uma mensagem ou / para respostas rápidas'} className="min-h-10 flex-1 resize-none py-2.5"
          onChange={e => { setText(e.target.value); notifyTyping(e.target.value); if (!e.target.value.trim() && !picked?.media) setPicked(null); }}
          onPaste={e => { const f = [...e.clipboardData.files][0]; if (f) { e.preventDefault(); pick(f); } }}
          onKeyDown={e => {
            if (slash && matches.length) {
              if (e.key === 'ArrowDown') { e.preventDefault(); setPickIndex(i => (i + 1) % matches.length); return; }
              if (e.key === 'ArrowUp') { e.preventDefault(); setPickIndex(i => (i - 1 + matches.length) % matches.length); return; }
              if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); void pickQuickReply(matches[pickIndex]); return; }
            }
            if (e.key === 'Escape' && slash) { setText(''); return; }
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); }
          }} />
        <Button className="mb-0.5 size-10 px-0" loading={sending} disabled={!!slash || (!text.trim() && !file && !qrWithMedia)} onClick={() => void send()} aria-label="Enviar"><SendHorizontal className="size-4" /></Button>
      </div>
      <p className="mt-1 hidden text-[11px] text-muted sm:block">Enter envia · Shift+Enter quebra linha · / respostas rápidas · arraste ou cole arquivos · *negrito* _itálico_</p>
    </div>
  );
}
