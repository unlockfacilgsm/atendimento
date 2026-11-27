import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { TEMPLATE_VARS, type AttendanceSettings } from '@plataforma/shared';
import { api, errorMessage } from '../../lib/api';
import { Button, Card, CardHeader, Checkbox, ErrorBlock, Field, Input, LoadingBlock, Select, Textarea, useToast } from '../../components/ui';

export function AttendanceSettingsTab() {
  const toast = useToast();
  const q = useQuery({ queryKey: ['attendance-settings'], queryFn: () => api.get<AttendanceSettings>('/api/settings/attendance') });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string; active: boolean }[] }>('/api/departments') });
  const [s, setS] = useState<AttendanceSettings | null>(null);
  useEffect(() => { if (q.data) setS(q.data); }, [q.data]);
  const save = useMutation({
    mutationFn: () => api.put('/api/settings/attendance', s),
    onSuccess: () => toast('success', 'Configurações de atendimento salvas.'),
    onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading || !s) return q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : <LoadingBlock />;
  const set = <K extends keyof AttendanceSettings>(k: K, v: AttendanceSettings[K]) => setS(x => x && { ...x, [k]: v });
  const vars = Object.keys(TEMPLATE_VARS).map(v => `{{${v}}}`).join(' ');

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Entrada e distribuição" />
        <div className="grid gap-5 p-5 md:grid-cols-2">
          <Field label="Departamento das conversas novas" hint="Conversas novas entram na fila deste departamento e são distribuídas conforme a regra dele. Sem departamento: ficam em Não atribuídas.">{id => (
            <Select id={id} value={s.defaultDepartmentId ?? ''} onChange={e => set('defaultDepartmentId', e.target.value || null)}>
              <option value="">Nenhum (não atribuídas)</option>
              {depts.data?.departments.filter(d => d.active).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </Select>
          )}</Field>
          <Field label="Finalizar conversas paradas após" hint="Horas sem nenhuma mensagem. Vazio = nunca.">{id => (
            <Input id={id} inputMode="numeric" placeholder="nunca" value={s.autoCloseHours ?? ''} onChange={e => set('autoCloseHours', e.target.value ? Number(e.target.value.replace(/\D/g, '')) || null : null)} />
          )}</Field>
          <div className="space-y-3 md:col-span-2">
            <Checkbox checked={s.signature} onChange={v => set('signature', v)} label="Assinar as mensagens com o nome do atendente" description="O cliente vê *Nome:* antes de cada mensagem." />
            <Checkbox checked={s.sendReadReceipts} onChange={v => set('sendReadReceipts', v)} label="Confirmar leitura ao cliente" description="Quando o atendente abre a conversa, o cliente vê as mensagens como lidas." />
          </div>
        </div>
      </Card>
      <Card>
        <CardHeader title="Mensagens automáticas" description={`Deixe vazio para não enviar. Variáveis: ${vars}`} />
        <div className="grid gap-5 p-5 md:grid-cols-2">
          <Field label="Ao atribuir a um atendente" hint="Ex.: Você está sendo atendido por {{atendente}}.">{id => <Textarea id={id} rows={3} value={s.assignMessage} onChange={e => set('assignMessage', e.target.value)} />}</Field>
          <Field label="Ao transferir para um departamento">{id => <Textarea id={id} rows={3} value={s.transferMessage} onChange={e => set('transferMessage', e.target.value)} />}</Field>
          <Field label="Ao finalizar o atendimento">{id => <Textarea id={id} rows={3} value={s.closingMessage} onChange={e => set('closingMessage', e.target.value)} />}</Field>
          <Field label="Ao finalizar por inatividade">{id => <Textarea id={id} rows={3} value={s.autoCloseMessage} onChange={e => set('autoCloseMessage', e.target.value)} />}</Field>
        </div>
        <p className="px-5 pb-4 text-xs text-muted">Mensagens de fila e de fora do horário ficam em cada departamento (Equipe → Departamentos).</p>
      </Card>
      <Card>
        <CardHeader title="Feriados" description="Nesses dias os departamentos, o bloco “Verificar horário” dos chatbots e os agentes de IA consideram a empresa fechada." />
        <div className="space-y-2 p-5">
          {(s.holidays ?? []).map((h, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Input type="date" className="w-44" value={h.date} onChange={e => set('holidays', s.holidays.map((x, j) => (j === i ? { ...x, date: e.target.value } : x)))} />
              <Input className="max-w-xs" placeholder="Nome (ex.: Natal)" value={h.name} onChange={e => set('holidays', s.holidays.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <Button size="sm" variant="ghost" onClick={() => set('holidays', s.holidays.filter((_, j) => j !== i))}>Remover</Button>
            </div>
          ))}
          <Button size="sm" variant="secondary" onClick={() => set('holidays', [...(s.holidays ?? []), { date: '', name: '' }])}>Adicionar feriado</Button>
        </div>
      </Card>
      <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button></div>
    </div>
  );
}
