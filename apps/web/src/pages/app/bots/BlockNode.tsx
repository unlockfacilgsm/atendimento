import { memo } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import {
  AlarmClock, BellRing, Bot, CalendarDays, Clock, FileText, Flag, GitBranch, Image, KeyRound, List, MessageCircleQuestion, MessageSquare,
  Mic, Play, Repeat, SquareStack, Star, StickyNote, Tag, TagsIcon, UserRound, Users, Variable, XCircle, Sparkles,
} from 'lucide-react';
import { BLOCKS, CONDITION_OPS, CONDITION_SOURCES, type BlockCategory, type BotNodeType } from '@plataforma/shared';
import { cx } from '../../../components/ui';

export interface BlockData extends Record<string, unknown> {
  kind: BotNodeType;
  config: Record<string, any>;
  issues?: string[];
  active?: boolean;     // destacado pelo simulador
  lookup?: (kind: 'tag' | 'department' | 'user' | 'chatbot' | 'media' | 'ai', id: string) => string | undefined;
}

export const CATEGORY_COLOR: Record<BlockCategory, string> = {
  'Início': '#10b981', Mensagens: '#0ea5e9', Perguntas: '#8b5cf6', 'Lógica': '#f59e0b', 'Ações': '#64748b', Atendimento: '#ef4444',
};

export const BLOCK_ICON: Record<BotNodeType, typeof Play> = {
  start: Play, send_text: MessageSquare, send_image: Image, send_document: FileText, send_audio: Mic, menu: List, ask: MessageCircleQuestion,
  wait_reply: AlarmClock, set_variable: Variable, condition: GitBranch, keyword: KeyRound, add_tag: Tag, remove_tag: TagsIcon, add_note: StickyNote,
  transfer_agent: UserRound, transfer_department: Users, transfer_ai: Sparkles, delay: Clock, check_hours: BellRing, check_weekday: CalendarDays,
  contact_info: SquareStack, run_flow: Repeat, close: XCircle, rating: Star, set_priority: Flag,
};

const UNIT = { seconds: 's', minutes: 'min', hours: 'h', days: 'dia(s)' } as Record<string, string>;
const DAYS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

/** Resumo do conteúdo do bloco, mostrado no canvas. */
export function summary(kind: BotNodeType, c: Record<string, any>, lookup?: BlockData['lookup']): string {
  const name = (k: Parameters<NonNullable<BlockData['lookup']>>[0], id?: string | null) => (id ? lookup?.(k, id) ?? '(removido)' : '—');
  switch (kind) {
    case 'start': return 'O fluxo começa aqui.';
    case 'send_text': case 'add_note': return c.text || 'Sem texto';
    case 'send_image': case 'send_document': case 'send_audio': return c.mediaId ? name('media', c.mediaId) : 'Nenhum arquivo';
    case 'menu': case 'ask': case 'rating': return c.text || '';
    case 'wait_reply': return `${c.saveAs ? `Guarda em {{${c.saveAs}}}` : 'Espera a resposta'}${c.timeoutMinutes ? ` · até ${c.timeoutMinutes} min` : ''}`;
    case 'set_variable': return `{{${c.name || '?'}}} = ${c.value || ''}`;
    case 'condition': return (c.rules ?? []).map((r: any) => `${CONDITION_SOURCES[r.source as keyof typeof CONDITION_SOURCES] ?? r.source}${r.key ? ` ${r.key}` : ''} ${CONDITION_OPS[r.op as keyof typeof CONDITION_OPS] ?? r.op} ${r.source === 'tag' ? name('tag', r.value) : r.value ?? ''}`).join(c.match === 'any' ? ' OU ' : ' E ');
    case 'keyword': return (c.groups ?? []).map((g: any) => g.keywords).join(' | ');
    case 'add_tag': case 'remove_tag': return name('tag', c.tagId);
    case 'set_priority': return c.value === false ? 'Tirar prioridade' : 'Marcar como prioritária';
    case 'contact_info': return 'Variáveis contato_nome, contato_email…';
    case 'delay': return `${c.amount ?? '?'} ${UNIT[c.unit] ?? ''}`;
    case 'check_hours': return c.mode === 'department' ? `Horário de ${name('department', c.departmentId)}` : 'Horário personalizado';
    case 'check_weekday': return (c.days ?? []).map((d: number) => DAYS[d]).join(', ');
    case 'run_flow': return name('chatbot', c.chatbotId);
    case 'transfer_department': return name('department', c.departmentId);
    case 'transfer_agent': return c.userId ? name('user', c.userId) : `Próximo disponível de ${name('department', c.departmentId)}`;
    case 'transfer_ai': return name('ai', c.agentId);
    case 'close': return c.message || 'Finaliza a conversa';
  }
}

function BlockNodeImpl({ data, selected }: NodeProps) {
  const d = data as BlockData;
  const def = BLOCKS[d.kind];
  const Icon = BLOCK_ICON[d.kind] ?? Bot;
  const color = CATEGORY_COLOR[def.category];
  const handles = def.handles(d.config);
  return (
    <div className={cx('w-64 rounded-xl border bg-surface text-left shadow-sm transition',
      selected ? 'border-primary ring-4 ring-[var(--ring)]' : d.issues?.length ? 'border-danger' : 'border-border',
      d.active && 'ring-4 ring-success/40', !!def.availableInPhase && 'opacity-60')}>
      {d.kind !== 'start' && <Handle type="target" position={Position.Left} className="!size-3 !border-2 !border-surface !bg-muted" />}
      <div className="flex items-center gap-2 rounded-t-xl px-3 py-2 text-[13px] font-semibold text-white" style={{ background: color }}>
        <Icon className="size-4 shrink-0" />{def.label}
      </div>
      <p className="line-clamp-3 whitespace-pre-wrap px-3 py-2 text-xs text-muted">{summary(d.kind, d.config, d.lookup) || ' '}</p>
      {d.issues?.length ? <p className="px-3 pb-2 text-[11px] text-danger">{d.issues[0]}</p> : null}
      {handles.length > 0 && (
        <div className="border-t border-border py-1">
          {handles.map(h => (
            <div key={h.id} className="relative py-1 pl-3 pr-5 text-right text-[11px] text-text">
              <span className="block truncate">{h.label}</span>
              <Handle type="source" position={Position.Right} id={h.id} className="!size-3 !border-2 !border-surface" style={{ background: color }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export const BlockNode = memo(BlockNodeImpl);
