import { BLOCKS, isOpenAt, renderTemplate, type BotGraph, type BotNode, type BusinessHours } from '@plataforma/shared';

// Motor dos chatbots. Não conhece banco nem WhatsApp: recebe o fluxo, o estado
// e um evento, e age pelo "BotIO". O mesmo motor roda de verdade (runtime.ts)
// e no simulador do editor — o que se testa é exatamente o que vai rodar.

export interface BotState {
  nodeId: string | null;
  vars: Record<string, string>;
  /** Esperando resposta do cliente ou um tempo passar. */
  waiting: null | { kind: 'input' | 'timer'; nodeId: string; until: string | null; retries: number };
  /** Fluxo em execução (muda com "Executar outro fluxo"). */
  flow: { chatbotId: string | null; versionId: string | null };
  steps: number;
}

/** resume = continuar exatamente no bloco onde parou (devolvido ao robô). */
export type BotEvent = { type: 'start' } | { type: 'resume' } | { type: 'message'; text: string } | { type: 'timeout' };

export type BotStatus = 'waiting_input' | 'waiting_timer' | 'finished' | 'transferred' | 'closed' | 'error';

export interface ContactSnapshot {
  name: string; phone: string; email: string; company: string; city: string; state: string;
  customFields: Record<string, unknown>; tagIds: string[]; hasPurchase: boolean; isRegistered: boolean;
}

export interface BotIO {
  timezone: string;
  /** Feriados da empresa (AAAA-MM-DD): o bloco "Verificar horário" considera fechado. */
  holidays?: string[];
  baseValues(): Promise<Record<string, string>>;
  sendText(text: string): Promise<void>;
  sendMedia(mediaId: string, caption?: string): Promise<void>;
  addTag(tagId: string): Promise<void>;
  removeTag(tagId: string): Promise<void>;
  addNote(text: string): Promise<void>;
  setPriority(value: boolean): Promise<void>;
  rate(score: number): Promise<void>;
  transferDepartment(departmentId: string, message?: string): Promise<void>;
  transferAgent(userId: string | null, departmentId: string | null, message?: string): Promise<void>;
  /** Agente de IA assume a conversa (com mensagem opcional; sem mensagem, a IA responde a última do cliente). */
  transferAi(agentId: string, message?: string): Promise<void>;
  close(message?: string): Promise<void>;
  contact(): Promise<ContactSnapshot>;
  departmentHours(departmentId: string): Promise<BusinessHours | null>;
  loadFlow(chatbotId: string): Promise<{ graph: BotGraph; versionId: string } | null>;
  log(node: BotNode | null, outcome: string, detail?: Record<string, unknown>): Promise<void>;
  now(): Date;
}

export interface RunResult { state: BotState; status: BotStatus; error?: string }

const MAX_STEPS_PER_RUN = 60;
const MAX_FLOW_SWITCHES = 5;

// Sem acento, minúsculo e SEM pontuação ("horário?" → "horario"), para comparar palavras.
export const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const words = (csv: string) => String(csv ?? '').split(/[,;\n]/).map(norm).filter(Boolean);

/** Escolha do menu: número ("1", "1)", "opção 1"), texto da opção ou palavra-chave da opção. */
export function matchMenu(options: { id: string; label: string; keywords?: string }[], input: string): string | null {
  const t = norm(input);
  if (!t) return null;
  const num = /^(?:opcao\s*)?(\d{1,2})\b/.exec(t);
  if (num) { const o = options[Number(num[1]) - 1]; if (o) return o.id; }
  for (const o of options) if (norm(o.label) === t) return o.id;
  for (const o of options) if (t.length >= 3 && norm(o.label).includes(t)) return o.id;
  for (const o of options) if (words(o.keywords ?? '').some(k => k && (` ${t} `).includes(` ${k} `))) return o.id;
  for (const o of options) if (t.length >= 4 && t.includes(norm(o.label))) return o.id;
  return null;
}

export function validateAnswer(kind: string, input: string): string | null {
  const v = input.trim();
  if (!v) return null;
  if (kind === 'number') { const n = v.replace(/\./g, '').replace(',', '.'); return /^-?\d+(\.\d+)?$/.test(n) ? n : null; }
  if (kind === 'email') return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? v.toLowerCase() : null;
  if (kind === 'phone') { const d = v.replace(/\D/g, ''); return d.length >= 10 && d.length <= 15 ? d : null; }
  if (kind === 'date') { const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v); return m ? `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}` : null; }
  return v.slice(0, 1000);
}

function compare(op: string, actual: string, expected: string): boolean {
  const a = norm(actual), e = norm(expected);
  switch (op) {
    case 'equals': return a === e;
    case 'not_equals': return a !== e;
    case 'contains': return e !== '' && a.includes(e);
    case 'not_contains': return !a.includes(e);
    case 'empty': return a === '';
    case 'not_empty': return a !== '';
    case 'gt': return Number(actual.replace(',', '.')) > Number(expected.replace(',', '.'));
    case 'lt': return Number(actual.replace(',', '.')) < Number(expected.replace(',', '.'));
    default: return false;
  }
}

const UNIT_MS: Record<string, number> = { seconds: 1000, minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

export function startState(graph: BotGraph, flow: BotState['flow']): BotState {
  const start = graph.nodes.find(n => n.type === 'start');
  return { nodeId: start?.id ?? null, vars: {}, waiting: null, flow, steps: 0 };
}

/** Executa o fluxo a partir do estado até precisar esperar ou terminar. */
export async function runBot(graphIn: BotGraph, stateIn: BotState, event: BotEvent, io: BotIO): Promise<RunResult> {
  let graph = graphIn;
  const state: BotState = { ...stateIn, vars: { ...stateIn.vars }, waiting: stateIn.waiting ? { ...stateIn.waiting } : null };
  let switches = 0;
  let pendingHandle: string | null = null;
  let lastMessage = event.type === 'message' ? event.text : state.vars.resposta ?? '';
  if (event.type === 'message') state.vars.resposta = event.text.slice(0, 1000);

  const nodeById = (id: string | null) => (id ? graph.nodes.find(n => n.id === id) ?? null : null);
  const follow = (node: BotNode, handle: string) => graph.edges.find(e => e.source === node.id && e.sourceHandle === handle)?.target ?? null;
  const values = async () => ({ ...(await io.baseValues()), ...state.vars });
  const render = async (t: string) => renderTemplate(t ?? '', await values());
  const waitInput = (node: BotNode, minutes: number | null | undefined, retries = 0): RunResult => {
    state.waiting = { kind: 'input', nodeId: node.id, until: minutes ? new Date(io.now().getTime() + minutes * 60_000).toISOString() : null, retries };
    state.nodeId = node.id;
    return { state, status: 'waiting_input' };
  };

  // 1) Retomada: resposta do cliente ou tempo esgotado em um bloco que estava esperando.
  if (state.waiting) {
    const node = nodeById(state.waiting.nodeId);
    const w = state.waiting;
    state.waiting = null;
    if (!node) return { state, status: 'error', error: 'O bloco em espera não existe mais nesta versão do fluxo.' };
    if (event.type === 'timeout') {
      pendingHandle = w.kind === 'timer' ? 'next' : 'timeout';
      await io.log(node, w.kind === 'timer' ? 'next' : 'timeout');
    } else if (event.type === 'message' && w.kind === 'input') {
      const d = node.data;
      if (node.type === 'menu') {
        const chosen = matchMenu(d.options ?? [], event.text);
        if (chosen) {
          const opt = (d.options as any[]).find(o => o.id === chosen);
          if (d.saveAs) state.vars[d.saveAs] = opt?.label ?? event.text;
          pendingHandle = chosen;
        } else if (w.retries < Number(d.maxRetries ?? 2)) {
          if (d.invalidText) await io.sendText(await render(d.invalidText));
          await io.log(node, 'invalid', { input: event.text.slice(0, 200), retry: w.retries + 1 });
          return waitInput(node, d.timeoutMinutes, w.retries + 1);
        } else pendingHandle = 'invalid';
      } else if (node.type === 'ask') {
        const ok = validateAnswer(d.validate ?? 'text', event.text);
        if (ok !== null) { state.vars[d.saveAs] = ok; pendingHandle = 'next'; }
        else if (w.retries < Number(d.maxRetries ?? 2)) {
          if (d.invalidText) await io.sendText(await render(d.invalidText));
          await io.log(node, 'invalid', { input: event.text.slice(0, 200), retry: w.retries + 1 });
          return waitInput(node, d.timeoutMinutes, w.retries + 1);
        } else pendingHandle = 'invalid';
      } else if (node.type === 'wait_reply') {
        if (d.saveAs) state.vars[d.saveAs] = event.text.slice(0, 1000);
        pendingHandle = 'next';
      } else if (node.type === 'rating') {
        const score = Number((/[1-5]/.exec(event.text) ?? [])[0]);
        if (score >= 1 && score <= 5) {
          await io.rate(score);
          state.vars.avaliacao = String(score);
          if (d.thanksText) await io.sendText(await render(d.thanksText));
          pendingHandle = 'next';
        } else if (w.retries < 1) {
          await io.sendText('Responda com um número de 1 a 5, por favor.');
          return waitInput(node, d.timeoutMinutes, w.retries + 1);
        } else pendingHandle = 'next';
      } else pendingHandle = 'next';
      if (pendingHandle) await io.log(node, pendingHandle, { input: event.text.slice(0, 200) });
    } else if (event.type === 'message' && w.kind === 'timer') {
      // Cliente escreveu durante uma pausa: a pausa continua.
      state.waiting = w;
      return { state, status: 'waiting_timer' };
    }
    const target = follow(node, pendingHandle ?? 'next');
    state.nodeId = target;
    if (!target) { await io.log(node, 'end'); return { state, status: 'finished' }; }
  } else if (event.type === 'start') {
    const start = nodeById(state.nodeId) ?? graph.nodes.find(n => n.type === 'start') ?? null;
    if (!start) return { state, status: 'error', error: 'Fluxo sem bloco de Início.' };
    await io.log(start, 'next');
    state.nodeId = follow(start, 'next');
    if (!state.nodeId) return { state, status: 'finished' };
  }

  // 2) Executa blocos em sequência.
  for (let i = 0; i < MAX_STEPS_PER_RUN; i++) {
    const node = nodeById(state.nodeId);
    if (!node) return { state, status: 'finished' };
    state.steps++;
    const d = node.data ?? {};
    const go = async (handle: string, detail?: Record<string, unknown>) => {
      await io.log(node, handle, detail);
      state.nodeId = follow(node, handle);
      return state.nodeId;
    };
    try {
      if (BLOCKS[node.type]?.availableInPhase) throw new Error(`Bloco "${BLOCKS[node.type].label}" ainda não está disponível.`);
      switch (node.type) {
        case 'start': if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'send_text': await io.sendText(await render(d.text)); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'send_image': case 'send_document': case 'send_audio':
          await io.sendMedia(d.mediaId, d.caption ? await render(d.caption) : undefined);
          if (!(await go('next'))) return { state, status: 'finished' };
          break;
        case 'menu': {
          const opts = (d.options as any[]) ?? [];
          await io.sendText(`${await render(d.text)}\n\n${opts.map((o, idx) => `*${idx + 1}* - ${o.label}`).join('\n')}`);
          await io.log(node, 'waiting');
          return waitInput(node, d.timeoutMinutes);
        }
        case 'ask': await io.sendText(await render(d.text)); await io.log(node, 'waiting'); return waitInput(node, d.timeoutMinutes);
        case 'wait_reply': await io.log(node, 'waiting'); return waitInput(node, d.timeoutMinutes);
        case 'rating': await io.sendText(await render(d.text)); await io.log(node, 'waiting'); return waitInput(node, d.timeoutMinutes);
        case 'set_variable': state.vars[d.name] = (await render(d.value ?? '')).slice(0, 1000); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'condition': {
          const contact = (d.rules as any[]).some(r => ['contact', 'tag', 'has_purchase', 'is_registered'].includes(r.source)) ? await io.contact() : null;
          const results = (d.rules as any[]).map(r => {
            if (r.source === 'variable') return compare(r.op, state.vars[r.key] ?? '', r.value ?? '');
            if (r.source === 'last_message') return compare(r.op, lastMessage, r.value ?? '');
            if (r.source === 'contact') {
              const field = ['name', 'phone', 'email', 'company', 'city', 'state'].includes(r.key) ? (contact as any)[r.key] : contact!.customFields[r.key];
              return compare(r.op, field === null || field === undefined ? '' : String(field), r.value ?? '');
            }
            if (r.source === 'tag') { const has = contact!.tagIds.includes(r.value); return r.op === 'not_has' ? !has : has; }
            if (r.source === 'has_purchase') return r.op === 'not_has' ? !contact!.hasPurchase : contact!.hasPurchase;
            if (r.source === 'is_registered') return r.op === 'not_has' ? !contact!.isRegistered : contact!.isRegistered;
            return false;
          });
          const ok = d.match === 'any' ? results.some(Boolean) : results.every(Boolean);
          if (!(await go(ok ? 'true' : 'false'))) return { state, status: 'finished' };
          break;
        }
        case 'keyword': {
          const t = ` ${norm(lastMessage)} `;
          const hit = (d.groups as any[]).find(g => words(g.keywords).some(k => t.includes(` ${k} `) || (k.length >= 5 && t.includes(k))));
          if (!(await go(hit ? hit.id : 'else', { matched: hit?.label ?? null }))) return { state, status: 'finished' };
          break;
        }
        case 'add_tag': await io.addTag(d.tagId); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'remove_tag': await io.removeTag(d.tagId); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'add_note': await io.addNote(await render(d.text)); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'set_priority': await io.setPriority(d.value !== false); if (!(await go('next'))) return { state, status: 'finished' }; break;
        case 'contact_info': {
          const c = await io.contact();
          Object.assign(state.vars, {
            contato_nome: c.name, contato_telefone: c.phone, contato_email: c.email, contato_empresa: c.company,
            contato_cidade: c.city, contato_estado: c.state, contato_ja_comprou: c.hasPurchase ? 'sim' : 'nao',
          });
          for (const [k, v] of Object.entries(c.customFields)) state.vars[`contato_${k}`] = v === null || v === undefined ? '' : String(v);
          if (!(await go('next'))) return { state, status: 'finished' };
          break;
        }
        case 'delay': {
          const ms = Math.min(Number(d.amount) * (UNIT_MS[d.unit] ?? 1000), 30 * 86_400_000);
          state.waiting = { kind: 'timer', nodeId: node.id, until: new Date(io.now().getTime() + ms).toISOString(), retries: 0 };
          await io.log(node, 'waiting', { ms });
          return { state, status: 'waiting_timer' };
        }
        case 'check_hours': {
          const hours = d.mode === 'department' ? await io.departmentHours(d.departmentId) : (d.hours as BusinessHours);
          const open = isOpenAt(hours, io.timezone, io.now(), io.holidays ?? []);
          if (!(await go(open ? 'open' : 'closed'))) return { state, status: 'finished' };
          break;
        }
        case 'check_weekday': {
          const wd = new Intl.DateTimeFormat('en-US', { timeZone: io.timezone, weekday: 'short' }).format(io.now());
          const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(wd);
          if (!(await go((d.days as number[]).includes(day) ? 'match' : 'else'))) return { state, status: 'finished' };
          break;
        }
        case 'run_flow': {
          if (++switches > MAX_FLOW_SWITCHES) throw new Error('Fluxos chamando uns aos outros demais (possível ciclo).');
          const other = await io.loadFlow(d.chatbotId);
          if (!other) throw new Error('O fluxo escolhido não existe ou não está publicado.');
          await io.log(node, 'run_flow', { chatbotId: d.chatbotId });
          graph = other.graph;
          state.flow = { chatbotId: d.chatbotId, versionId: other.versionId };
          const start = graph.nodes.find(n => n.type === 'start');
          state.nodeId = start ? follow(start, 'next') : null;
          if (!state.nodeId) return { state, status: 'finished' };
          break;
        }
        case 'transfer_department': await io.transferDepartment(d.departmentId, d.message ? await render(d.message) : undefined); await io.log(node, 'transferred'); return { state, status: 'transferred' };
        case 'transfer_ai': await io.transferAi(d.agentId, d.message ? await render(d.message) : undefined); await io.log(node, 'transferred', { agentId: d.agentId }); return { state, status: 'transferred' };
        case 'transfer_agent': await io.transferAgent(d.userId ?? null, d.departmentId ?? null, d.message ? await render(d.message) : undefined); await io.log(node, 'transferred'); return { state, status: 'transferred' };
        case 'close': await io.close(d.message ? await render(d.message) : undefined); await io.log(node, 'closed'); return { state, status: 'closed' };
        default: throw new Error(`Bloco não suportado: ${node.type}`);
      }
    } catch (err) {
      const message = (err as Error).message || 'Erro desconhecido';
      await io.log(node, 'error', { error: message });
      return { state, status: 'error', error: `${BLOCKS[node.type]?.label ?? node.type}: ${message}` };
    }
  }
  return { state, status: 'error', error: `O fluxo executou mais de ${MAX_STEPS_PER_RUN} blocos seguidos sem esperar o cliente (possível ciclo).` };
}
