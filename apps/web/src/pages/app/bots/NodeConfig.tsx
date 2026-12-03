import { useRef, useState } from 'react';
import { Plus, Trash2, Upload } from 'lucide-react';
import { BLOCKS, CONDITION_OPS, CONDITION_SOURCES, TEMPLATE_VARS, type BotNodeType } from '@jarvis/shared';
import { api, errorMessage } from '../../../lib/api';
import { Button, Checkbox, Field, Input, Select, Textarea, useToast } from '../../../components/ui';

export interface Options {
  tags: { id: string; name: string }[];
  departments: { id: string; name: string }[];
  agents: { id: string; name: string }[];
  chatbots: { id: string; name: string; published: boolean }[];
  aiAgents: { id: string; name: string; active: boolean }[];
  fields: { key: string; label: string; entity: string }[];
  media: Record<string, { url: string; mime: string; filename: string | null }>;
}

const uid = () => Math.random().toString(36).slice(2, 9);
const DAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function VarHint() {
  return <p className="text-[11px] text-muted">Variáveis: {Object.keys(TEMPLATE_VARS).map(v => `{{${v}}}`).join(' ')} e as que o fluxo guardar (ex.: {'{{resposta}}'}).</p>;
}

function TimeoutField({ value, onChange, label = 'Se não responder em (minutos)' }: { value: number | null; onChange: (v: number | null) => void; label?: string }) {
  return <Field label={label} hint="Vazio = espera sem prazo. Com prazo, aparece a saída “Sem resposta”.">{id => <Input id={id} inputMode="numeric" value={value ?? ''} placeholder="sem prazo" onChange={e => onChange(e.target.value ? Number(e.target.value.replace(/\D/g, '')) || null : null)} />}</Field>;
}

export function NodeConfig({ kind, config, onChange, options, onMediaUploaded }: {
  kind: BotNodeType; config: Record<string, any>; onChange: (c: Record<string, any>) => void; options: Options;
  onMediaUploaded: (id: string, info: { url: string; mime: string; filename: string | null }) => void;
}) {
  const toast = useToast();
  const set = (patch: Record<string, any>) => onChange({ ...config, ...patch });
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const def = BLOCKS[kind];

  async function upload(f: File | undefined) {
    if (!f) return;
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', f, f.name);
      const r = await api.upload<{ id: string; url: string; mime: string; filename: string }>('/api/chatbots/media', form);
      onMediaUploaded(r.id, { url: r.url, mime: r.mime, filename: r.filename });
      set({ mediaId: r.id });
    } catch (e) { toast('error', errorMessage(e)); } finally { setUploading(false); }
  }

  if (def.availableInPhase) return <p className="text-sm text-muted">Este bloco passa a funcionar na Fase {def.availableInPhase} (agentes de IA). Enquanto isso, a publicação recusa fluxos que o usem.</p>;

  switch (kind) {
    case 'start': return <p className="text-sm text-muted">Ligue a saída do Início ao primeiro bloco. O que dispara o fluxo (conversa nova, palavra-chave…) fica em <b>Configurações</b> no topo.</p>;
    case 'send_text': case 'add_note':
      return <div className="space-y-2"><Field label={kind === 'add_note' ? 'Nota (só a equipe vê)' : 'Mensagem'}>{id => <Textarea id={id} rows={6} value={config.text ?? ''} onChange={e => set({ text: e.target.value })} />}</Field><VarHint /></div>;
    case 'send_image': case 'send_document': case 'send_audio': {
      const m = config.mediaId ? options.media[config.mediaId] : null;
      const accept = kind === 'send_image' ? 'image/jpeg,image/png,image/webp' : kind === 'send_audio' ? 'audio/*' : '*/*';
      return (
        <div className="space-y-3">
          <input ref={fileRef} type="file" accept={accept} className="hidden" onChange={e => { void upload(e.target.files?.[0]); e.target.value = ''; }} />
          {m ? (kind === 'send_image' ? <img src={m.url} alt="" className="max-h-40 rounded-lg border border-border" /> : kind === 'send_audio' ? <audio src={m.url} controls className="w-full" /> : <p className="text-sm text-text">{m.filename ?? 'arquivo'}</p>)
            : config.mediaId ? <p className="text-xs text-danger">Arquivo não encontrado. Envie de novo.</p> : null}
          <Button size="sm" variant="secondary" icon={<Upload className="size-4" />} loading={uploading} onClick={() => fileRef.current?.click()}>{config.mediaId ? 'Trocar arquivo' : 'Enviar arquivo'}</Button>
          {kind !== 'send_audio' && <Field label="Legenda (opcional)">{id => <Textarea id={id} rows={3} value={config.caption ?? ''} onChange={e => set({ caption: e.target.value })} />}</Field>}
        </div>
      );
    }
    case 'menu':
      return (
        <div className="space-y-3">
          <Field label="Pergunta">{id => <Textarea id={id} rows={3} value={config.text ?? ''} onChange={e => set({ text: e.target.value })} />}</Field>
          <div>
            <p className="mb-1.5 text-[13px] font-medium text-text">Opções</p>
            <p className="mb-2 text-[11px] text-muted">O cliente responde o número, o texto da opção ou uma das palavras extras.</p>
            <div className="space-y-2">
              {(config.options ?? []).map((o: any, i: number) => (
                <div key={o.id} className="rounded-lg border border-border p-2">
                  <div className="flex items-center gap-2"><span className="w-5 text-sm font-semibold text-muted">{i + 1}</span>
                    <Input className="h-8" value={o.label} placeholder="Texto da opção" onChange={e => set({ options: config.options.map((x: any) => (x.id === o.id ? { ...x, label: e.target.value } : x)) })} />
                    <Button size="sm" variant="ghost" onClick={() => set({ options: config.options.filter((x: any) => x.id !== o.id) })} aria-label="Remover opção"><Trash2 className="size-4" /></Button></div>
                  <Input className="mt-1.5 h-8 text-xs" value={o.keywords ?? ''} placeholder="Palavras extras (vírgula): ex. preço, orçamento" onChange={e => set({ options: config.options.map((x: any) => (x.id === o.id ? { ...x, keywords: e.target.value } : x)) })} />
                </div>
              ))}
            </div>
            <Button size="sm" variant="secondary" className="mt-2" icon={<Plus className="size-4" />} onClick={() => set({ options: [...(config.options ?? []), { id: uid(), label: '', keywords: '' }] })}>Adicionar opção</Button>
          </div>
          <Field label="Se responder algo que não é opção">{id => <Input id={id} value={config.invalidText ?? ''} onChange={e => set({ invalidText: e.target.value })} />}</Field>
          <Field label="Tentativas antes da saída “Resposta inválida”">{id => <Input id={id} inputMode="numeric" value={config.maxRetries ?? 2} onChange={e => set({ maxRetries: Number(e.target.value.replace(/\D/g, '')) || 0 })} />}</Field>
          <Field label="Guardar a escolha na variável (opcional)">{id => <Input id={id} value={config.saveAs ?? ''} placeholder="ex.: assunto" onChange={e => set({ saveAs: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />}</Field>
          <TimeoutField value={config.timeoutMinutes} onChange={v => set({ timeoutMinutes: v })} />
        </div>
      );
    case 'ask':
      return (
        <div className="space-y-3">
          <Field label="Pergunta">{id => <Textarea id={id} rows={3} value={config.text ?? ''} onChange={e => set({ text: e.target.value })} />}</Field>
          <Field label="Guardar a resposta na variável">{id => <Input id={id} value={config.saveAs ?? ''} placeholder="ex.: email_cliente" onChange={e => set({ saveAs: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />}</Field>
          <Field label="Tipo de resposta esperada">{id => <Select id={id} value={config.validate ?? 'text'} onChange={e => set({ validate: e.target.value })}><option value="text">Qualquer texto</option><option value="number">Número</option><option value="email">E-mail</option><option value="phone">Telefone</option><option value="date">Data (DD/MM/AAAA)</option></Select>}</Field>
          <Field label="Se a resposta for inválida">{id => <Input id={id} value={config.invalidText ?? ''} onChange={e => set({ invalidText: e.target.value })} />}</Field>
          <Field label="Tentativas antes da saída “Resposta inválida”">{id => <Input id={id} inputMode="numeric" value={config.maxRetries ?? 2} onChange={e => set({ maxRetries: Number(e.target.value.replace(/\D/g, '')) || 0 })} />}</Field>
          <TimeoutField value={config.timeoutMinutes} onChange={v => set({ timeoutMinutes: v })} />
        </div>
      );
    case 'wait_reply':
      return <div className="space-y-3">
        <Field label="Guardar a resposta na variável (opcional)">{id => <Input id={id} value={config.saveAs ?? ''} onChange={e => set({ saveAs: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />}</Field>
        <TimeoutField value={config.timeoutMinutes} onChange={v => set({ timeoutMinutes: v })} />
      </div>;
    case 'rating':
      return <div className="space-y-3">
        <Field label="Pergunta">{id => <Textarea id={id} rows={2} value={config.text ?? ''} onChange={e => set({ text: e.target.value })} />}</Field>
        <Field label="Agradecimento">{id => <Input id={id} value={config.thanksText ?? ''} onChange={e => set({ thanksText: e.target.value })} />}</Field>
        <TimeoutField value={config.timeoutMinutes} onChange={v => set({ timeoutMinutes: v })} />
        <p className="text-[11px] text-muted">A nota (1 a 5) fica registrada e aparece nos relatórios (Fase 9). Também vira a variável {'{{avaliacao}}'}.</p>
      </div>;
    case 'set_variable':
      return <div className="space-y-3">
        <Field label="Nome da variável">{id => <Input id={id} value={config.name ?? ''} onChange={e => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} />}</Field>
        <Field label="Valor">{id => <Input id={id} value={config.value ?? ''} onChange={e => set({ value: e.target.value })} />}</Field><VarHint />
      </div>;
    case 'condition':
      return (
        <div className="space-y-3">
          <Field label="Combinar regras">{id => <Select id={id} value={config.match ?? 'all'} onChange={e => set({ match: e.target.value })}><option value="all">Todas precisam ser verdadeiras (E)</option><option value="any">Basta uma (OU)</option></Select>}</Field>
          {(config.rules ?? []).map((r: any, i: number) => {
            const upd = (patch: any) => set({ rules: config.rules.map((x: any, j: number) => (j === i ? { ...x, ...patch } : x)) });
            const boolSource = ['tag', 'has_purchase', 'is_registered'].includes(r.source);
            return (
              <div key={i} className="space-y-2 rounded-lg border border-border p-2">
                <div className="flex gap-1">
                  <Select className="h-8 text-xs" value={r.source} onChange={e => upd({ source: e.target.value, op: ['tag', 'has_purchase', 'is_registered'].includes(e.target.value) ? 'has' : 'equals', key: '', value: '' })}>
                    {Object.entries(CONDITION_SOURCES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </Select>
                  <Button size="sm" variant="ghost" onClick={() => set({ rules: config.rules.filter((_: any, j: number) => j !== i) })} aria-label="Remover regra"><Trash2 className="size-4" /></Button>
                </div>
                {r.source === 'variable' && <Input className="h-8 text-xs" placeholder="nome da variável" value={r.key ?? ''} onChange={e => upd({ key: e.target.value })} />}
                {r.source === 'contact' && <Select className="h-8 text-xs" value={r.key ?? ''} onChange={e => upd({ key: e.target.value })}><option value="">Campo…</option>
                  {[['name', 'Nome'], ['email', 'E-mail'], ['company', 'Empresa'], ['city', 'Cidade'], ['state', 'Estado'], ...options.fields.filter(f => f.entity === 'contact').map(f => [f.key, f.label])].map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>}
                <Select className="h-8 text-xs" value={r.op} onChange={e => upd({ op: e.target.value })}>
                  {(boolSource ? ['has', 'not_has'] : ['equals', 'not_equals', 'contains', 'not_contains', 'empty', 'not_empty', 'gt', 'lt']).map(o => <option key={o} value={o}>{CONDITION_OPS[o as keyof typeof CONDITION_OPS]}</option>)}
                </Select>
                {r.source === 'tag' ? <Select className="h-8 text-xs" value={r.value ?? ''} onChange={e => upd({ value: e.target.value })}><option value="">Etiqueta…</option>{options.tags.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>
                  : !boolSource && !['empty', 'not_empty'].includes(r.op) && <Input className="h-8 text-xs" placeholder="valor" value={r.value ?? ''} onChange={e => upd({ value: e.target.value })} />}
              </div>
            );
          })}
          <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => set({ rules: [...(config.rules ?? []), { source: 'variable', key: '', op: 'equals', value: '' }] })}>Adicionar regra</Button>
        </div>
      );
    case 'keyword':
      return (
        <div className="space-y-3">
          <p className="text-[11px] text-muted">Verifica a última mensagem do cliente (sem acento, maiúscula ou pontuação). Cada grupo vira uma saída.</p>
          {(config.groups ?? []).map((gr: any) => (
            <div key={gr.id} className="space-y-1.5 rounded-lg border border-border p-2">
              <div className="flex gap-1"><Input className="h-8 text-xs" placeholder="Nome da saída" value={gr.label} onChange={e => set({ groups: config.groups.map((x: any) => (x.id === gr.id ? { ...x, label: e.target.value } : x)) })} />
                <Button size="sm" variant="ghost" onClick={() => set({ groups: config.groups.filter((x: any) => x.id !== gr.id) })} aria-label="Remover grupo"><Trash2 className="size-4" /></Button></div>
              <Input className="h-8 text-xs" placeholder="palavras separadas por vírgula" value={gr.keywords} onChange={e => set({ groups: config.groups.map((x: any) => (x.id === gr.id ? { ...x, keywords: e.target.value } : x)) })} />
            </div>
          ))}
          <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => set({ groups: [...(config.groups ?? []), { id: uid(), label: '', keywords: '' }] })}>Adicionar grupo</Button>
        </div>
      );
    case 'add_tag': case 'remove_tag':
      return <Field label="Etiqueta">{id => <Select id={id} value={config.tagId ?? ''} onChange={e => set({ tagId: e.target.value || null })}><option value="">Escolha…</option>{options.tags.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</Select>}</Field>;
    case 'set_priority':
      return <Checkbox checked={config.value !== false} onChange={v => set({ value: v })} label="Marcar como prioritária" description="Desmarcado: tira a prioridade." />;
    case 'contact_info':
      return <p className="text-sm text-muted">Carrega os dados do contato nas variáveis <code>contato_nome</code>, <code>contato_email</code>, <code>contato_empresa</code>, <code>contato_cidade</code>, <code>contato_ja_comprou</code> e <code>contato_</code> + identificador de cada campo personalizado.</p>;
    case 'delay':
      return <div className="flex gap-2">
        <Field label="Esperar" className="flex-1">{id => <Input id={id} inputMode="numeric" value={config.amount ?? ''} onChange={e => set({ amount: Number(e.target.value.replace(/\D/g, '')) || 0 })} />}</Field>
        <Field label="Unidade" className="flex-1">{id => <Select id={id} value={config.unit ?? 'seconds'} onChange={e => set({ unit: e.target.value })}><option value="seconds">segundos</option><option value="minutes">minutos</option><option value="hours">horas</option><option value="days">dias</option></Select>}</Field>
      </div>;
    case 'check_hours':
      return (
        <div className="space-y-3">
          <Field label="Usar o horário">{id => <Select id={id} value={config.mode ?? 'custom'} onChange={e => set({ mode: e.target.value })}><option value="custom">Personalizado (abaixo)</option><option value="department">De um departamento</option></Select>}</Field>
          {config.mode === 'department' ? <Field label="Departamento">{id => <Select id={id} value={config.departmentId ?? ''} onChange={e => set({ departmentId: e.target.value || null })}><option value="">Escolha…</option>{options.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field> : (
            <div className="space-y-1.5">
              {DAYS.map((label, i) => {
                const k = String(i);
                const range = config.hours?.[k]?.[0];
                const setHours = (v: [string, string] | null) => { const h = { ...(config.hours ?? {}) }; if (v) h[k] = [v]; else delete h[k]; set({ hours: h }); };
                return (
                  <div key={k} className="flex items-center gap-1.5 text-xs">
                    <span className="w-8 text-muted">{label}</span>
                    <input type="checkbox" className="size-6 shrink-0 accent-[var(--primary)]" checked={!!range} onChange={e => setHours(e.target.checked ? ['08:00', '18:00'] : null)} aria-label={label} />
                    {range ? <><Input type="time" className="h-7 w-24 text-xs" value={range[0]} onChange={e => setHours([e.target.value, range[1]])} /><span>às</span><Input type="time" className="h-7 w-24 text-xs" value={range[1]} onChange={e => setHours([range[0], e.target.value])} /></> : <span className="text-muted">fechado</span>}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      );
    case 'check_weekday':
      return <div className="flex flex-wrap gap-2">{DAYS.map((d, i) => <Checkbox key={d} label={d} checked={(config.days ?? []).includes(i)} onChange={v => set({ days: v ? [...(config.days ?? []), i].sort() : (config.days ?? []).filter((x: number) => x !== i) })} />)}</div>;
    case 'run_flow':
      return <Field label="Continuar no fluxo" hint="Só fluxos publicados podem ser chamados.">{id => <Select id={id} value={config.chatbotId ?? ''} onChange={e => set({ chatbotId: e.target.value || null })}><option value="">Escolha…</option>{options.chatbots.map(c => <option key={c.id} value={c.id} disabled={!c.published}>{c.name}{c.published ? '' : ' (não publicado)'}</option>)}</Select>}</Field>;
    case 'transfer_department':
      return <div className="space-y-3">
        <Field label="Departamento">{id => <Select id={id} value={config.departmentId ?? ''} onChange={e => set({ departmentId: e.target.value || null })}><option value="">Escolha…</option>{options.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field>
        <Field label="Mensagem ao cliente (opcional)" hint="Vazio = usa a mensagem de transferência das configurações.">{id => <Textarea id={id} rows={2} value={config.message ?? ''} onChange={e => set({ message: e.target.value })} />}</Field>
      </div>;
    case 'transfer_agent':
      return <div className="space-y-3">
        <Field label="Atendente" hint="Vazio = o próximo disponível do departamento.">{id => <Select id={id} value={config.userId ?? ''} onChange={e => set({ userId: e.target.value || null })}><option value="">Próximo disponível</option>{options.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</Select>}</Field>
        <Field label="Departamento">{id => <Select id={id} value={config.departmentId ?? ''} onChange={e => set({ departmentId: e.target.value || null })}><option value="">Nenhum</option>{options.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field>
        <Field label="Mensagem ao cliente (opcional)">{id => <Textarea id={id} rows={2} value={config.message ?? ''} onChange={e => set({ message: e.target.value })} />}</Field>
      </div>;
    case 'transfer_ai':
      return <div className="space-y-3">
        {options.aiAgents.length === 0 && <p className="rounded-lg bg-surface-2 p-3 text-[13px] text-muted">Nenhum agente de IA criado ainda (menu Inteligência Artificial), ou o plano não inclui IA.</p>}
        <Field label="Agente de IA">{id => <Select id={id} value={config.agentId ?? ''} onChange={e => set({ agentId: e.target.value || null })}><option value="">Escolha…</option>{options.aiAgents.map(a => <option key={a.id} value={a.id} disabled={!a.active}>{a.name}{a.active ? '' : ' (desativado)'}</option>)}</Select>}</Field>
        <Field label="Mensagem ao cliente (opcional)" hint="Sem mensagem, o agente responde direto a última mensagem do cliente.">{id => <Textarea id={id} rows={2} value={config.message ?? ''} onChange={e => set({ message: e.target.value })} />}</Field>
      </div>;
    case 'close':
      return <Field label="Mensagem de despedida (opcional)">{id => <Textarea id={id} rows={3} value={config.message ?? ''} onChange={e => set({ message: e.target.value })} />}</Field>;
    default: return null;
  }
}
