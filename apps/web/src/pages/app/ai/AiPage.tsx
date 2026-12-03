import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, Bot, FileText, Globe, KeyRound, Link2, ListChecks, MessageSquareText, Pencil, Plus, Search, Send, Sparkles, Trash2, Upload, Zap } from 'lucide-react';
import { api, errorMessage } from '../../../lib/api';
import {
  Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Switch, Tabs, Textarea, cx, useToast,
} from '../../../components/ui';

// ---------------------------------------------------------------- tipos
interface Provider { id: string; name: string; type: ProviderType; baseUrl: string | null; defaultModel: string; hasKey: boolean; keyHint: string | null }
type ProviderType = 'gemini' | 'openai_compat' | 'anthropic' | 'mock';
interface CatalogItem { type: ProviderType; label: string; defaultModel: string; models: string[]; baseUrl: string | null; needsKey: boolean }
interface KB { id: string; name: string; description: string; documents: number; chars: number; updatedAt: string }
interface Doc { id: string; kind: 'text' | 'qa' | 'file' | 'url'; title: string; source: string | null; chars: number; chunks: number; createdAt: string }
type Hours = Partial<Record<'0' | '1' | '2' | '3' | '4' | '5' | '6', [string, string][]>>;
interface AgentForm {
  name: string; description: string; active: boolean; providerId: string | null; model: string; temperature: number; maxOutputTokens: number;
  personality: string; tone: string; language: string; objective: string; instructions: string; restrictions: string;
  maxReplies: number; replyDelaySeconds: number; hoursMode: 'always' | 'inside' | 'outside'; businessHours: Hours | null;
  knowledgeBaseIds: string[]; handoff: { keywords: string; departmentId: string | null; userId: string | null; message: string; onUnknown: boolean };
  autoStart: boolean; connectionIds: string[];
}
interface Agent extends AgentForm { id: string; providerName: string | null; activeConversations: number }
interface Usage {
  monthTokens: number; monthLimit: number | null;
  byDay: { day: string; input: number; output: number; calls: number; errors: number }[];
  byAgent: { agentId: string | null; name: string; tokens: number; calls: number; replies: number; transfers: number; errors: number; avgLatencyMs: number | null }[];
  recentErrors: { at: string; error: string; agent: string | null }[];
}

const fmt = (n: number) => n.toLocaleString('pt-BR');
const DAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

type Tab = 'agents' | 'knowledge' | 'providers' | 'usage';

export function AiPage() {
  const [tab, setTab] = useState<Tab>('agents');
  return (
    <div className="animate-in">
      <PageHeader title="Inteligência Artificial" description="Agentes que respondem no WhatsApp com a base de conhecimento da sua empresa e passam para pessoas quando precisa." />
      <div className="mb-4">
        <Tabs value={tab} onChange={setTab} items={[
          { value: 'agents', label: 'Agentes', icon: <Bot className="size-4" /> },
          { value: 'knowledge', label: 'Base de conhecimento', icon: <BookOpen className="size-4" /> },
          { value: 'providers', label: 'Provedores', icon: <KeyRound className="size-4" /> },
          { value: 'usage', label: 'Consumo', icon: <Zap className="size-4" /> },
        ]} />
      </div>
      {tab === 'agents' && <AgentsTab onNeedProvider={() => setTab('providers')} />}
      {tab === 'knowledge' && <KnowledgeTab />}
      {tab === 'providers' && <ProvidersTab />}
      {tab === 'usage' && <UsageTab />}
    </div>
  );
}

// ================================================================ agentes
function AgentsTab({ onNeedProvider }: { onNeedProvider: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['ai-agents'], queryFn: () => api.get<{ agents: Agent[] }>('/api/ai/agents') });
  const providers = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<{ providers: Provider[] }>('/api/ai/providers') });
  const [editing, setEditing] = useState<Agent | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Agent | null>(null);
  const del = useMutation({
    mutationFn: (a: Agent) => api.del(`/api/ai/agents/${a.id}`),
    onSuccess: () => { setDeleting(null); void qc.invalidateQueries({ queryKey: ['ai-agents'] }); toast('success', 'Agente excluído.'); },
    onError: e => { setDeleting(null); toast('error', errorMessage(e)); },
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data?.agents ?? [];
  const noProvider = providers.data && providers.data.providers.length === 0;
  return (
    <>
      {noProvider && (
        <Card className="mb-4 flex flex-wrap items-center gap-3 p-4">
          <KeyRound className="size-5 text-warning" />
          <p className="flex-1 text-sm text-muted">Antes de criar um agente, cadastre um provedor de IA com a chave da sua empresa (Google Gemini e Groq têm camada gratuita).</p>
          <Button size="sm" onClick={onNeedProvider}>Cadastrar provedor</Button>
        </Card>
      )}
      <div className="mb-3 flex justify-end"><Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo agente</Button></div>
      {list.length === 0 ? (
        <Card><EmptyState icon={<Sparkles className="size-5" />} title="Nenhum agente de IA" description="Crie um agente, ligue uma base de conhecimento e teste antes de colocar no atendimento." /></Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {list.map(a => (
            <Card key={a.id} className="flex flex-col p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold text-text">{a.name}</p>
                  <p className="line-clamp-2 text-[13px] text-muted">{a.description || a.objective || 'Sem descrição'}</p>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(a)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => setDeleting(a)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>
              </div>
              <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
                <Badge tone={a.active ? 'success' : 'neutral'}>{a.active ? 'Ativo' : 'Desativado'}</Badge>
                {a.autoStart && <Badge tone="primary">Assume conversas novas</Badge>}
                <Badge>{a.providerName ?? 'sem provedor'}{a.model ? ` · ${a.model}` : ''}</Badge>
                {a.knowledgeBaseIds.length > 0 && <Badge><BookOpen className="size-3" />{a.knowledgeBaseIds.length} base(s)</Badge>}
                <span className="ml-auto text-[11px] text-muted">{a.activeConversations} conversa(s) agora</span>
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <AgentModal agent={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} danger confirmLabel="Excluir" loading={del.isPending} onConfirm={() => deleting && del.mutate(deleting)}
        title="Excluir agente" message={<>Excluir <b className="text-text">{deleting?.name}</b>? As conversas que ele atende agora voltam para a fila das pessoas.</>} />
    </>
  );
}

const EMPTY_AGENT: AgentForm = {
  name: '', description: '', active: true, providerId: null, model: '', temperature: 0.4, maxOutputTokens: 600,
  personality: 'Simpática, paciente e objetiva.', tone: 'cordial', language: 'português do Brasil', objective: '', instructions: '', restrictions: '',
  maxReplies: 20, replyDelaySeconds: 4, hoursMode: 'always', businessHours: null, knowledgeBaseIds: [],
  handoff: { keywords: 'atendente, humano, pessoa', departmentId: null, userId: null, message: 'Certo! Vou te passar para um atendente.', onUnknown: true },
  autoStart: false, connectionIds: [],
};

function AgentModal({ agent, onClose }: { agent: Agent | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState<AgentForm>(() => (agent ? { ...EMPTY_AGENT, ...agent, handoff: { ...EMPTY_AGENT.handoff, ...agent.handoff } } : EMPTY_AGENT));
  const [section, setSection] = useState<'perfil' | 'conhecimento' | 'regras' | 'testar'>('perfil');
  const set = (p: Partial<AgentForm>) => setF(v => ({ ...v, ...p }));
  const setHandoff = (p: Partial<AgentForm['handoff']>) => setF(v => ({ ...v, handoff: { ...v.handoff, ...p } }));
  const providers = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<{ providers: Provider[] }>('/api/ai/providers') });
  const catalog = useQuery({ queryKey: ['ai-catalog'], queryFn: () => api.get<{ providers: CatalogItem[] }>('/api/ai/catalog') });
  const kbs = useQuery({ queryKey: ['ai-kbs'], queryFn: () => api.get<{ knowledgeBases: KB[] }>('/api/ai/knowledge-bases') });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string }[] }>('/api/departments') });
  const people = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: { id: string; name: string }[] }>('/api/agents') });
  const conns = useQuery({ queryKey: ['wa-connections'], queryFn: () => api.get<{ connections: { id: string; name: string; phone: string | null }[] }>('/api/whatsapp/connections') });
  const provider = providers.data?.providers.find(p => p.id === f.providerId);
  const models = catalog.data?.providers.find(c => c.type === provider?.type)?.models ?? [];

  const save = useMutation({
    mutationFn: () => (agent ? api.put(`/api/ai/agents/${agent.id}`, f) : api.post('/api/ai/agents', f)),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['ai-agents'] }); void qc.invalidateQueries({ queryKey: ['ai-agent-options'] }); toast('success', 'Agente salvo.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });

  const toggleHours = (day: string, on: boolean) => {
    const h: Hours = { ...(f.businessHours ?? {}) };
    if (on) h[day as keyof Hours] = [['08:00', '18:00']]; else delete h[day as keyof Hours];
    set({ businessHours: h });
  };
  const setRange = (day: string, idx: 0 | 1, value: string) => {
    const h: Hours = { ...(f.businessHours ?? {}) };
    const cur = h[day as keyof Hours]?.[0] ?? ['08:00', '18:00'];
    const next: [string, string] = idx === 0 ? [value, cur[1]] : [cur[0], value];
    h[day as keyof Hours] = [next];
    set({ businessHours: h });
  };

  return (
    <Modal open onClose={onClose} size="lg" title={agent ? `Agente: ${agent.name}` : 'Novo agente de IA'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={f.name.trim().length < 2} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="mb-4 flex flex-wrap gap-1">
        {([['perfil', 'Perfil'], ['conhecimento', 'Conhecimento'], ['regras', 'Regras e horário'], ['testar', 'Testar']] as const).map(([k, l]) => (
          <button key={k} aria-pressed={section === k} onClick={() => setSection(k)} className={cx('rounded-lg px-3 py-1.5 text-[13px] font-medium', section === k ? 'bg-primary text-white' : 'text-muted hover:bg-surface-2')}>{l}</button>
        ))}
      </div>

      {section === 'perfil' && (
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Nome">{id => <Input id={id} value={f.name} onChange={e => set({ name: e.target.value })} placeholder="Ex.: Lia" />}</Field>
          <div className="flex items-end pb-2"><Switch checked={f.active} onChange={v => set({ active: v })} label="Agente ativo" /></div>
          <Field label="Descrição" className="md:col-span-2">{id => <Input id={id} value={f.description} onChange={e => set({ description: e.target.value })} placeholder="Assistente da loja que tira dúvidas de produtos e prazos" />}</Field>
          <Field label="Provedor de IA">{id => (
            <Select id={id} value={f.providerId ?? ''} onChange={e => set({ providerId: e.target.value || null, model: '' })}>
              <option value="">Escolha…</option>
              {providers.data?.providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </Select>
          )}</Field>
          <Field label="Modelo" hint={provider ? `Vazio = padrão do provedor (${provider.defaultModel}).` : undefined}>{id => (
            <>
              <Input id={id} list="ai-models" value={f.model} onChange={e => set({ model: e.target.value })} placeholder={provider?.defaultModel ?? ''} />
              <datalist id="ai-models">{models.map(m => <option key={m} value={m} />)}</datalist>
            </>
          )}</Field>
          <Field label="Personalidade">{id => <Input id={id} value={f.personality} onChange={e => set({ personality: e.target.value })} />}</Field>
          <Field label="Tom de voz">{id => (
            <Select id={id} value={f.tone} onChange={e => set({ tone: e.target.value })}>
              {['cordial', 'formal', 'informal e descontraído', 'técnico', 'vendedor e entusiasmado'].map(t => <option key={t} value={t}>{t}</option>)}
            </Select>
          )}</Field>
          <Field label="Idioma">{id => <Input id={id} value={f.language} onChange={e => set({ language: e.target.value })} />}</Field>
          <Field label="Criatividade (temperatura)" hint="0 = respostas mais previsíveis. Alguns modelos (Claude atuais) ignoram.">{id => <Input id={id} type="number" min={0} max={2} step={0.1} value={f.temperature} onChange={e => set({ temperature: Number(e.target.value) })} />}</Field>
          <Field label="Objetivo" className="md:col-span-2">{id => <Textarea id={id} rows={2} value={f.objective} onChange={e => set({ objective: e.target.value })} placeholder="Tirar dúvidas sobre conserto de celulares e agendar a visita à loja." />}</Field>
          <Field label="Instruções" className="md:col-span-2" hint="Como o agente deve agir: o que perguntar, que informações coletar, como encerrar.">{id => <Textarea id={id} rows={5} value={f.instructions} onChange={e => set({ instructions: e.target.value })} />}</Field>
          <Field label="O que o agente nunca deve fazer" className="md:col-span-2">{id => <Textarea id={id} rows={3} value={f.restrictions} onChange={e => set({ restrictions: e.target.value })} placeholder="Não prometer prazos que não estão na base. Não dar descontos." />}</Field>
        </div>
      )}

      {section === 'conhecimento' && (
        <div className="space-y-3">
          <p className="text-sm text-muted">Antes de cada resposta, o agente busca nas bases escolhidas os trechos mais parecidos com a pergunta do cliente.</p>
          {(kbs.data?.knowledgeBases ?? []).length === 0 && <p className="rounded-lg bg-surface-2 p-3 text-sm text-muted">Nenhuma base criada. Use a aba "Base de conhecimento".</p>}
          {kbs.data?.knowledgeBases.map(k => (
            <Checkbox key={k.id} checked={f.knowledgeBaseIds.includes(k.id)} label={k.name} description={`${k.documents} documento(s) · ${fmt(k.chars)} caracteres`}
              onChange={v => set({ knowledgeBaseIds: v ? [...f.knowledgeBaseIds, k.id] : f.knowledgeBaseIds.filter(x => x !== k.id) })} />
          ))}
          <Checkbox checked={f.handoff.onUnknown} onChange={v => setHandoff({ onUnknown: v })} label="Sem a informação na base, passar para um atendente"
            description="Desligado: o agente diz que não sabe e oferece ajuda com outra coisa. Em nenhum caso ele inventa." />
        </div>
      )}

      {section === 'regras' && (
        <div className="space-y-5">
          <div className="grid gap-3 md:grid-cols-2">
            <Checkbox checked={f.autoStart} onChange={v => set({ autoStart: v })} label="Assumir conversas novas" description="Quando nenhum chatbot começa, este agente atende a primeira mensagem." />
            <Field label="Números de WhatsApp" hint="Nenhum marcado = todos.">{() => (
              <div className="space-y-1">{conns.data?.connections.map(c => (
                <Checkbox key={c.id} checked={f.connectionIds.includes(c.id)} label={c.name} description={c.phone ?? undefined}
                  onChange={v => set({ connectionIds: v ? [...f.connectionIds, c.id] : f.connectionIds.filter(x => x !== c.id) })} />
              ))}</div>
            )}</Field>
            <Field label="Respostas máximas por conversa" hint="Depois disso, passa para uma pessoa.">{id => <Input id={id} type="number" min={1} max={200} value={f.maxReplies} onChange={e => set({ maxReplies: Number(e.target.value) })} />}</Field>
            <Field label="Esperar antes de responder (segundos)" hint="Junta mensagens seguidas do cliente numa resposta só.">{id => <Input id={id} type="number" min={0} max={60} value={f.replyDelaySeconds} onChange={e => set({ replyDelaySeconds: Number(e.target.value) })} />}</Field>
            <Field label="Tamanho máximo da resposta (tokens)">{id => <Input id={id} type="number" min={100} max={4000} value={f.maxOutputTokens} onChange={e => set({ maxOutputTokens: Number(e.target.value) })} />}</Field>
          </div>

          <Card className="p-4">
            <p className="mb-2 text-sm font-semibold">Passar para pessoas</p>
            <div className="grid gap-3 md:grid-cols-2">
              <Field label="Palavras que pedem atendente" hint="Separadas por vírgula. Transferem na hora, sem chamar a IA.">{id => <Input id={id} value={f.handoff.keywords} onChange={e => setHandoff({ keywords: e.target.value })} />}</Field>
              <Field label="Mensagem ao transferir">{id => <Input id={id} value={f.handoff.message} onChange={e => setHandoff({ message: e.target.value })} />}</Field>
              <Field label="Departamento" hint="Vazio = departamento da conversa ou o padrão.">{id => (
                <Select id={id} value={f.handoff.departmentId ?? ''} onChange={e => setHandoff({ departmentId: e.target.value || null })}>
                  <option value="">Automático</option>{depts.data?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
              )}</Field>
              <Field label="Atendente específico">{id => (
                <Select id={id} value={f.handoff.userId ?? ''} onChange={e => setHandoff({ userId: e.target.value || null })}>
                  <option value="">Próximo disponível</option>{people.data?.agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                </Select>
              )}</Field>
            </div>
          </Card>

          <Card className="p-4">
            <p className="mb-2 text-sm font-semibold">Horário do agente</p>
            <Select className="mb-3 max-w-sm" value={f.hoursMode} onChange={e => {
              const mode = e.target.value as AgentForm['hoursMode'];
              set({ hoursMode: mode, businessHours: mode === 'always' ? f.businessHours : f.businessHours ?? { 1: [['08:00', '18:00']], 2: [['08:00', '18:00']], 3: [['08:00', '18:00']], 4: [['08:00', '18:00']], 5: [['08:00', '18:00']] } });
            }}>
              <option value="always">Responde sempre</option>
              <option value="inside">Só dentro do horário abaixo</option>
              <option value="outside">Só fora do horário abaixo (quando a equipe não está)</option>
            </Select>
            {f.hoursMode !== 'always' && (
              <div className="space-y-1.5">
                {DAYS.map((d, i) => {
                  const r = f.businessHours?.[String(i) as keyof Hours]?.[0];
                  return (
                    <div key={d} className="flex items-center gap-2 text-sm">
                      <label className="flex w-20 items-center gap-2"><input type="checkbox" checked={!!r} onChange={e => toggleHours(String(i), e.target.checked)} />{d}</label>
                      {r && <><Input type="time" className="w-32" value={r[0]} onChange={e => setRange(String(i), 0, e.target.value)} /><span className="text-muted">às</span><Input type="time" className="w-32" value={r[1]} onChange={e => setRange(String(i), 1, e.target.value)} /></>}
                    </div>
                  );
                })}
                <p className="pt-1 text-[12px] text-muted">Fora do período em que o agente responde, a conversa vai para a fila das pessoas.</p>
              </div>
            )}
          </Card>
        </div>
      )}

      {section === 'testar' && (agent ? <AgentTester agentId={agent.id} draft={f} /> : <p className="text-sm text-muted">Salve o agente para testar.</p>)}
    </Modal>
  );
}

function AgentTester({ agentId, draft }: { agentId: string; draft: AgentForm }) {
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; content: string; meta?: string; sources?: { title: string; excerpt: string }[] }[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function send() {
    if (!text.trim()) return;
    const next = [...messages, { role: 'user' as const, content: text.trim() }];
    setMessages(next); setText(''); setBusy(true); setError(null);
    try {
      const r = await api.post<{ reply: string; action: string; reason: string; refused: boolean; model: string; latencyMs: number; usage: { input: number; output: number }; sources: { title: string; excerpt: string }[] }>(
        `/api/ai/agents/${agentId}/test`, { messages: next.map(m => ({ role: m.role, content: m.content })), draft },
      );
      const action = r.refused ? 'o modelo recusou → passaria para uma pessoa' : r.action === 'transfer' ? `passaria para uma pessoa (${r.reason || 'sem motivo'})` : r.action === 'close' ? 'encerraria a conversa' : '';
      setMessages([...next, { role: 'assistant', content: r.reply || '(sem texto)', meta: `${r.model} · ${(r.latencyMs / 1000).toFixed(1)} s · ${fmt(r.usage.input + r.usage.output)} tokens${action ? ` · ${action}` : ''}`, sources: r.sources }]);
    } catch (e) { setError(errorMessage(e)); setMessages(messages); } finally { setBusy(false); }
  }
  return (
    <div>
      <p className="mb-2 text-[13px] text-muted">Converse como se fosse o cliente. Usa as alterações ainda não salvas, não envia nada pelo WhatsApp e conta no consumo de tokens.</p>
      <div className="h-80 space-y-2 overflow-y-auto rounded-lg border border-border bg-surface-2 p-3">
        {messages.length === 0 && <p className="pt-24 text-center text-sm text-muted">Mande uma pergunta que um cliente faria.</p>}
        {messages.map((m, i) => (
          <div key={i} className={cx('max-w-[85%] rounded-lg px-3 py-2 text-sm', m.role === 'user' ? 'ml-auto bg-primary text-white' : 'bg-surface text-text')}>
            <p className="whitespace-pre-wrap">{m.content}</p>
            {m.meta && <p className="mt-1 text-[11px] text-muted">{m.meta}</p>}
            {m.sources && m.sources.length > 0 && <p className="mt-1 text-[11px] text-muted">Fontes: {m.sources.map(s => s.title).join(', ')}</p>}
          </div>
        ))}
        {busy && <p className="text-[13px] text-muted">Pensando…</p>}
      </div>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
      <div className="mt-2 flex gap-2">
        <Input value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !busy) void send(); }} placeholder="Mensagem do cliente" />
        <Button icon={<Send className="size-4" />} loading={busy} onClick={() => void send()}>Enviar</Button>
        {messages.length > 0 && <Button variant="secondary" onClick={() => setMessages([])}>Limpar</Button>}
      </div>
    </div>
  );
}

// ================================================================ base de conhecimento
function KnowledgeTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['ai-kbs'], queryFn: () => api.get<{ knowledgeBases: KB[] }>('/api/ai/knowledge-bases') });
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const create = useMutation({
    mutationFn: () => api.post<{ id: string }>('/api/ai/knowledge-bases', { name }),
    onSuccess: r => { setCreating(false); setName(''); setSelected(r.id); void qc.invalidateQueries({ queryKey: ['ai-kbs'] }); },
    onError: e => toast('error', errorMessage(e)),
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const list = q.data?.knowledgeBases ?? [];
  const current = list.find(k => k.id === selected) ?? list[0] ?? null;
  return (
    <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
      <Card className="p-2">
        {list.map(k => (
          <button key={k.id} onClick={() => setSelected(k.id)} className={cx('w-full rounded-lg px-3 py-2 text-left', current?.id === k.id ? 'bg-surface-2' : 'hover:bg-surface-2')}>
            <p className="text-sm font-medium text-text">{k.name}</p>
            <p className="text-[12px] text-muted">{k.documents} doc(s) · {fmt(k.chars)} caracteres</p>
          </button>
        ))}
        <div className="p-1 pt-2">
          {creating ? (
            <div className="space-y-2">
              <Input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Ex.: Produtos e preços" onKeyDown={e => { if (e.key === 'Enter' && name.trim().length >= 2) create.mutate(); }} />
              <div className="flex gap-2"><Button size="sm" loading={create.isPending} disabled={name.trim().length < 2} onClick={() => create.mutate()}>Criar</Button><Button size="sm" variant="ghost" onClick={() => setCreating(false)}>Cancelar</Button></div>
            </div>
          ) : <Button size="sm" variant="secondary" className="w-full" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Nova base</Button>}
        </div>
      </Card>
      {current ? <KbDetail kb={current} onDeleted={() => setSelected(null)} /> : (
        <Card><EmptyState icon={<BookOpen className="size-5" />} title="Nenhuma base de conhecimento" description="Junte aqui o que o agente precisa saber: preços, prazos, políticas, perguntas frequentes, PDFs e páginas do seu site." /></Card>
      )}
    </div>
  );
}

function KbDetail({ kb, onDeleted }: { kb: KB; onDeleted: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const docs = useQuery({ queryKey: ['ai-docs', kb.id], queryFn: () => api.get<{ documents: Doc[] }>(`/api/ai/knowledge-bases/${kb.id}/documents`) });
  const [adding, setAdding] = useState<'text' | 'qa' | 'url' | null>(null);
  const [editingDoc, setEditingDoc] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<{ title: string; content: string }[] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['ai-docs', kb.id] }); void qc.invalidateQueries({ queryKey: ['ai-kbs'] }); };
  const upload = useMutation({
    mutationFn: (file: File) => { const fd = new FormData(); fd.append('file', file); return api.upload<{ chunks: number }>(`/api/ai/knowledge-bases/${kb.id}/upload`, fd); },
    onSuccess: r => { refresh(); toast('success', `Arquivo lido (${r.chunks} trecho(s)).`); },
    onError: e => toast('error', errorMessage(e)),
  });
  const delDoc = useMutation({ mutationFn: (id: string) => api.del(`/api/ai/documents/${id}`), onSuccess: refresh, onError: e => toast('error', errorMessage(e)) });
  const delKb = useMutation({
    mutationFn: () => api.del(`/api/ai/knowledge-bases/${kb.id}`),
    onSuccess: () => { setConfirmDelete(false); void qc.invalidateQueries({ queryKey: ['ai-kbs'] }); onDeleted(); },
    onError: e => toast('error', errorMessage(e)),
  });
  async function runSearch() {
    if (!search.trim()) return;
    try { setResults((await api.get<{ results: { title: string; content: string }[] }>(`/api/ai/knowledge-bases/${kb.id}/search?q=${encodeURIComponent(search)}`)).results); } catch (e) { toast('error', errorMessage(e)); }
  }
  const ICON = { text: FileText, qa: ListChecks, file: Upload, url: Globe } as const;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader title={kb.name} description="Documentos que o agente consulta." actions={
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" icon={<FileText className="size-4" />} onClick={() => setAdding('text')}>Texto</Button>
            <Button size="sm" variant="secondary" icon={<ListChecks className="size-4" />} onClick={() => setAdding('qa')}>Perguntas</Button>
            <Button size="sm" variant="secondary" icon={<Link2 className="size-4" />} onClick={() => setAdding('url')}>Página</Button>
            <Button size="sm" variant="secondary" icon={<Upload className="size-4" />} loading={upload.isPending} onClick={() => fileRef.current?.click()}>Arquivo</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} aria-label="Excluir base"><Trash2 className="size-4" /></Button>
            <input ref={fileRef} type="file" hidden accept=".pdf,.docx,.txt,.md,.csv,.html,.htm" onChange={e => { const file = e.target.files?.[0]; if (file) upload.mutate(file); e.target.value = ''; }} />
          </div>
        } />
        <div className="divide-y divide-border">
          {docs.isLoading ? <LoadingBlock /> : (docs.data?.documents ?? []).length === 0 ? (
            <p className="p-6 text-center text-sm text-muted">Nenhum documento. Adicione textos, perguntas frequentes, PDFs (até 10 MB) ou páginas do seu site.</p>
          ) : docs.data!.documents.map(d => {
            const Icon = ICON[d.kind];
            return (
              <div key={d.id} className="flex items-center gap-3 px-4 py-2.5">
                <Icon className="size-4 shrink-0 text-muted" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-text">{d.title}</p>
                  <p className="truncate text-[12px] text-muted">{d.source ? `${d.source} · ` : ''}{fmt(d.chars)} caracteres · {d.chunks} trecho(s)</p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setEditingDoc(d.id)} aria-label="Editar"><Pencil className="size-4" /></Button>
                <Button size="sm" variant="ghost" onClick={() => delDoc.mutate(d.id)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
              </div>
            );
          })}
        </div>
      </Card>
      <Card className="p-4">
        <p className="mb-2 text-sm font-semibold">Testar a busca</p>
        <div className="flex gap-2">
          <div className="relative flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input className="pl-9" value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void runSearch(); }} placeholder="Escreva como um cliente perguntaria" /></div>
          <Button variant="secondary" disabled={!search.trim()} onClick={() => void runSearch()}>Buscar</Button>
        </div>
        {results && (results.length === 0 ? <p className="mt-3 text-sm text-muted">Nada encontrado: o agente não teria informação para essa pergunta.</p> : (
          <div className="mt-3 space-y-2">{results.map((r, i) => <div key={i} className="rounded-lg bg-surface-2 p-3"><p className="text-[12px] font-semibold text-muted">{r.title}</p><p className="whitespace-pre-wrap text-[13px] text-text">{r.content}</p></div>)}</div>
        ))}
      </Card>
      {adding && <AddDocModal kbId={kb.id} kind={adding} onClose={() => setAdding(null)} onDone={refresh} />}
      {editingDoc && <EditDocModal docId={editingDoc} onClose={() => setEditingDoc(null)} onDone={refresh} />}
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} danger confirmLabel="Excluir" loading={delKb.isPending} onConfirm={() => delKb.mutate()}
        title="Excluir base" message={<>Excluir <b className="text-text">{kb.name}</b> e todos os documentos? Os agentes que a usam deixam de consultá-la.</>} />
    </div>
  );
}

function AddDocModal({ kbId, kind, onClose, onDone }: { kbId: string; kind: 'text' | 'qa' | 'url'; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [url, setUrl] = useState('');
  const [items, setItems] = useState([{ question: '', answer: '' }]);
  const save = useMutation({
    mutationFn: () => api.post<{ chunks: number }>(`/api/ai/knowledge-bases/${kbId}/documents`,
      kind === 'text' ? { kind, title, content } : kind === 'url' ? { kind, url } : { kind, title: title || 'Perguntas e respostas', items: items.filter(i => i.question.trim() && i.answer.trim()) }),
    onSuccess: r => { toast('success', `Adicionado (${r.chunks} trecho(s)).`); onDone(); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const titleText = { text: 'Adicionar texto', qa: 'Perguntas e respostas', url: 'Importar página' }[kind];
  return (
    <Modal open onClose={onClose} size="lg" title={titleText} footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Adicionar</Button></>}>
      {kind === 'url' && <Field label="Endereço da página" hint="O texto da página é copiado agora. Se o site mudar, importe de novo.">{id => <Input id={id} value={url} onChange={e => setUrl(e.target.value)} placeholder="https://seusite.com.br/perguntas-frequentes" />}</Field>}
      {kind !== 'url' && <Field label="Título" className="mb-3">{id => <Input id={id} value={title} onChange={e => setTitle(e.target.value)} placeholder={kind === 'qa' ? 'Perguntas frequentes' : 'Ex.: Política de garantia'} />}</Field>}
      {kind === 'text' && <Field label="Conteúdo">{id => <Textarea id={id} rows={12} value={content} onChange={e => setContent(e.target.value)} />}</Field>}
      {kind === 'qa' && (
        <div className="space-y-3">
          {items.map((it, i) => (
            <div key={i} className="grid gap-2 rounded-lg border border-border p-3">
              <Input value={it.question} onChange={e => setItems(items.map((x, j) => (j === i ? { ...x, question: e.target.value } : x)))} placeholder="Pergunta do cliente" />
              <Textarea rows={2} value={it.answer} onChange={e => setItems(items.map((x, j) => (j === i ? { ...x, answer: e.target.value } : x)))} placeholder="Resposta" />
              {items.length > 1 && <button className="justify-self-end text-[12px] text-danger" onClick={() => setItems(items.filter((_, j) => j !== i))}>Remover</button>}
            </div>
          ))}
          <Button size="sm" variant="secondary" icon={<Plus className="size-4" />} onClick={() => setItems([...items, { question: '', answer: '' }])}>Outra pergunta</Button>
        </div>
      )}
    </Modal>
  );
}

function EditDocModal({ docId, onClose, onDone }: { docId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['ai-doc', docId], queryFn: () => api.get<{ title: string; content: string }>(`/api/ai/documents/${docId}`) });
  const [draft, setDraft] = useState<{ title: string; content: string } | null>(null);
  const v = draft ?? q.data ?? null;
  const save = useMutation({
    mutationFn: () => api.put(`/api/ai/documents/${docId}`, v),
    onSuccess: () => { toast('success', 'Documento atualizado.'); onDone(); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} size="lg" title="Editar documento" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={!v} onClick={() => save.mutate()}>Salvar</Button></>}>
      {!v ? <LoadingBlock /> : (
        <div className="space-y-3">
          <Field label="Título">{id => <Input id={id} value={v.title} onChange={e => setDraft({ ...v, title: e.target.value })} />}</Field>
          <Field label="Texto extraído" hint="Corrija o que a leitura do arquivo ou da página pegou errado.">{id => <Textarea id={id} rows={14} value={v.content} onChange={e => setDraft({ ...v, content: e.target.value })} />}</Field>
        </div>
      )}
    </Modal>
  );
}

// ================================================================ provedores
function ProvidersTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['ai-providers'], queryFn: () => api.get<{ providers: Provider[] }>('/api/ai/providers') });
  const catalog = useQuery({ queryKey: ['ai-catalog'], queryFn: () => api.get<{ providers: CatalogItem[] }>('/api/ai/catalog') });
  const [editing, setEditing] = useState<Provider | 'new' | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const del = useMutation({ mutationFn: (id: string) => api.del(`/api/ai/providers/${id}`), onSuccess: () => void qc.invalidateQueries({ queryKey: ['ai-providers'] }), onError: e => toast('error', errorMessage(e)) });
  async function test(p: Provider) {
    setTesting(p.id);
    try {
      const r = await api.post<{ ok: boolean; error?: string; model?: string; latencyMs?: number }>(`/api/ai/providers/${p.id}/test`);
      if (r.ok) toast('success', `Conexão funcionando (${r.model}, ${((r.latencyMs ?? 0) / 1000).toFixed(1)} s).`); else toast('error', r.error ?? 'Falhou.');
    } catch (e) { toast('error', errorMessage(e)); } finally { setTesting(null); }
  }
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const label = (t: ProviderType) => catalog.data?.providers.find(c => c.type === t)?.label ?? t;
  return (
    <>
      <Card className="mb-4 p-4 text-[13px] text-muted">
        Cada empresa usa a própria chave e paga direto ao provedor. Opções gratuitas para começar: <b className="text-text">Google Gemini</b> (chave em aistudio.google.com)
        e <b className="text-text">Groq</b> (compatível com OpenAI, chave em console.groq.com). As chaves ficam cifradas e nunca aparecem de novo nesta tela.
      </Card>
      <div className="mb-3 flex justify-end"><Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo provedor</Button></div>
      {(q.data?.providers ?? []).length === 0 ? <Card><EmptyState icon={<KeyRound className="size-5" />} title="Nenhum provedor" description="Cadastre a chave de API de um provedor de IA." /></Card> : (
        <div className="grid gap-3 md:grid-cols-2">
          {q.data!.providers.map(p => (
            <Card key={p.id} className="p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold text-text">{p.name}</p>
                  <p className="text-[13px] text-muted">{label(p.type)}{p.baseUrl ? ` · ${p.baseUrl}` : ''}</p>
                  <p className="mt-1 text-[12px] text-muted">Modelo padrão: {p.defaultModel} · Chave: {p.hasKey ? p.keyHint : 'nenhuma'}</p>
                </div>
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(p)} aria-label="Editar"><Pencil className="size-4" /></Button>
                  <Button size="sm" variant="ghost" onClick={() => del.mutate(p.id)} aria-label="Excluir"><Trash2 className="size-4" /></Button>
                </div>
              </div>
              <Button className="mt-3" size="sm" variant="secondary" icon={<MessageSquareText className="size-4" />} loading={testing === p.id} onClick={() => void test(p)}>Testar conexão</Button>
            </Card>
          ))}
        </div>
      )}
      {editing && <ProviderModal provider={editing === 'new' ? null : editing} catalog={catalog.data?.providers ?? []} onClose={() => setEditing(null)} />}
    </>
  );
}

function ProviderModal({ provider, catalog, onClose }: { provider: Provider | null; catalog: CatalogItem[]; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({ name: provider?.name ?? '', type: provider?.type ?? ('gemini' as ProviderType), baseUrl: provider?.baseUrl ?? '', apiKey: '', defaultModel: provider?.defaultModel ?? '' });
  const item = catalog.find(c => c.type === f.type);
  const save = useMutation({
    mutationFn: () => {
      const body = { name: f.name, type: f.type, baseUrl: f.type === 'openai_compat' ? f.baseUrl || item?.baseUrl : null, defaultModel: f.defaultModel, ...(f.apiKey ? { apiKey: f.apiKey } : {}) };
      return provider ? api.put(`/api/ai/providers/${provider.id}`, body) : api.post('/api/ai/providers', body);
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['ai-providers'] }); toast('success', 'Provedor salvo.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title={provider ? 'Editar provedor' : 'Novo provedor de IA'} footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} disabled={f.name.trim().length < 2} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-3">
        <Field label="Tipo">{id => (
          <Select id={id} value={f.type} onChange={e => { const t = e.target.value as ProviderType; setF({ ...f, type: t, defaultModel: '', baseUrl: '', name: f.name || (catalog.find(c => c.type === t)?.label ?? '') }); }}>
            {catalog.map(c => <option key={c.type} value={c.type}>{c.label}</option>)}
          </Select>
        )}</Field>
        <Field label="Nome">{id => <Input id={id} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Ex.: Gemini da loja" />}</Field>
        {f.type === 'openai_compat' && <Field label="Endereço da API" hint="Groq: https://api.groq.com/openai/v1 · OpenRouter: https://openrouter.ai/api/v1 · OpenAI: https://api.openai.com/v1">{id => <Input id={id} value={f.baseUrl} onChange={e => setF({ ...f, baseUrl: e.target.value })} placeholder={item?.baseUrl ?? ''} />}</Field>}
        {f.type !== 'mock' && <Field label="Chave de API" hint={provider?.hasKey ? `Chave atual ${provider.keyHint}. Deixe vazio para manter.` : undefined}>{id => <Input id={id} type="password" autoComplete="off" value={f.apiKey} onChange={e => setF({ ...f, apiKey: e.target.value })} />}</Field>}
        <Field label="Modelo padrão" hint={`Vazio = ${item?.defaultModel ?? ''}`}>{id => (
          <>
            <Input id={id} list="provider-models" value={f.defaultModel} onChange={e => setF({ ...f, defaultModel: e.target.value })} placeholder={item?.defaultModel} />
            <datalist id="provider-models">{item?.models.map(m => <option key={m} value={m} />)}</datalist>
          </>
        )}</Field>
        {f.type === 'mock' && <p className="rounded-lg bg-surface-2 p-3 text-[13px] text-muted">Provedor de teste: respostas simuladas para validar fluxos, sem IA de verdade. Não existe em produção.</p>}
      </div>
    </Modal>
  );
}

// ================================================================ consumo
function UsageTab() {
  const q = useQuery({ queryKey: ['ai-usage'], queryFn: () => api.get<Usage>('/api/ai/usage?days=30') });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const u = q.data!;
  const pct = u.monthLimit ? Math.min(100, Math.round((u.monthTokens / u.monthLimit) * 100)) : null;
  const max = Math.max(1, ...u.byDay.map(d => d.input + d.output));
  return (
    <div className="space-y-4">
      <Card className="p-4">
        <p className="text-sm text-muted">Tokens neste mês</p>
        <p className="text-2xl font-semibold text-text">{fmt(u.monthTokens)}{u.monthLimit !== null && <span className="text-base font-normal text-muted"> de {fmt(u.monthLimit)}</span>}</p>
        {pct !== null && <div className="mt-2 h-2 overflow-hidden rounded-full bg-surface-2"><div className={cx('h-full rounded-full', pct >= 90 ? 'bg-danger' : 'bg-primary')} style={{ width: `${pct}%` }} /></div>}
        <p className="mt-2 text-[12px] text-muted">Ao atingir o limite do plano, os agentes passam as conversas para as pessoas até o mês virar.</p>
      </Card>
      <Card className="p-4">
        <p className="mb-3 text-sm font-semibold">Últimos 30 dias</p>
        {u.byDay.length === 0 ? <p className="text-sm text-muted">Sem uso ainda.</p> : (
          <div className="flex h-32 items-end gap-1">
            {u.byDay.map(d => (
              <div key={d.day} className="flex-1" title={`${d.day.split('-').reverse().join('/')}: ${fmt(d.input + d.output)} tokens, ${d.calls} chamada(s)${d.errors ? `, ${d.errors} erro(s)` : ''}`}>
                <div className="rounded-t bg-primary" style={{ height: `${Math.max(2, ((d.input + d.output) / max) * 120)}px` }} />
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card>
        <CardHeader title="Por agente" />
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-left text-[12px] text-muted"><tr><th className="px-4 py-2">Agente</th><th className="px-4 py-2 text-right">Tokens</th><th className="px-4 py-2 text-right">Respostas</th><th className="px-4 py-2 text-right">Transferências</th><th className="px-4 py-2 text-right">Erros</th><th className="px-4 py-2 text-right">Tempo médio</th></tr></thead>
            <tbody className="divide-y divide-border">
              {u.byAgent.map(a => (
                <tr key={a.agentId ?? 'none'}><td className="px-4 py-2">{a.name}</td><td className="px-4 py-2 text-right">{fmt(a.tokens)}</td><td className="px-4 py-2 text-right">{a.replies}</td><td className="px-4 py-2 text-right">{a.transfers}</td><td className="px-4 py-2 text-right">{a.errors}</td><td className="px-4 py-2 text-right">{a.avgLatencyMs ? `${(a.avgLatencyMs / 1000).toFixed(1)} s` : '—'}</td></tr>
              ))}
              {u.byAgent.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted">Sem uso no período.</td></tr>}
            </tbody>
          </table>
        </div>
      </Card>
      {u.recentErrors.length > 0 && (
        <Card>
          <CardHeader title="Erros recentes" description="Nesses casos a conversa foi para as pessoas." />
          <div className="divide-y divide-border">{u.recentErrors.map((e, i) => <div key={i} className="px-4 py-2 text-[13px]"><span className="text-muted">{new Date(e.at).toLocaleString('pt-BR')} · {e.agent ?? '—'}:</span> {e.error}</div>)}</div>
        </Card>
      )}
    </div>
  );
}
