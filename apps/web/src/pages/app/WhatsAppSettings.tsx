import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { History, Link2Off, Pencil, Play, Plus, Power, QrCode, Smartphone, Trash2, FlaskConical } from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import { fmtDateTime } from '../../lib/format';
import { useRealtimeEvent } from '../../lib/realtime';
import { Badge, Button, Card, CardHeader, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, useToast } from '../../components/ui';

interface Conn {
  id: string; name: string; phone: string | null; status: string; desired_state: string; last_error: string | null;
  connected_at: string | null; created_at: string; running: boolean;
}

export const WA_STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'primary' }> = {
  connected: { label: 'Conectado', tone: 'success' },
  connecting: { label: 'Conectando…', tone: 'warning' },
  qr: { label: 'Aguardando leitura do QR', tone: 'primary' },
  disconnected: { label: 'Desconectado', tone: 'neutral' },
  logged_out: { label: 'Desvinculado', tone: 'danger' },
  error: { label: 'Erro', tone: 'danger' },
};

const EVENT_LABEL: Record<string, string> = {
  qr: 'QR Code gerado', connected: 'Conectado', closed: 'Conexão caiu (reconectando)', logged_out: 'Desvinculado',
  stopped: 'Desconectado', error: 'Erro',
};

export function WhatsAppSettings() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: Conn[]; driver: string }>('/api/whatsapp/connections') });
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [qrFor, setQrFor] = useState<Conn | null>(null);
  const [renaming, setRenaming] = useState<Conn | null>(null);
  const [eventsFor, setEventsFor] = useState<Conn | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'logout' | 'delete' | 'disconnect'; conn: Conn } | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ['wa-connections'] });
  useRealtimeEvent('whatsapp.status', refresh);

  const create = useMutation({
    mutationFn: () => api.post<Conn>('/api/whatsapp/connections', { name }),
    onSuccess: c => { refresh(); setAdding(false); setName(''); setQrFor(c); },
    onError: e => toast('error', errorMessage(e)),
  });
  const act = useMutation({
    mutationFn: ({ kind, conn }: { kind: 'connect' | 'disconnect' | 'logout' | 'delete'; conn: Conn }) =>
      kind === 'delete' ? api.del(`/api/whatsapp/connections/${conn.id}`) : api.post(`/api/whatsapp/connections/${conn.id}/${kind}`),
    onSuccess: (_d, v) => {
      setConfirm(null); refresh();
      if (v.kind === 'connect') setQrFor(v.conn);
      toast('success', { connect: 'Conectando…', disconnect: 'Número desconectado.', logout: 'Aparelho desvinculado.', delete: 'Número excluído.' }[v.kind]);
    },
    onError: e => { setConfirm(null); toast('error', errorMessage(e)); },
  });

  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const { connections, driver } = q.data!;

  return (
    <div className="space-y-4">
      {driver === 'simulator' && (
        <div className="flex items-start gap-2 rounded-lg border border-border bg-surface-2 px-4 py-3 text-[13px] text-muted">
          <FlaskConical className="mt-0.5 size-4 shrink-0 text-warning" />
          <span><b className="text-text">Modo simulador (desenvolvimento).</b> Nada sai para o WhatsApp de verdade. Use os botões "Simular" para testar. Em produção, o servidor usa a conexão real (Baileys).</span>
        </div>
      )}
      <Card>
        <CardHeader title="Números de WhatsApp" description="Conexão por QR Code, como o WhatsApp Web. Cada número fica em uma sessão própria, isolada da sua empresa."
          actions={<Button size="sm" icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>Adicionar número</Button>} />
        {connections.length === 0 ? (
          <EmptyState icon={<Smartphone className="size-5" />} title="Nenhum número conectado" description="Adicione um número e leia o QR Code com o celular (WhatsApp → Aparelhos conectados)."
            action={<Button icon={<Plus className="size-4" />} onClick={() => setAdding(true)}>Adicionar número</Button>} />
        ) : (
          <ul className="divide-y divide-border">
            {connections.map(c => {
              const st = WA_STATUS[c.status] ?? WA_STATUS.disconnected;
              const stopped = c.desired_state !== 'connected';
              return (
                <li key={c.id} className="flex flex-wrap items-center gap-3 px-5 py-4">
                  <span className="flex size-10 items-center justify-center rounded-xl bg-surface-2 text-muted"><Smartphone className="size-5" /></span>
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-text">{c.name}<Badge tone={st.tone}>{st.label}</Badge></p>
                    <p className="text-xs text-muted">{c.phone ? `+${c.phone}` : 'Número ainda não vinculado'}{c.connected_at && c.status === 'connected' ? ` · conectado desde ${fmtDateTime(c.connected_at)}` : ''}</p>
                    {c.last_error && c.status === 'error' && <p className="mt-1 text-xs text-danger">{c.last_error}</p>}
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {c.status === 'qr' && <Button size="sm" icon={<QrCode className="size-4" />} onClick={() => setQrFor(c)}>Ver QR Code</Button>}
                    {stopped
                      ? <Button size="sm" variant="secondary" icon={<Play className="size-4" />} loading={act.isPending} onClick={() => act.mutate({ kind: 'connect', conn: c })}>Conectar</Button>
                      : <Button size="sm" variant="ghost" title="Desconectar (mantém o vínculo)" onClick={() => setConfirm({ kind: 'disconnect', conn: c })}><Power className="size-4" /></Button>}
                    {c.phone && c.status !== 'logged_out' && <Button size="sm" variant="ghost" title="Desvincular aparelho" onClick={() => setConfirm({ kind: 'logout', conn: c })}><Link2Off className="size-4" /></Button>}
                    <Button size="sm" variant="ghost" title="Renomear" onClick={() => setRenaming(c)}><Pencil className="size-4" /></Button>
                    <Button size="sm" variant="ghost" title="Histórico" onClick={() => setEventsFor(c)}><History className="size-4" /></Button>
                    {stopped && !c.running && <Button size="sm" variant="ghost" title="Excluir" onClick={() => setConfirm({ kind: 'delete', conn: c })}><Trash2 className="size-4" /></Button>}
                    {driver === 'simulator' && <SimulateButtons conn={c} />}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <p className="text-xs text-muted">
        Esta conexão não usa a API oficial da Meta. Evite disparos em massa para quem nunca falou com o número: o WhatsApp pode restringir a conta.
        Botões e listas interativas não são suportados por este tipo de conexão; os menus usam texto numerado.
      </p>

      <Modal open={adding} onClose={() => setAdding(false)} title="Adicionar número"
        footer={<><Button variant="secondary" onClick={() => setAdding(false)}>Cancelar</Button><Button loading={create.isPending} disabled={name.trim().length < 2} onClick={() => create.mutate()}>Continuar</Button></>}>
        <Field label="Nome do número" hint="Para identificar no painel. Ex.: Comercial, Suporte.">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
      </Modal>
      {qrFor && <QrModal conn={qrFor} onClose={() => setQrFor(null)} />}
      {renaming && <RenameModal conn={renaming} onClose={() => setRenaming(null)} onDone={refresh} />}
      {eventsFor && <EventsModal conn={eventsFor} onClose={() => setEventsFor(null)} />}
      <ConfirmDialog open={!!confirm} onClose={() => setConfirm(null)} loading={act.isPending} danger={confirm?.kind !== 'disconnect'}
        onConfirm={() => confirm && act.mutate(confirm)}
        title={{ logout: 'Desvincular aparelho', delete: 'Excluir número', disconnect: 'Desconectar número' }[confirm?.kind ?? 'disconnect']}
        confirmLabel={{ logout: 'Desvincular', delete: 'Excluir', disconnect: 'Desconectar' }[confirm?.kind ?? 'disconnect']}
        message={confirm?.kind === 'logout' ? 'O aparelho sai da lista de "Aparelhos conectados" do celular. Para voltar, será preciso ler um novo QR Code.'
          : confirm?.kind === 'delete' ? 'O número sai da plataforma. As conversas e mensagens antigas continuam no histórico.'
          : 'O número para de receber e enviar pela plataforma, mas continua vinculado: para voltar, basta clicar em Conectar (sem QR).'} />
    </div>
  );
}

function QrModal({ conn, onClose }: { conn: Conn; onClose: () => void }) {
  const [qr, setQr] = useState<string | null>(null);
  const [status, setStatus] = useState(conn.status);
  const [phone, setPhone] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api.get<Conn & { qr: string | null }>(`/api/whatsapp/connections/${conn.id}`).then(c => {
      if (!alive) return;
      setStatus(c.status); setPhone(c.phone);
      if (c.qr) setQr(c.qr);
    }).catch(() => {});
    void load();
    const t = setInterval(load, 4000);
    return () => { alive = false; clearInterval(t); };
  }, [conn.id]);
  useRealtimeEvent('whatsapp.qr', d => { if (d.connectionId === conn.id) { setQr(d.qr); setStatus('qr'); } });
  useRealtimeEvent('whatsapp.status', d => { if (d.connectionId === conn.id && d.status) { setStatus(d.status); if (d.phone) setPhone(d.phone); } });

  return (
    <Modal open onClose={onClose} title={`Conectar "${conn.name}"`} footer={<Button variant={status === 'connected' ? 'primary' : 'secondary'} onClick={onClose}>{status === 'connected' ? 'Pronto' : 'Fechar'}</Button>}>
      {status === 'connected' ? (
        <div className="py-6 text-center"><Badge tone="success">Conectado</Badge><p className="mt-3 text-sm text-text">{phone ? `+${phone}` : ''} já está recebendo mensagens.</p></div>
      ) : (
        <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-start">
          <div className="flex size-[220px] shrink-0 items-center justify-center rounded-xl border border-border bg-white p-2">
            {qr && status === 'qr' ? <img src={qr} alt="QR Code para conectar o WhatsApp" className="size-full" /> : <span className="text-center text-xs text-gray-500">{status === 'logged_out' ? 'Clique em Conectar para gerar um QR' : 'Gerando QR Code…'}</span>}
          </div>
          <ol className="list-decimal space-y-2 pl-4 text-sm text-muted">
            <li>Abra o WhatsApp no celular do número.</li>
            <li>Toque em <b className="text-text">Mais opções</b> ou <b className="text-text">Configurações</b> → <b className="text-text">Aparelhos conectados</b>.</li>
            <li>Toque em <b className="text-text">Conectar um aparelho</b> e aponte para este QR.</li>
            <li className="list-none pt-2 text-xs">O QR muda sozinho a cada minuto. Esta tela fecha a conexão quando terminar.</li>
          </ol>
        </div>
      )}
    </Modal>
  );
}

function RenameModal({ conn, onClose, onDone }: { conn: Conn; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(conn.name);
  const save = useMutation({
    mutationFn: () => api.patch(`/api/whatsapp/connections/${conn.id}`, { name }),
    onSuccess: () => { onDone(); onClose(); }, onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Renomear número" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button></>}>
      <Field label="Nome">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
    </Modal>
  );
}

function EventsModal({ conn, onClose }: { conn: Conn; onClose: () => void }) {
  const q = useQuery({ queryKey: ['wa-events', conn.id], queryFn: () => api.get<{ events: { id: number; type: string; detail: any; created_at: string }[] }>(`/api/whatsapp/connections/${conn.id}/events`) });
  return (
    <Modal open onClose={onClose} title={`Histórico de "${conn.name}"`} size="lg">
      {q.isLoading ? <LoadingBlock /> : q.data?.events.length === 0 ? <p className="py-6 text-center text-sm text-muted">Sem eventos.</p> : (
        <ul className="divide-y divide-border">
          {q.data?.events.map(e => (
            <li key={e.id} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
              <span className="text-text">{EVENT_LABEL[e.type] ?? e.type}{e.detail?.code ? ` (código ${e.detail.code})` : ''}{e.detail?.error ? `: ${e.detail.error}` : ''}</span>
              <span className="text-xs text-muted">{fmtDateTime(e.created_at)}</span>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}

// Só aparece com o driver simulador (desenvolvimento).
function SimulateButtons({ conn }: { conn: Conn }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [phone, setPhone] = useState('5511912345678');
  const [text, setText] = useState('Olá! Gostaria de mais informações.');
  const [pushName, setPushName] = useState('Cliente Teste');
  const send = (body: object) => api.post(`/api/dev/wa/${conn.id}`, body).catch(e => toast('error', errorMessage(e)));
  return (
    <>
      {conn.status === 'qr' && <Button size="sm" variant="secondary" icon={<FlaskConical className="size-4" />} onClick={() => void send({ type: 'scan', phone: '5511900001234' })}>Simular leitura</Button>}
      {conn.status === 'connected' && <Button size="sm" variant="secondary" icon={<FlaskConical className="size-4" />} onClick={() => setOpen(true)}>Simular mensagem</Button>}
      <Modal open={open} onClose={() => setOpen(false)} title="Simular mensagem recebida"
        footer={<><Button variant="secondary" onClick={() => setOpen(false)}>Fechar</Button><Button onClick={() => { void send({ type: 'inbound', phone: phone.replace(/\D/g, ''), pushName, text }); toast('success', 'Mensagem simulada enviada.'); }}>Receber</Button></>}>
        <div className="space-y-4">
          <Field label="Telefone do cliente">{id => <Input id={id} value={phone} onChange={e => setPhone(e.target.value)} />}</Field>
          <Field label="Nome no WhatsApp">{id => <Input id={id} value={pushName} onChange={e => setPushName(e.target.value)} />}</Field>
          <Field label="Mensagem">{id => <Input id={id} value={text} onChange={e => setText(e.target.value)} />}</Field>
        </div>
      </Modal>
    </>
  );
}
