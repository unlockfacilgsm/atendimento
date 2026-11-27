import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../../../lib/api';
import { useAuth } from '../../../lib/auth';
import { Button, Field, Modal, Select, useToast } from '../../../components/ui';

/** Devolver a conversa à automação: continua o fluxo interrompido, inicia outro fluxo ou passa para um agente de IA. */
export function BotModal({ conversationId, onClose, onDone }: { conversationId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const { can } = useAuth();
  const bots = useQuery({ queryKey: ['chatbots'], enabled: can('chatbots.manage'), queryFn: () => api.get<{ chatbots: { id: string; name: string; published: boolean }[] }>('/api/chatbots') });
  const ai = useQuery({ queryKey: ['ai-agent-options'], queryFn: () => api.get<{ agents: { id: string; name: string; active: boolean }[] }>('/api/ai/agents/options') });
  const [target, setTarget] = useState('');
  const [loading, setLoading] = useState(false);
  async function go() {
    setLoading(true);
    try {
      if (target.startsWith('ai:')) {
        await api.post(`/api/conversations/${conversationId}/ai`, { agentId: target.slice(3) });
        toast('success', 'O agente de IA assumiu a conversa.');
      } else {
        await api.post(`/api/conversations/${conversationId}/bot`, { chatbotId: target || null });
        toast('success', 'Conversa devolvida ao robô.');
      }
      onDone();
    } catch (e) { toast('error', errorMessage(e)); } finally { setLoading(false); }
  }
  const agents = (ai.data?.agents ?? []).filter(a => a.active);
  return (
    <Modal open onClose={onClose} title="Devolver à automação" description="O robô ou o agente de IA passa a responder esta conversa e você deixa de ser o responsável."
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={loading} onClick={() => void go()}>Confirmar</Button></>}>
      <Field label="Quem assume">{id => (
        <Select id={id} value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">Robô: continuar de onde parou</option>
          {bots.data?.chatbots.filter(b => b.published).map(b => <option key={b.id} value={b.id}>Robô: iniciar {b.name}</option>)}
          {agents.length > 0 && <optgroup label="Agentes de IA">{agents.map(a => <option key={a.id} value={`ai:${a.id}`}>IA: {a.name}</option>)}</optgroup>}
        </Select>
      )}</Field>
    </Modal>
  );
}
