import { useEffect, useRef, useState } from 'react';
import { FileText, Play, RotateCcw, SendHorizontal, TimerOff } from 'lucide-react';
import type { BotGraph } from '@plataforma/shared';
import { api, errorMessage } from '../../../lib/api';
import { Button, Input, cx } from '../../../components/ui';
import { formatWa } from '../inbox/util';

type Item = { from: 'bot' | 'me' | 'system'; text?: string; media?: { url?: string; mime?: string; filename?: string; missing?: boolean } };
interface SimResponse { state: any; status: string; error?: string; outputs: { kind: string; text?: string; media?: any; label?: string }[] }

const STATUS_LABEL: Record<string, string> = {
  waiting_input: 'Esperando a resposta do cliente', waiting_timer: 'Pausa em andamento', finished: 'Fluxo terminou: a conversa iria para os atendentes',
  transferred: 'Transferido', closed: 'Atendimento encerrado', error: 'Erro',
};

/** Conversa de teste com o rascunho do fluxo. Nada é enviado nem gravado. */
export function Simulator({ graph, onActiveNode }: { graph: BotGraph; onActiveNode: (id: string | null) => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [state, setState] = useState<any>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [name, setName] = useState('Cliente Teste');
  const [busy, setBusy] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }); }, [items]);
  useEffect(() => () => onActiveNode(null), [onActiveNode]);

  async function run(event: { type: 'start' } | { type: 'message'; text: string } | { type: 'timeout' }) {
    setBusy(true);
    try {
      const r = await api.post<SimResponse>('/api/chatbots/simulate', { graph, state: event.type === 'start' ? undefined : state, event, contact: { name } });
      const out: Item[] = r.outputs.map(o => (o.kind === 'action' ? { from: 'system' as const, text: o.label } : o.kind === 'media' ? { from: 'bot' as const, media: o.media, text: o.text } : { from: 'bot' as const, text: o.text }));
      if (r.status === 'error') out.push({ from: 'system', text: `❌ ${r.error}` });
      setItems(it => [...(event.type === 'start' ? [] : it), ...out]);
      setState(r.state);
      setStatus(r.status);
      onActiveNode(['waiting_input', 'waiting_timer'].includes(r.status) ? r.state?.nodeId ?? null : null);
    } catch (e) {
      setItems(it => [...it, { from: 'system', text: `Não foi possível simular: ${errorMessage(e)}` }]);
    } finally { setBusy(false); }
  }

  function send() {
    const t = text.trim();
    if (!t || busy) return;
    setItems(it => [...it, { from: 'me', text: t }]);
    setText('');
    void run({ type: 'message', text: t });
  }

  const waiting = status === 'waiting_input' || status === 'waiting_timer';
  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-border p-3">
        <p className="text-sm font-semibold text-text">Testar fluxo</p>
        <p className="text-xs text-muted">Usa o rascunho atual. Nada é enviado no WhatsApp nem gravado.</p>
        <div className="mt-2 flex gap-2">
          <Input className="h-8 text-xs" value={name} onChange={e => setName(e.target.value)} aria-label="Nome do cliente de teste" />
          <Button size="sm" icon={status ? <RotateCcw className="size-4" /> : <Play className="size-4" />} loading={busy && !status} onClick={() => void run({ type: 'start' })}>{status ? 'Recomeçar' : 'Iniciar'}</Button>
        </div>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto bg-bg p-3">
        {!status && <p className="text-center text-xs text-muted">Clique em Iniciar para simular uma conversa nova.</p>}
        {items.map((it, i) => (
          it.from === 'system' ? <p key={i} className="text-center text-[11px] text-muted">{it.text}</p> : (
            <div key={i} className={cx('flex', it.from === 'me' ? 'justify-end' : 'justify-start')}>
              <div className={cx('max-w-[85%] rounded-2xl px-3 py-2 text-[13px] shadow-sm', it.from === 'me' ? 'rounded-br-md bg-[color-mix(in_srgb,var(--primary)_16%,var(--surface))]' : 'rounded-bl-md bg-surface')}>
                {it.media && (it.media.missing ? <p className="text-xs text-danger">Arquivo não encontrado</p>
                  : it.media.mime?.startsWith('image/') ? <img src={it.media.url} alt="" className="mb-1 max-h-40 rounded" />
                  : <p className="mb-1 flex items-center gap-1 text-xs text-muted"><FileText className="size-4" />{it.media.filename ?? 'arquivo'}</p>)}
                {it.text && <p className="whitespace-pre-wrap break-words text-text">{formatWa(it.text)}</p>}
              </div>
            </div>
          )
        ))}
        {status && !waiting && <p className="text-center text-[11px] font-medium text-muted">{STATUS_LABEL[status] ?? status}</p>}
        <div ref={end} />
      </div>
      <div className="border-t border-border p-2">
        {status === 'waiting_timer' && <Button size="sm" variant="secondary" className="mb-2 w-full" icon={<TimerOff className="size-4" />} onClick={() => void run({ type: 'timeout' })}>Pular a pausa</Button>}
        {status === 'waiting_input' && state?.waiting?.until && <Button size="sm" variant="secondary" className="mb-2 w-full" icon={<TimerOff className="size-4" />} onClick={() => void run({ type: 'timeout' })}>Simular "cliente não respondeu"</Button>}
        <div className="flex gap-1.5">
          <Input className="h-9" value={text} disabled={!waiting} placeholder={waiting ? 'Responder como cliente' : 'Inicie a simulação'} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') send(); }} />
          <Button className="size-9 px-0" disabled={!waiting || !text.trim()} loading={busy && !!status} onClick={send} aria-label="Enviar"><SendHorizontal className="size-4" /></Button>
        </div>
      </div>
    </div>
  );
}
