import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Background, Controls, MiniMap, ReactFlow, ReactFlowProvider, addEdge, applyEdgeChanges, applyNodeChanges, useReactFlow,
  type Connection, type Edge, type EdgeChange, type Node, type NodeChange,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { AlertTriangle, ArrowLeft, Check, Copy, FlaskConical, History, ListChecks, Monitor, Redo2, Rocket, Settings2, Trash2, Undo2 } from 'lucide-react';
import { BLOCKS, BLOCK_ORDER, TRIGGER_TYPES, validateGraph, type BotGraph, type BotNodeType, type GraphIssue } from '@jarvis/shared';
import { api, errorMessage } from '../../../lib/api';
import { isMobileDevice } from '../../../lib/device';
import { fmtDateTime } from '../../../lib/format';
import { Badge, Button, EmptyState, Field, Input, LoadingBlock, Modal, Select, Switch, Textarea, cx, useToast } from '../../../components/ui';
import { BLOCK_ICON, BlockNode, CATEGORY_COLOR, type BlockData } from './BlockNode';
import { NodeConfig, type Options } from './NodeConfig';
import { Simulator } from './Simulator';

const nodeTypes = { block: BlockNode };
const uid = () => Math.random().toString(36).slice(2, 10);

interface Detail {
  chatbot: { id: string; name: string; description: string; category: string; active: boolean; trigger: any; connection_ids: string[]; department_id: string | null; priority: number; draft: BotGraph; published_version_id: string | null; draft_updated_at: string };
  versions: { id: string; version: number; note: string; created_at: string; created_by: string | null }[];
  media: Options['media'];
}

function toFlow(g: BotGraph): { nodes: Node[]; edges: Edge[] } {
  return {
    nodes: g.nodes.map(n => ({ id: n.id, type: 'block', position: n.position, data: { kind: n.type, config: n.data ?? {} } satisfies BlockData, deletable: n.type !== 'start' })),
    edges: g.edges.map(e => ({ id: e.id, source: e.source, sourceHandle: e.sourceHandle, target: e.target })),
  };
}
function toGraph(nodes: Node[], edges: Edge[]): BotGraph {
  return {
    nodes: nodes.map(n => ({ id: n.id, type: (n.data as BlockData).kind, position: { x: Math.round(n.position.x), y: Math.round(n.position.y) }, data: (n.data as BlockData).config })),
    edges: edges.filter(e => e.sourceHandle).map(e => ({ id: e.id, source: e.source, sourceHandle: e.sourceHandle!, target: e.target })),
  };
}

export function ChatbotEditorPage() {
  const navigate = useNavigate();
  // Decidido só ao abrir: redimensionar a janela no meio da edição não pode fechar o editor.
  const [mobile] = useState(isMobileDevice);
  if (mobile) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState icon={<Monitor className="size-5" />} title="Edição só no computador"
          description="Não é possível editar fluxos de chatbot em celulares e tablets. Abra o Jarvis em um computador."
          action={<Button onClick={() => navigate('/chatbots')}>Voltar aos chatbots</Button>} />
      </div>
    );
  }
  return <ReactFlowProvider><Editor /></ReactFlowProvider>;
}

function Editor() {
  const { id } = useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const toast = useToast();
  const rf = useReactFlow();
  const q = useQuery({ queryKey: ['chatbot', id], queryFn: () => api.get<Detail>(`/api/chatbots/${id}`), refetchOnWindowFocus: false });
  const tags = useQuery({ queryKey: ['tags'], queryFn: () => api.get<{ tags: { id: string; name: string }[] }>('/api/tags') });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string }[] }>('/api/departments') });
  const agents = useQuery({ queryKey: ['agents'], queryFn: () => api.get<{ agents: { id: string; name: string }[] }>('/api/agents') });
  const bots = useQuery({ queryKey: ['chatbots'], queryFn: () => api.get<{ chatbots: { id: string; name: string; published: boolean }[] }>('/api/chatbots') });
  const aiAgents = useQuery({ queryKey: ['ai-agent-options'], queryFn: () => api.get<{ agents: Options['aiAgents'] }>('/api/ai/agents/options') });
  const fields = useQuery({ queryKey: ['custom-fields'], queryFn: () => api.get<{ fields: Options['fields'] }>('/api/custom-fields') });

  const [nodes, setNodes] = useState<Node[]>([]);
  const [edges, setEdges] = useState<Edge[]>([]);
  const [media, setMedia] = useState<Options['media']>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [panel, setPanel] = useState<'config' | 'sim'>('config');
  const [saveState, setSaveState] = useState<'saved' | 'saving' | 'dirty' | 'error'>('saved');
  const [dialog, setDialog] = useState<'settings' | 'versions' | 'runs' | 'publish' | null>(null);
  const [simActive, setSimActive] = useState<string | null>(null);
  const loaded = useRef(false);
  const canvasRef = useRef<HTMLDivElement>(null);
  const history = useRef<{ past: BotGraph[]; future: BotGraph[] }>({ past: [], future: [] });

  useEffect(() => {
    if (!q.data || loaded.current) return;
    const f = toFlow(q.data.chatbot.draft);
    setNodes(f.nodes); setEdges(f.edges); setMedia(q.data.media);
    loaded.current = true;
    setTimeout(() => rf.fitView({ padding: 0.2, maxZoom: 1 }), 50);
  }, [q.data, rf]);

  const graph = useMemo(() => toGraph(nodes, edges), [nodes, edges]);
  const validation = useMemo(() => validateGraph(graph), [graph]);
  // Listas estáveis (mesma referência entre renderizações): evita redesenhar o canvas à toa.
  const options: Options = useMemo(() => ({
    tags: tags.data?.tags ?? [], departments: depts.data?.departments ?? [], agents: agents.data?.agents ?? [],
    chatbots: (bots.data?.chatbots ?? []).filter(b => b.id !== id), fields: fields.data?.fields ?? [], media, aiAgents: aiAgents.data?.agents ?? [],
  }), [tags.data, depts.data, agents.data, bots.data, fields.data, media, id, aiAgents.data]);
  const lookup = useCallback<NonNullable<BlockData['lookup']>>((kind, ref) => {
    if (kind === 'tag') return options.tags.find(t => t.id === ref)?.name;
    if (kind === 'department') return options.departments.find(t => t.id === ref)?.name;
    if (kind === 'user') return options.agents.find(t => t.id === ref)?.name;
    if (kind === 'chatbot') return options.chatbots.find(t => t.id === ref)?.name;
    if (kind === 'ai') return options.aiAgents.find(t => t.id === ref)?.name;
    return media[ref]?.filename ?? 'arquivo';
  }, [options, media]);

  // Nós exibidos: com erros de validação, destaque do simulador e nomes resolvidos.
  const viewNodes = useMemo(() => nodes.map(n => ({
    ...n,
    data: { ...(n.data as BlockData), lookup, active: simActive === n.id, issues: validation.errors.filter(e => e.nodeId === n.id).map(e => e.message.replace(/^"[^"]+": /, '')) },
  })), [nodes, lookup, simActive, validation.errors]);

  // ---------------------------------------------------------------- histórico (desfazer/refazer) e salvamento automático
  const snapshot = useCallback(() => {
    history.current.past.push(toGraph(nodes, edges));
    if (history.current.past.length > 60) history.current.past.shift();
    history.current.future = [];
  }, [nodes, edges]);
  const restore = (g: BotGraph) => { const f = toFlow(g); setNodes(f.nodes); setEdges(f.edges); setSaveState('dirty'); };
  const undo = () => { const prev = history.current.past.pop(); if (!prev) return; history.current.future.push(toGraph(nodes, edges)); restore(prev); };
  const redo = () => { const nx = history.current.future.pop(); if (!nx) return; history.current.past.push(toGraph(nodes, edges)); restore(nx); };

  const saveTimer = useRef<number>(0);
  useEffect(() => {
    if (!loaded.current || saveState !== 'dirty') return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      setSaveState('saving');
      try { await api.put(`/api/chatbots/${id}/draft`, { graph }); setSaveState('saved'); } catch { setSaveState('error'); }
    }, 900);
  }, [graph, saveState, id]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (saveState === 'dirty' || saveState === 'saving') e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saveState]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,textarea,select')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const onNodesChange = (changes: NodeChange[]) => {
    const meaningful = changes.some(c => c.type === 'remove' || (c.type === 'position' && !c.dragging));
    if (changes.some(c => c.type === 'remove')) snapshot();
    setNodes(ns => applyNodeChanges(changes, ns));
    if (meaningful) setSaveState('dirty');
    const sel = changes.find(c => c.type === 'select' && c.selected);
    if (sel && 'id' in sel) { setSelected(sel.id); setPanel('config'); }
  };
  const onEdgesChange = (changes: EdgeChange[]) => {
    if (changes.some(c => c.type === 'remove')) { snapshot(); setSaveState('dirty'); }
    setEdges(es => applyEdgeChanges(changes, es));
  };
  const onConnect = (c: Connection) => {
    snapshot();
    // Cada saída liga em um só bloco: a ligação nova substitui a anterior.
    setEdges(es => addEdge({ ...c, id: `e-${uid()}` }, es.filter(e => !(e.source === c.source && e.sourceHandle === c.sourceHandle))));
    setSaveState('dirty');
  };
  /** Clique na paleta: centro do canvas. Arrastar e soltar: onde o bloco foi solto (coordenadas da tela). */
  function addBlock(kind: BotNodeType, dropAt?: { x: number; y: number }) {
    snapshot();
    // Centro da área do canvas (não da janela), para o bloco novo aparecer à vista.
    const box = canvasRef.current?.getBoundingClientRect();
    const center = rf.screenToFlowPosition(dropAt ?? (box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : { x: window.innerWidth / 2, y: window.innerHeight / 2 }));
    const nodeId = `${kind}-${uid()}`;
    const position = dropAt ? { x: center.x - 30, y: center.y - 20 } : { x: center.x - 120 + Math.random() * 40, y: center.y - 60 + Math.random() * 40 };
    setNodes(ns => [...ns.map(n => ({ ...n, selected: false })), { id: nodeId, type: 'block', position, data: { kind, config: BLOCKS[kind].defaults() }, selected: true }]);
    setSelected(nodeId); setPanel('config'); setSaveState('dirty');
  }
  const updateConfig = (nodeId: string, config: Record<string, any>) => {
    setNodes(ns => ns.map(n => (n.id === nodeId ? { ...n, data: { ...(n.data as BlockData), config } } : n)));
    // Saídas que deixaram de existir (opção removida) perdem a ligação.
    const kind = (nodes.find(n => n.id === nodeId)?.data as BlockData)?.kind;
    if (kind) { const valid = BLOCKS[kind].handles(config).map(h => h.id); setEdges(es => es.filter(e => e.source !== nodeId || valid.includes(e.sourceHandle ?? ''))); }
    setSaveState('dirty');
  };
  const typingSnapshot = useRef<number>(0);
  const onConfigChange = (nodeId: string, config: Record<string, any>) => {
    // Um "passo de desfazer" por pausa na digitação, não por letra.
    if (Date.now() - typingSnapshot.current > 1500) snapshot();
    typingSnapshot.current = Date.now();
    updateConfig(nodeId, config);
  };
  function duplicate(nodeId: string) {
    const n = nodes.find(x => x.id === nodeId);
    if (!n || (n.data as BlockData).kind === 'start') return;
    snapshot();
    const copyId = `${(n.data as BlockData).kind}-${uid()}`;
    setNodes(ns => [...ns.map(x => ({ ...x, selected: false })), { ...n, id: copyId, position: { x: n.position.x + 40, y: n.position.y + 40 }, selected: true, data: { ...(n.data as BlockData), config: structuredClone((n.data as BlockData).config) } }]);
    setSelected(copyId); setSaveState('dirty');
  }
  function remove(nodeId: string) {
    snapshot();
    setNodes(ns => ns.filter(n => n.id !== nodeId));
    setEdges(es => es.filter(e => e.source !== nodeId && e.target !== nodeId));
    setSelected(null); setSaveState('dirty');
  }

  const selectedNode = nodes.find(n => n.id === selected);
  if (q.isLoading || !loaded.current) return <div className="h-full"><LoadingBlock /></div>;
  if (q.error) return <p className="p-6 text-sm text-danger">{errorMessage(q.error)}</p>;
  const bot = q.data!.chatbot;
  const categories = [...new Set(BLOCK_ORDER.map(k => BLOCKS[k].category))];

  return (
    <div className="flex h-full flex-col">
      {/* barra superior */}
      <header className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-3 py-2">
        <Button size="sm" variant="ghost" onClick={() => navigate('/chatbots')} aria-label="Voltar"><ArrowLeft className="size-4" /></Button>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-text">{bot.name}</p>
          <p className="text-[11px] text-muted">{TRIGGER_TYPES[bot.trigger?.type as keyof typeof TRIGGER_TYPES] ?? ''} · {bot.active ? 'ativo' : 'inativo'} · {q.data!.versions[0] ? `v${q.data!.versions[0].version} publicada` : 'nunca publicado'}</p>
        </div>
        <span className="ml-2 text-[11px] text-muted">{saveState === 'saving' ? 'Salvando…' : saveState === 'dirty' ? 'Alterações não salvas' : saveState === 'error' ? <span className="text-danger">Erro ao salvar</span> : <span className="inline-flex items-center gap-1"><Check className="size-3" />Rascunho salvo</span>}</span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <Button size="sm" variant="ghost" title="Desfazer (Ctrl+Z)" disabled={!history.current.past.length} onClick={undo}><Undo2 className="size-4" /></Button>
          <Button size="sm" variant="ghost" title="Refazer (Ctrl+Shift+Z)" disabled={!history.current.future.length} onClick={redo}><Redo2 className="size-4" /></Button>
          {validation.errors.length > 0 && <Badge tone="danger"><AlertTriangle className="size-3" />{validation.errors.length} problema(s)</Badge>}
          <Button size="sm" variant={panel === 'sim' ? 'primary' : 'secondary'} icon={<FlaskConical className="size-4" />} onClick={() => setPanel(panel === 'sim' ? 'config' : 'sim')}>Testar</Button>
          <Button size="sm" variant="secondary" icon={<Settings2 className="size-4" />} onClick={() => setDialog('settings')}>Configurações</Button>
          <Button size="sm" variant="secondary" icon={<History className="size-4" />} onClick={() => setDialog('versions')}>Versões</Button>
          <Button size="sm" variant="secondary" icon={<ListChecks className="size-4" />} onClick={() => setDialog('runs')}>Execuções</Button>
          <Button size="sm" icon={<Rocket className="size-4" />} onClick={() => setDialog('publish')}>Publicar</Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto md:flex-row md:overflow-hidden">
        {/* paleta */}
        <aside className="flex shrink-0 gap-3 overflow-x-auto border-b border-border bg-surface p-2 md:block md:w-52 md:overflow-y-auto md:border-r md:border-b-0">
          {categories.filter(c => c !== 'Início').map(cat => (
            <div key={cat} className="shrink-0 md:mb-3">
              <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wide text-muted">{cat}</p>
              <div className="flex md:block">{BLOCK_ORDER.filter(k => BLOCKS[k].category === cat).map(k => {
                const Icon = BLOCK_ICON[k];
                const soon = BLOCKS[k].availableInPhase;
                return (
                  <button key={k} disabled={!!soon} onClick={() => addBlock(k)} title={soon ? `Disponível na Fase ${soon}` : `${BLOCKS[k].description} (clique ou arraste para o canvas)`}
                    draggable={!soon} onDragStart={e => { e.dataTransfer.setData('application/x-bloco', k); e.dataTransfer.effectAllowed = 'move'; }}
                    className="flex w-full items-center gap-2 whitespace-nowrap rounded-md px-2 py-1.5 text-left text-[12.5px] text-text hover:bg-surface-2 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40">
                    <Icon className="size-3.5 shrink-0" style={{ color: CATEGORY_COLOR[cat] }} /><span className="truncate">{BLOCKS[k].label}</span>{soon && <span className="ml-auto text-[9px] text-muted">F{soon}</span>}
                  </button>
                );
              })}</div>
            </div>
          ))}
        </aside>

        {/* canvas */}
        <div ref={canvasRef} className="relative min-h-72 min-w-0 flex-1 md:min-h-0"
          onDragOver={e => { if (e.dataTransfer.types.includes('application/x-bloco')) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; } }}
          onDrop={e => {
            const kind = e.dataTransfer.getData('application/x-bloco') as BotNodeType;
            if (!kind || !BLOCKS[kind] || kind === 'start') return;
            e.preventDefault();
            addBlock(kind, { x: e.clientX, y: e.clientY });
          }}>
          <ReactFlow nodes={viewNodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
            onPaneClick={() => setSelected(null)} deleteKeyCode={['Delete', 'Backspace']} fitView minZoom={0.2} maxZoom={1.5}
            defaultEdgeOptions={{ type: 'smoothstep', style: { strokeWidth: 2 } }} proOptions={{ hideAttribution: true }} colorMode="system">
            <Background gap={20} />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable className="!hidden xl:!block" style={{ width: 150, height: 100 }} />
          </ReactFlow>
          {validation.errors.length > 0 && (
            <div className="absolute bottom-3 left-3 max-w-md rounded-lg border border-danger/40 bg-surface p-2 text-xs shadow-lg">
              {validation.errors.slice(0, 4).map((e, i) => (
                <button key={i} onClick={() => { if (e.nodeId) { setSelected(e.nodeId); setPanel('config'); const n = nodes.find(x => x.id === e.nodeId); if (n) rf.setCenter(n.position.x + 120, n.position.y + 60, { zoom: 1, duration: 300 }); } }}
                  className="block w-full truncate py-1 text-left text-danger hover:underline cursor-pointer">• {e.message}</button>
              ))}
              {validation.errors.length > 4 && <p className="text-muted">e mais {validation.errors.length - 4}…</p>}
            </div>
          )}
        </div>

        {/* painel direito: configuração do bloco ou simulador */}
        <aside className="w-full shrink-0 border-t border-border bg-surface md:w-80 md:overflow-y-auto md:border-t-0 md:border-l">
          {panel === 'sim' ? <Simulator graph={graph} onActiveNode={setSimActive} /> : selectedNode ? (
            <div className="p-4">
              <div className="mb-3 flex items-center justify-between">
                <p className="font-semibold text-text">{BLOCKS[(selectedNode.data as BlockData).kind].label}</p>
                {(selectedNode.data as BlockData).kind !== 'start' && <div className="flex gap-1">
                  <Button size="sm" variant="ghost" title="Duplicar" onClick={() => duplicate(selectedNode.id)}><Copy className="size-4" /></Button>
                  <Button size="sm" variant="ghost" title="Excluir bloco" onClick={() => remove(selectedNode.id)}><Trash2 className="size-4" /></Button>
                </div>}
              </div>
              <p className="mb-4 text-xs text-muted">{BLOCKS[(selectedNode.data as BlockData).kind].description}</p>
              <NodeConfig key={selectedNode.id} kind={(selectedNode.data as BlockData).kind} config={(selectedNode.data as BlockData).config}
                onChange={c => onConfigChange(selectedNode.id, c)} options={options} onMediaUploaded={(mid, info) => setMedia(m => ({ ...m, [mid]: info }))} />
            </div>
          ) : (
            <div className="p-4 text-sm text-muted">
              <p className="font-medium text-text">Como montar</p>
              <ol className="mt-2 list-decimal space-y-1.5 pl-4">
                <li>Clique em um bloco da lista (ou arraste para o lugar certo) para adicioná-lo.</li>
                <li>Arraste da bolinha de saída (direita) até outro bloco para ligar.</li>
                <li>Clique em um bloco para configurá-lo aqui.</li>
                <li>Use <b>Testar</b> para conversar com o robô sem enviar nada.</li>
                <li><b>Publicar</b> coloca a versão em uso; depois ative o chatbot.</li>
              </ol>
              <p className="mt-3">Excluir: selecione e aperte Delete. Desfazer: Ctrl+Z.</p>
              {validation.warnings.length > 0 && <div className="mt-4 rounded-lg bg-surface-2 p-2 text-xs">{validation.warnings.map((w, i) => <p key={i}>⚠️ {w.message}</p>)}</div>}
            </div>
          )}
        </aside>
      </div>

      {dialog === 'settings' && <SettingsModal bot={bot} onClose={() => setDialog(null)} onSaved={() => { void qc.invalidateQueries({ queryKey: ['chatbot', id] }); void qc.invalidateQueries({ queryKey: ['chatbots'] }); }} />}
      {dialog === 'versions' && <VersionsModal botId={bot.id} versions={q.data!.versions} onClose={() => setDialog(null)} onRestored={g => { snapshot(); restore(g); setDialog(null); toast('success', 'Versão restaurada no rascunho. Publique para colocá-la em uso.'); }} />}
      {dialog === 'runs' && <RunsModal botId={bot.id} onClose={() => setDialog(null)} />}
      {dialog === 'publish' && <PublishModal botId={bot.id} active={bot.active} localErrors={validation.errors} warnings={validation.warnings} pendingSave={saveState !== 'saved'}
        flush={async () => { window.clearTimeout(saveTimer.current); await api.put(`/api/chatbots/${id}/draft`, { graph }); setSaveState('saved'); }}
        onClose={() => setDialog(null)} onPublished={() => { void qc.invalidateQueries({ queryKey: ['chatbot', id] }); void qc.invalidateQueries({ queryKey: ['chatbots'] }); }} />}
    </div>
  );
}

// ---------------------------------------------------------------- configurações (gatilho etc.)
function SettingsModal({ bot, onClose, onSaved }: { bot: Detail['chatbot']; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const conns = useQuery({ queryKey: ['wa-status'], queryFn: () => api.get<{ connections: { id: string; name: string }[] }>('/api/whatsapp/status') });
  const depts = useQuery({ queryKey: ['departments'], queryFn: () => api.get<{ departments: { id: string; name: string }[] }>('/api/departments') });
  const [f, setF] = useState({ name: bot.name, description: bot.description, category: bot.category, priority: bot.priority, departmentId: bot.department_id ?? '',
    type: bot.trigger?.type ?? 'manual', keywords: bot.trigger?.keywords ?? '', match: bot.trigger?.match ?? 'contains', connectionIds: bot.connection_ids });
  const save = useMutation({
    mutationFn: () => api.put(`/api/chatbots/${bot.id}`, { name: f.name, description: f.description, category: f.category, priority: f.priority, departmentId: f.departmentId || null,
      connectionIds: f.connectionIds, trigger: { type: f.type, keywords: f.keywords, match: f.match } }),
    onSuccess: () => { onSaved(); onClose(); toast('success', 'Configurações salvas.'); }, onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} size="lg" title="Configurações do chatbot" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Nome">{id => <Input id={id} value={f.name} onChange={e => setF(x => ({ ...x, name: e.target.value }))} />}</Field>
        <Field label="Categoria (opcional)">{id => <Input id={id} value={f.category} onChange={e => setF(x => ({ ...x, category: e.target.value }))} />}</Field>
        <Field label="Descrição" className="sm:col-span-2">{id => <Textarea id={id} rows={2} value={f.description} onChange={e => setF(x => ({ ...x, description: e.target.value }))} />}</Field>
        <Field label="Quando começa">{id => <Select id={id} value={f.type} onChange={e => setF(x => ({ ...x, type: e.target.value }))}>{Object.entries(TRIGGER_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>}</Field>
        <Field label="Prioridade" hint="Com vários chatbots ativos, o de número menor é testado primeiro.">{id => <Input id={id} inputMode="numeric" value={f.priority} onChange={e => setF(x => ({ ...x, priority: Number(e.target.value.replace(/\D/g, '')) || 0 }))} />}</Field>
        {f.type === 'keyword' && <>
          <Field label="Palavras-chave (vírgula)">{id => <Input id={id} value={f.keywords} placeholder="menu, oi, começar" onChange={e => setF(x => ({ ...x, keywords: e.target.value }))} />}</Field>
          <Field label="Como comparar">{id => <Select id={id} value={f.match} onChange={e => setF(x => ({ ...x, match: e.target.value }))}><option value="contains">A mensagem contém a palavra</option><option value="exact">A mensagem é exatamente a palavra</option></Select>}</Field>
        </>}
        <div className="sm:col-span-2">
          <p className="mb-1.5 text-[13px] font-medium text-text">Números de WhatsApp</p>
          <p className="mb-2 text-xs text-muted">Nenhum marcado = todos os números.</p>
          <div className="flex flex-wrap gap-3">{conns.data?.connections.map(c => (
            <label key={c.id} className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-[var(--primary)]" checked={f.connectionIds.includes(c.id)}
              onChange={e => setF(x => ({ ...x, connectionIds: e.target.checked ? [...x.connectionIds, c.id] : x.connectionIds.filter(i => i !== c.id) }))} />{c.name}</label>
          ))}</div>
        </div>
        <Field label="Departamento associado (organização)">{id => <Select id={id} value={f.departmentId} onChange={e => setF(x => ({ ...x, departmentId: e.target.value }))}><option value="">Nenhum</option>{depts.data?.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</Select>}</Field>
      </div>
      <p className="mt-4 text-xs text-muted">O robô só responde conversas sem atendente. Quando alguém assume (pelo painel ou respondendo no celular), ele para naquela conversa.</p>
    </Modal>
  );
}

// ---------------------------------------------------------------- publicar
function PublishModal({ botId, active, localErrors, warnings, pendingSave, flush, onClose, onPublished }: {
  botId: string; active: boolean; localErrors: GraphIssue[]; warnings: GraphIssue[]; pendingSave: boolean; flush: () => Promise<void>; onClose: () => void; onPublished: () => void;
}) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [activate, setActivate] = useState(!active);
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const publish = useMutation({
    mutationFn: async () => {
      if (pendingSave) await flush();
      const r = await api.post<{ version: number }>(`/api/chatbots/${botId}/publish`, { note });
      if (activate) await api.post(`/api/chatbots/${botId}/active`, { active: true });
      return r;
    },
    onSuccess: r => { onPublished(); onClose(); toast('success', `Versão ${r.version} publicada${activate ? ' e chatbot ativado' : ''}.`); },
    onError: (e: any) => { const d = e?.details?.errors; if (d) setServerErrors(d.map((x: any) => x.message)); else toast('error', errorMessage(e)); },
  });
  const errors = [...localErrors.map(e => e.message), ...serverErrors];
  return (
    <Modal open onClose={onClose} title="Publicar" footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={publish.isPending} disabled={localErrors.length > 0} onClick={() => publish.mutate()}>Publicar</Button></>}>
      {errors.length > 0 ? (
        <div className="space-y-1 text-sm"><p className="font-medium text-danger">Corrija antes de publicar:</p>{[...new Set(errors)].map((m, i) => <p key={i} className="text-danger">• {m}</p>)}</div>
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted">A versão publicada passa a valer para as próximas conversas. Conversas que já estão no meio do fluxo terminam na versão em que começaram.</p>
          {warnings.length > 0 && <div className="rounded-lg bg-surface-2 p-2 text-xs text-muted">{warnings.map((w, i) => <p key={i}>⚠️ {w.message}</p>)}</div>}
          <Field label="Nota da versão (opcional)">{id => <Input id={id} value={note} placeholder="Ex.: novo menu de financeiro" onChange={e => setNote(e.target.value)} />}</Field>
          {!active && <label className="flex items-center gap-2 text-sm text-text"><Switch checked={activate} onChange={setActivate} label="Ativar" />Ativar o chatbot depois de publicar</label>}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- versões
function VersionsModal({ botId, versions, onClose, onRestored }: { botId: string; versions: Detail['versions']; onClose: () => void; onRestored: (g: BotGraph) => void }) {
  const toast = useToast();
  const restore = useMutation({
    mutationFn: async (vid: string) => { await api.post(`/api/chatbots/${botId}/versions/${vid}/restore`); return (await api.get<Detail>(`/api/chatbots/${botId}`)).chatbot.draft; },
    onSuccess: onRestored, onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Versões publicadas">
      {versions.length === 0 ? <p className="text-sm text-muted">Nenhuma versão publicada ainda.</p> : (
        <ul className="divide-y divide-border">
          {versions.map((v, i) => (
            <li key={v.id} className="flex items-center gap-3 py-2.5 text-sm">
              <Badge tone={i === 0 ? 'success' : 'neutral'}>v{v.version}</Badge>
              <span className="min-w-0 flex-1"><span className="block truncate text-text">{v.note || 'Sem nota'}</span><span className="text-xs text-muted">{fmtDateTime(v.created_at)} · {v.created_by ?? '—'}</span></span>
              <Button size="sm" variant="secondary" loading={restore.isPending} onClick={() => restore.mutate(v.id)}>Restaurar</Button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-3 text-xs text-muted">Restaurar copia a versão para o rascunho (desfaz com Ctrl+Z); só passa a valer quando publicar.</p>
    </Modal>
  );
}

// ---------------------------------------------------------------- execuções
const STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' | 'primary' }> = {
  running: { label: 'rodando', tone: 'primary' }, waiting_input: { label: 'esperando cliente', tone: 'primary' }, waiting_timer: { label: 'pausa', tone: 'primary' },
  finished: { label: 'terminou', tone: 'success' }, transferred: { label: 'transferiu', tone: 'success' }, closed: { label: 'encerrou', tone: 'neutral' },
  cancelled: { label: 'interrompido', tone: 'warning' }, error: { label: 'erro', tone: 'danger' },
};

function RunsModal({ botId, onClose }: { botId: string; onClose: () => void }) {
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['bot-runs', botId, onlyErrors], queryFn: () => api.get<{ sessions: { id: string; status: string; error: string | null; steps: number; trigger: string; started_at: string; contact_name: string; version: number | null; conversation_id: string }[] }>(`/api/chatbots/${botId}/sessions${onlyErrors ? '?status=error' : ''}`) });
  const steps = useQuery({ queryKey: ['bot-steps', open], enabled: !!open, queryFn: () => api.get<{ steps: { id: number; node_type: string | null; outcome: string; detail: any; created_at: string }[] }>(`/api/bot-sessions/${open}/steps`) });
  return (
    <Modal open onClose={onClose} size="lg" title="Execuções (últimas 100)">
      <label className="mb-3 flex items-center gap-2 text-sm text-text"><input type="checkbox" className="accent-[var(--primary)]" checked={onlyErrors} onChange={e => setOnlyErrors(e.target.checked)} />Só com erro</label>
      {q.isLoading ? <LoadingBlock /> : q.data?.sessions.length === 0 ? <p className="text-sm text-muted">Nenhuma execução.</p> : (
        <ul className="divide-y divide-border">
          {q.data?.sessions.map(s => (
            <li key={s.id} className="py-2 text-sm">
              <button onClick={() => setOpen(open === s.id ? null : s.id)} className="flex w-full items-center gap-2 text-left cursor-pointer">
                <Badge tone={STATUS[s.status]?.tone}>{STATUS[s.status]?.label ?? s.status}</Badge>
                <span className="min-w-0 flex-1 truncate text-text">{s.contact_name}</span>
                <span className="text-xs text-muted">v{s.version ?? '?'} · {s.steps} passo(s) · {fmtDateTime(s.started_at)}</span>
              </button>
              {s.error && <p className="mt-1 text-xs text-danger">{s.error}</p>}
              {open === s.id && (
                <ol className={cx('mt-2 space-y-0.5 rounded-lg bg-surface-2 p-2 text-xs')}>
                  {steps.data?.steps.map(st => <li key={st.id} className={st.outcome === 'error' ? 'text-danger' : 'text-muted'}>{fmtDateTime(st.created_at).split(' ')[1]} · {st.node_type ? BLOCKS[st.node_type as BotNodeType]?.label ?? st.node_type : '—'} → {st.outcome}{st.detail?.input ? ` ("${st.detail.input}")` : ''}{st.detail?.error ? `: ${st.detail.error}` : ''}</li>)}
                </ol>
              )}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
