import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, errorMessage } from '../../../lib/api';
import { Button, Field, Modal, Select, useToast } from '../../../components/ui';

/** Devolver a conversa ao robô: continua o fluxo interrompido ou inicia outro. */
export function BotModal({ conversationId, onClose, onDone }: { conversationId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const bots = useQuery({ queryKey: ['chatbots'], queryFn: () => api.get<{ chatbots: { id: string; name: string; published: boolean }[] }>('/api/chatbots') });
  const [chatbotId, setChatbotId] = useState('');
  const [loading, setLoading] = useState(false);
  async function go() {
    setLoading(true);
    try {
      await api.post(`/api/conversations/${conversationId}/bot`, { chatbotId: chatbotId || null });
      toast('success', 'Conversa devolvida ao robô.');
      onDone();
    } catch (e) { toast('error', errorMessage(e)); } finally { setLoading(false); }
  }
  return (
    <Modal open onClose={onClose} title="Devolver ao robô" description="O robô volta a responder esta conversa e você deixa de ser o responsável."
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={loading} onClick={() => void go()}>Devolver</Button></>}>
      <Field label="Fluxo">{id => (
        <Select id={id} value={chatbotId} onChange={e => setChatbotId(e.target.value)}>
          <option value="">Continuar de onde parou</option>
          {bots.data?.chatbots.filter(b => b.published).map(b => <option key={b.id} value={b.id}>Iniciar: {b.name}</option>)}
        </Select>
      )}</Field>
    </Modal>
  );
}
