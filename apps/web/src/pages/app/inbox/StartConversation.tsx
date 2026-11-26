import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../../../lib/api';
import { Avatar, Badge, Button, Field, Input, Modal, Select, Tabs, Textarea, cx, useToast } from '../../../components/ui';
import type { Agent, Department } from './types';

export function StartConversationModal({ connections, onClose, onStarted }: { connections: { id: string; name: string; status: string }[]; onClose: () => void; onStarted: (id: string) => void }) {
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
    <Modal open onClose={onClose} title="Nova conversa" description="Envia a primeira mensagem para um número. A conversa fica com você."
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

export function TransferModal({ conversationId, currentDepartmentId, onClose, onDone }: { conversationId: string; currentDepartmentId: string | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<'department' | 'agent'>('department');
  const [departmentId, setDepartmentId] = useState('');
  const [userId, setUserId] = useState('');
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(false);
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: Department[] }>('/api/departments') });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: Agent[] }>('/api/agents') });
  const filterDept = mode === 'agent' ? departmentId : '';
  const list = (agents.data?.agents ?? []).filter(a => !filterDept || a.department_ids.includes(filterDept))
    .sort((a, b) => Number(b.online && b.availability === 'available') - Number(a.online && a.availability === 'available') || a.open_conversations - b.open_conversations);

  async function submit() {
    setLoading(true);
    try {
      await api.post(`/api/conversations/${conversationId}/transfer`, {
        departmentId: departmentId || undefined, userId: mode === 'agent' ? userId || undefined : undefined, note: note.trim() || undefined,
      });
      toast('success', 'Conversa transferida.');
      onDone();
    } catch (e) { toast('error', errorMessage(e)); } finally { setLoading(false); }
  }

  return (
    <Modal open onClose={onClose} size="lg" title="Transferir conversa"
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={loading} disabled={mode === 'department' ? !departmentId : !userId} onClick={() => void submit()}>Transferir</Button></>}>
      <Tabs value={mode} onChange={setMode} items={[{ value: 'department', label: 'Para um departamento' }, { value: 'agent', label: 'Para um atendente' }]} />
      <div className="space-y-4">
        <Field label={mode === 'department' ? 'Departamento' : 'Departamento (opcional)'} hint={mode === 'department' ? 'A conversa entra na fila e é distribuída conforme a regra do departamento.' : undefined}>{id => (
          <Select id={id} value={departmentId} onChange={e => setDepartmentId(e.target.value)}>
            <option value="">{mode === 'department' ? 'Escolha…' : 'Manter o atual'}</option>
            {depts.data?.departments.filter(d => d.active).map(d => <option key={d.id} value={d.id}>{d.name}{d.id === currentDepartmentId ? ' (atual)' : ''}{d.waiting ? ` · ${d.waiting} na fila` : ''}</option>)}
          </Select>
        )}</Field>
        {mode === 'agent' && (
          <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
            {list.length === 0 ? <p className="p-4 text-center text-sm text-muted">Ninguém disponível neste filtro.</p> : list.map(a => (
              <button key={a.id} onClick={() => setUserId(a.id)} className={cx('flex w-full items-center gap-3 border-b border-border px-3 py-2 text-left last:border-0 hover:bg-surface-2 cursor-pointer', userId === a.id && 'bg-surface-2')}>
                <span className="relative"><Avatar name={a.name} size={32} /><span className={cx('absolute -bottom-0.5 -right-0.5 size-3 rounded-full ring-2 ring-surface', a.online ? (a.availability === 'available' ? 'bg-success' : 'bg-warning') : 'bg-border')} /></span>
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium text-text">{a.name}</span>
                  <span className="text-xs text-muted">{a.online ? (a.availability === 'available' ? 'Online' : 'Em pausa') : 'Offline'} · {a.open_conversations} em atendimento</span></span>
                {userId === a.id && <Badge tone="primary">escolhido</Badge>}
              </button>
            ))}
          </div>
        )}
        <Field label="Nota para quem recebe (opcional)" hint="Fica nas notas internas; o cliente não vê.">{id => <Textarea id={id} rows={2} value={note} onChange={e => setNote(e.target.value)} />}</Field>
      </div>
    </Modal>
  );
}
