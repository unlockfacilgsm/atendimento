// Chatbots: formato do fluxo (grafo de blocos), catálogo de blocos e validação.
// Usado igual no editor (painel) e no servidor (publicação e execução).

export type BotNodeType =
  | 'start' | 'send_text' | 'send_image' | 'send_document' | 'send_audio' | 'menu' | 'ask' | 'wait_reply'
  | 'set_variable' | 'condition' | 'keyword' | 'add_tag' | 'remove_tag' | 'add_note' | 'transfer_agent'
  | 'transfer_department' | 'transfer_ai' | 'delay' | 'check_hours' | 'check_weekday' | 'contact_info'
  | 'run_flow' | 'close' | 'rating' | 'set_priority';

export interface BotNode { id: string; type: BotNodeType; position: { x: number; y: number }; data: Record<string, any> }
export interface BotEdge { id: string; source: string; sourceHandle: string; target: string }
export interface BotGraph { nodes: BotNode[]; edges: BotEdge[] }

export interface BotHandle { id: string; label: string }

export type BlockCategory = 'Início' | 'Mensagens' | 'Perguntas' | 'Lógica' | 'Ações' | 'Atendimento';

export interface BlockDef {
  label: string;
  category: BlockCategory;
  description: string;
  /** Saídas do bloco (cada uma pode ligar em um próximo bloco). Vazio = bloco final. */
  handles: (data: Record<string, any>) => BotHandle[];
  /** Fase em que o bloco passa a funcionar (não aparece como disponível antes). */
  availableInPhase?: number;
  defaults: () => Record<string, any>;
}

const next: BotHandle[] = [{ id: 'next', label: 'Próximo' }];
const withTimeout = (d: Record<string, any>, base: BotHandle[]) => (d.timeoutMinutes ? [...base, { id: 'timeout', label: 'Sem resposta' }] : base);
const uid = () => Math.random().toString(36).slice(2, 9);

export const BLOCKS: Record<BotNodeType, BlockDef> = {
  start: { label: 'Início', category: 'Início', description: 'Onde o fluxo começa.', handles: () => next, defaults: () => ({}) },
  send_text: { label: 'Enviar mensagem', category: 'Mensagens', description: 'Texto com variáveis.', handles: () => next, defaults: () => ({ text: '' }) },
  send_image: { label: 'Enviar imagem', category: 'Mensagens', description: 'Foto com legenda opcional.', handles: () => next, defaults: () => ({ mediaId: null, caption: '' }) },
  send_document: { label: 'Enviar documento', category: 'Mensagens', description: 'PDF ou outro arquivo.', handles: () => next, defaults: () => ({ mediaId: null, caption: '' }) },
  send_audio: { label: 'Enviar áudio', category: 'Mensagens', description: 'Arquivo de áudio.', handles: () => next, defaults: () => ({ mediaId: null }) },
  menu: {
    label: 'Menu de opções', category: 'Perguntas', description: 'Lista numerada; o cliente responde o número ou o texto.',
    handles: d => withTimeout(d, [...(d.options ?? []).map((o: any, i: number) => ({ id: o.id, label: `${i + 1}. ${o.label || 'opção'}` })), { id: 'invalid', label: 'Resposta inválida' }]),
    defaults: () => ({ text: 'Como podemos ajudar?', options: [{ id: uid(), label: 'Comercial', keywords: '' }, { id: uid(), label: 'Suporte', keywords: '' }], maxRetries: 2, invalidText: 'Não entendi. Responda com o número da opção.', timeoutMinutes: null, saveAs: '' }),
  },
  ask: {
    label: 'Fazer pergunta', category: 'Perguntas', description: 'Pergunta e guarda a resposta em uma variável.',
    handles: d => withTimeout(d, [{ id: 'next', label: 'Respondeu' }, { id: 'invalid', label: 'Resposta inválida' }]),
    defaults: () => ({ text: 'Qual o seu nome?', saveAs: 'nome_informado', validate: 'text', invalidText: 'Não entendi, pode repetir?', maxRetries: 2, timeoutMinutes: null }),
  },
  wait_reply: {
    label: 'Aguardar resposta', category: 'Perguntas', description: 'Espera o cliente escrever (opcionalmente guarda a resposta).',
    handles: d => withTimeout(d, [{ id: 'next', label: 'Respondeu' }]), defaults: () => ({ saveAs: '', timeoutMinutes: 30 }),
  },
  set_variable: { label: 'Salvar variável', category: 'Lógica', description: 'Guarda um valor (pode usar outras variáveis).', handles: () => next, defaults: () => ({ name: '', value: '' }) },
  condition: {
    label: 'Verificar condição', category: 'Lógica', description: 'Variável, etiqueta, campo do contato, horário…',
    handles: () => [{ id: 'true', label: 'Sim' }, { id: 'false', label: 'Não' }],
    defaults: () => ({ match: 'all', rules: [{ source: 'variable', key: '', op: 'equals', value: '' }] }),
  },
  keyword: {
    label: 'Verificar palavra-chave', category: 'Lógica', description: 'Desvia conforme palavras na última mensagem.',
    handles: d => [...(d.groups ?? []).map((g: any) => ({ id: g.id, label: g.label || g.keywords || 'grupo' })), { id: 'else', label: 'Nenhuma' }],
    defaults: () => ({ groups: [{ id: uid(), label: 'Preço', keywords: 'preço, valor, quanto custa' }] }),
  },
  add_tag: { label: 'Adicionar etiqueta', category: 'Ações', description: 'Etiqueta o contato.', handles: () => next, defaults: () => ({ tagId: null }) },
  remove_tag: { label: 'Remover etiqueta', category: 'Ações', description: 'Tira uma etiqueta do contato.', handles: () => next, defaults: () => ({ tagId: null }) },
  add_note: { label: 'Adicionar nota interna', category: 'Ações', description: 'Nota que só a equipe vê.', handles: () => next, defaults: () => ({ text: '' }) },
  set_priority: { label: 'Marcar prioridade', category: 'Ações', description: 'Marca (ou desmarca) a conversa como prioritária.', handles: () => next, defaults: () => ({ value: true }) },
  contact_info: {
    label: 'Consultar contato', category: 'Ações', description: 'Carrega os dados do contato em variáveis (contato_email, contato_empresa, campos personalizados…).',
    handles: () => next, defaults: () => ({}),
  },
  delay: { label: 'Aguardar tempo', category: 'Lógica', description: 'Pausa antes de continuar.', handles: () => next, defaults: () => ({ amount: 5, unit: 'seconds' }) },
  check_hours: {
    label: 'Verificar horário', category: 'Lógica', description: 'Dentro ou fora do horário de atendimento.',
    handles: () => [{ id: 'open', label: 'Dentro do horário' }, { id: 'closed', label: 'Fora do horário' }],
    defaults: () => ({ mode: 'custom', departmentId: null, hours: { 1: [['08:00', '18:00']], 2: [['08:00', '18:00']], 3: [['08:00', '18:00']], 4: [['08:00', '18:00']], 5: [['08:00', '18:00']] } }),
  },
  check_weekday: {
    label: 'Verificar dia da semana', category: 'Lógica', description: 'Desvia conforme o dia.',
    handles: () => [{ id: 'match', label: 'Nos dias escolhidos' }, { id: 'else', label: 'Outros dias' }], defaults: () => ({ days: [1, 2, 3, 4, 5] }),
  },
  run_flow: { label: 'Executar outro fluxo', category: 'Lógica', description: 'Continua em outro chatbot.', handles: () => [], defaults: () => ({ chatbotId: null }) },
  rating: {
    label: 'Solicitar avaliação', category: 'Perguntas', description: 'Pede nota de 1 a 5 e registra.',
    handles: d => withTimeout(d, [{ id: 'next', label: 'Avaliou' }]),
    defaults: () => ({ text: 'De 1 a 5, como você avalia o atendimento?', thanksText: 'Obrigado pela avaliação!', timeoutMinutes: 60 }),
  },
  transfer_agent: { label: 'Transferir para atendente', category: 'Atendimento', description: 'Passa para uma pessoa (ou o próximo disponível).', handles: () => [], defaults: () => ({ userId: null, departmentId: null, message: '' }) },
  transfer_department: { label: 'Transferir para departamento', category: 'Atendimento', description: 'Fila do departamento com distribuição.', handles: () => [], defaults: () => ({ departmentId: null, message: '' }) },
  transfer_ai: { label: 'Transferir para agente de IA', category: 'Atendimento', description: 'Um agente de IA assume a conversa.', handles: () => [], defaults: () => ({ agentId: null, message: '' }) },
  close: { label: 'Encerrar atendimento', category: 'Atendimento', description: 'Finaliza a conversa (mensagem opcional).', handles: () => [], defaults: () => ({ message: '' }) },
};

export const BLOCK_ORDER: BotNodeType[] = [
  'send_text', 'send_image', 'send_document', 'send_audio',
  'menu', 'ask', 'wait_reply', 'rating',
  'condition', 'keyword', 'check_hours', 'check_weekday', 'set_variable', 'delay', 'run_flow',
  'add_tag', 'remove_tag', 'add_note', 'set_priority', 'contact_info',
  'transfer_agent', 'transfer_department', 'transfer_ai', 'close',
];

export const CONDITION_SOURCES = {
  variable: 'Variável',
  last_message: 'Última mensagem do cliente',
  contact: 'Campo do contato',
  tag: 'Etiqueta do contato',
  has_purchase: 'Já comprou',
  is_registered: 'Já é cadastrado (tem nome ou e-mail)',
} as const;
export const CONDITION_OPS = {
  equals: 'é igual a', not_equals: 'é diferente de', contains: 'contém', not_contains: 'não contém',
  empty: 'está vazio', not_empty: 'está preenchido', gt: 'é maior que', lt: 'é menor que', has: 'tem', not_has: 'não tem',
} as const;

const VAR_NAME = /^[a-z][a-z0-9_]{0,39}$/;

export interface GraphIssue { nodeId?: string; message: string }

/** Valida o fluxo antes de publicar. Erros impedem a publicação; avisos não. */
export function validateGraph(g: BotGraph): { errors: GraphIssue[]; warnings: GraphIssue[] } {
  const errors: GraphIssue[] = [];
  const warnings: GraphIssue[] = [];
  const nodes = new Map(g.nodes.map(n => [n.id, n]));
  const starts = g.nodes.filter(n => n.type === 'start');
  if (starts.length !== 1) errors.push({ message: 'O fluxo precisa de exatamente um bloco de Início.' });
  if (g.nodes.length > 300) errors.push({ message: 'Fluxo grande demais (máximo 300 blocos).' });

  for (const e of g.edges) {
    const src = nodes.get(e.source);
    if (!src || !nodes.get(e.target)) { errors.push({ message: 'Há uma ligação apontando para um bloco que não existe.' }); continue; }
    const def = BLOCKS[src.type];
    if (!def.handles(src.data).some(h => h.id === e.sourceHandle)) errors.push({ nodeId: src.id, message: `"${def.label}": ligação de uma saída que não existe mais.` });
  }

  for (const n of g.nodes) {
    const def = BLOCKS[n.type];
    if (!def) { errors.push({ nodeId: n.id, message: `Bloco desconhecido: ${n.type}` }); continue; }
    const d = n.data ?? {};
    const err = (message: string) => errors.push({ nodeId: n.id, message: `"${def.label}": ${message}` });
    if (def.availableInPhase) err(`ainda não disponível (entra na Fase ${def.availableInPhase}).`);
    switch (n.type) {
      case 'send_text': if (!String(d.text ?? '').trim()) err('escreva a mensagem.'); break;
      case 'send_image': case 'send_document': case 'send_audio': if (!d.mediaId) err('escolha o arquivo.'); break;
      case 'menu':
        if (!String(d.text ?? '').trim()) err('escreva a pergunta.');
        if (!Array.isArray(d.options) || d.options.length < 1) err('adicione pelo menos uma opção.');
        if ((d.options ?? []).some((o: any) => !String(o.label ?? '').trim())) err('todas as opções precisam de texto.');
        if (d.saveAs && !VAR_NAME.test(d.saveAs)) err('nome de variável inválido (letras minúsculas, números e _).');
        break;
      case 'ask':
        if (!String(d.text ?? '').trim()) err('escreva a pergunta.');
        if (!VAR_NAME.test(d.saveAs ?? '')) err('informe o nome da variável (letras minúsculas, números e _).');
        break;
      case 'wait_reply': if (d.saveAs && !VAR_NAME.test(d.saveAs)) err('nome de variável inválido.'); break;
      case 'set_variable': if (!VAR_NAME.test(d.name ?? '')) err('nome de variável inválido.'); break;
      case 'condition': if (!Array.isArray(d.rules) || !d.rules.length) err('adicione pelo menos uma regra.'); break;
      case 'keyword': if (!Array.isArray(d.groups) || !d.groups.length || d.groups.some((x: any) => !String(x.keywords ?? '').trim())) err('cada grupo precisa de palavras-chave.'); break;
      case 'add_tag': case 'remove_tag': if (!d.tagId) err('escolha a etiqueta.'); break;
      case 'add_note': if (!String(d.text ?? '').trim()) err('escreva a nota.'); break;
      case 'transfer_department': if (!d.departmentId) err('escolha o departamento.'); break;
      case 'transfer_ai': if (!d.agentId) err('escolha o agente de IA.'); break;
      case 'transfer_agent': if (!d.userId && !d.departmentId) err('escolha o atendente ou o departamento.'); break;
      case 'delay': if (!(Number(d.amount) > 0)) err('informe quanto tempo.'); if (!['seconds', 'minutes', 'hours', 'days'].includes(d.unit)) err('unidade inválida.'); break;
      case 'check_hours': if (d.mode === 'department' && !d.departmentId) err('escolha o departamento.'); break;
      case 'check_weekday': if (!Array.isArray(d.days) || !d.days.length) err('escolha pelo menos um dia.'); break;
      case 'run_flow': if (!d.chatbotId) err('escolha o fluxo.'); break;
    }
  }

  // Blocos que o Início nunca alcança.
  const start = starts[0];
  if (start) {
    if (!g.edges.some(e => e.source === start.id)) errors.push({ nodeId: start.id, message: 'Ligue o Início ao primeiro bloco.' });
    const seen = new Set([start.id]);
    const queue = [start.id];
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of g.edges) if (e.source === id && !seen.has(e.target)) { seen.add(e.target); queue.push(e.target); }
    }
    for (const n of g.nodes) if (!seen.has(n.id)) warnings.push({ nodeId: n.id, message: `"${BLOCKS[n.type]?.label ?? n.type}" não está ligado ao fluxo e nunca será executado.` });
  }
  return { errors, warnings };
}

export function emptyGraph(): BotGraph {
  return { nodes: [{ id: 'start', type: 'start', position: { x: 80, y: 160 }, data: {} }], edges: [] };
}

export const TRIGGER_TYPES = {
  new_conversation: 'Quando uma conversa nova começa',
  keyword: 'Quando a mensagem tiver palavras-chave',
  any_message: 'Qualquer mensagem sem atendente',
  manual: 'Só manualmente (atendente ou outro fluxo)',
} as const;
export type TriggerType = keyof typeof TRIGGER_TYPES;
