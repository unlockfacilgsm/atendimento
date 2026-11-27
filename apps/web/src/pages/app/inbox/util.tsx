import { useState, type ReactNode } from 'react';
import { fmtDate, fmtDateTime } from '../../../lib/format';
import { Avatar } from '../../../components/ui';
import type { Contact } from './types';

export const timeOnly = (iso: string) => fmtDateTime(iso).split(' ').slice(1).join(' ');

export function relShort(iso: string) {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return timeOnly(iso);
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'ontem';
  return fmtDate(iso).slice(0, 5);
}

export function waitingFor(iso: string | null): string {
  if (!iso) return '';
  const min = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'agora';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
}

export function ContactAvatar({ contact, size = 40 }: { contact: Contact; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (contact.avatarUrl && !broken) return <img src={contact.avatarUrl} onError={() => setBroken(true)} alt="" className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return <Avatar name={contact.name} size={size} />;
}

export function fmtSize(n: number) { return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }

// Formatação do WhatsApp: *negrito*, _itálico_, ~riscado~, links (sem HTML: o React escapa tudo).
export function formatWa(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /(\*[^*\n]+\*|_[^_\n]+_|~[^~\n]+~|https?:\/\/[^\s]+)/g;
  let last = 0;
  let k = 0;
  for (const match of text.matchAll(re)) {
    const t = match[0];
    if (match.index! > last) parts.push(text.slice(last, match.index));
    if (t.startsWith('http')) parts.push(<a key={k++} href={t} target="_blank" rel="noopener noreferrer nofollow" className="break-all text-primary underline">{t}</a>);
    else if (t[0] === '*') parts.push(<strong key={k++}>{t.slice(1, -1)}</strong>);
    else if (t[0] === '_') parts.push(<em key={k++}>{t.slice(1, -1)}</em>);
    else parts.push(<s key={k++}>{t.slice(1, -1)}</s>);
    last = match.index! + t.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

// Aviso sonoro de mensagem nova (Web Audio, sem arquivo). Preferência por navegador.
const SOUND_KEY = 'inbox-sound';
export function soundEnabled(): boolean { try { return localStorage.getItem(SOUND_KEY) !== '0'; } catch { return true; } }
export function setSoundEnabled(v: boolean) { try { localStorage.setItem(SOUND_KEY, v ? '1' : '0'); } catch { /* */ } }
let ctx: AudioContext | null = null;
export function ping() {
  if (!soundEnabled()) return;
  try {
    ctx ??= new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(880, ctx.currentTime);
    o.frequency.setValueAtTime(1320, ctx.currentTime + 0.09);
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.3);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.32);
  } catch { /* navegador sem áudio */ }
}

const EVENT_TEXT: Record<string, (e: { actor_name: string | null; target_name: string | null; data: any }) => string> = {
  assigned: e => e.data?.reason === 'self' ? `${e.actor_name ?? 'Alguém'} assumiu o atendimento`
    : e.data?.reason === 'auto' || (!e.actor_name && e.data?.reason !== 'manual') ? `Distribuída automaticamente para ${e.target_name ?? 'um atendente'}`
    : `${e.actor_name ?? 'Sistema'} atribuiu a ${e.target_name ?? 'um atendente'}`,
  unassigned: e => `${e.actor_name ?? 'Alguém'} liberou a conversa`,
  transferred: e => e.data?.departmentName ? `${e.actor_name ?? 'Sistema'} transferiu para ${e.data.departmentName}` : `${e.actor_name ?? 'Alguém'} transferiu para ${e.target_name ?? 'outro atendente'}`,
  department_set: e => `Entrou na fila de ${e.data?.departmentName ?? 'um departamento'}`,
  closed: e => e.data?.reason === 'inactivity' ? 'Finalizada automaticamente por inatividade' : `${e.actor_name ?? 'Alguém'} finalizou`,
  reopened: e => `${e.actor_name ?? 'Alguém'} reabriu`,
  priority_on: e => `${e.actor_name ?? 'Alguém'} marcou como prioritária`,
  priority_off: e => `${e.actor_name ?? 'Alguém'} tirou a prioridade`,
  hold_on: e => `${e.actor_name ?? 'Alguém'} colocou em espera`,
  hold_off: e => `${e.actor_name ?? 'Alguém'} tirou da espera`,
  private_on: e => `${e.actor_name ?? 'Alguém'} privou a conversa`,
  private_off: e => `${e.actor_name ?? 'Alguém'} liberou a conversa para a equipe`,
  bot_started: () => 'Robô iniciou o atendimento',
  bot_finished: () => 'Robô terminou: aguardando atendente',
  bot_error: e => `Robô parou por erro${e.data?.error ? `: ${e.data.error}` : ''}`,
  bot_paused: () => 'Robô pausado (respondido pelo celular)',
  opt_out: () => 'Cliente pediu para não receber mais campanhas (SAIR)',
  opt_in: () => 'Cliente voltou a aceitar campanhas',
  followup_sent: e => `Acompanhamento automático enviado${e.data?.rule ? ` (${e.data.rule})` : ''}`,
  ai_started: e => `Agente de IA ${e.data?.agentName ?? ''} assumiu a conversa`,
  ai_handoff: e => `IA passou para as pessoas${e.data?.reason ? ` (${e.data.reason})` : ''}`,
  ai_error: e => `Erro da IA${e.data?.error ? `: ${e.data.error}` : ''}`,
  bot_resumed: e => `${e.actor_name ?? 'Alguém'} devolveu ao robô`,
  note_added: e => `${e.actor_name ?? 'Alguém'} adicionou uma nota interna`,
};
export const eventText = (e: { type: string; actor_name: string | null; target_name: string | null; data: any }) => (EVENT_TEXT[e.type] ?? (() => e.type))(e);
