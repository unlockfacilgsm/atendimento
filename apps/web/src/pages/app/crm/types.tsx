import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, Plus, Tag as TagIcon } from 'lucide-react';
import { api } from '../../../lib/api';
import { Input, Select, cx } from '../../../components/ui';

export interface Tag { id: string; name: string; color: string; description?: string; contacts?: number }
export interface CustomField { id: string; entity: 'contact' | 'deal'; key: string; label: string; type: 'text' | 'number' | 'currency' | 'date' | 'select' | 'boolean'; options: string[]; sort_order: number }
export interface Contact {
  id: string; name: string; firstName: string | null; lastName: string | null; pushName: string | null; phone: string | null; email: string | null;
  company: string | null; city: string | null; state: string | null; source: string; observations: string | null;
  owner: { id: string; name: string } | null; department: { id: string; name: string } | null;
  customFields: Record<string, unknown>; tags: Tag[]; openDeals: number; optOut: boolean; avatarUrl: string | null;
  lastInteractionAt: string | null; createdAt: string;
}
export interface Stage { id: string; name: string; color: string; kind: 'open' | 'won' | 'lost'; sort_order: number; automation: { addTagIds?: string[]; removeTagIds?: string[]; message?: string } }
export interface Pipeline { id: string; name: string; description: string; stages: Stage[] }
export interface Deal {
  id: string; pipelineId: string; stageId: string; stageName: string; status: 'open' | 'won' | 'lost'; title: string; valueCents: number;
  product: string | null; notes: string | null; customFields: Record<string, unknown>;
  contact: { id: string; name: string; phone: string | null; avatarUrl: string | null };
  owner: { id: string; name: string } | null; department: { id: string; name: string } | null; tags: Tag[];
  position: number; lostReason: string | null; closedAt: string | null; lastInteractionAt: string | null; stageEnteredAt: string; createdAt: string;
}
export interface Member { user_id: string; name: string; status: string }

export const SOURCE_LABEL: Record<string, string> = { whatsapp: 'WhatsApp', manual: 'Cadastro manual', importacao: 'Importação' };

export const useTags = () => useQuery({ queryKey: ['tags'], queryFn: () => api.get<{ tags: Tag[] }>('/api/tags') });
export const useFields = () => useQuery({ queryKey: ['custom-fields'], queryFn: () => api.get<{ fields: CustomField[] }>('/api/custom-fields') });
export const useMembers = () => useQuery({ queryKey: ['team-members-basic'], queryFn: () => api.get<{ agents: { id: string; name: string }[] }>('/api/agents') });

export function money(cents: number) { return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
export function parseMoney(s: string): number { const n = Number(s.replace(/[^\d,.-]/g, '').replace(/\./g, '').replace(',', '.')); return Number.isFinite(n) ? Math.round(n * 100) : 0; }

export function TagChip({ tag, onRemove }: { tag: Tag; onRemove?: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ background: `${tag.color}22`, color: tag.color }}>
      {tag.name}{onRemove && <button onClick={onRemove} className="cursor-pointer opacity-70 hover:opacity-100" aria-label={`Remover ${tag.name}`}>×</button>}
    </span>
  );
}

/** Seleção de etiquetas com busca. */
export function TagPicker({ value, onChange }: { value: string[]; onChange: (ids: string[]) => void }) {
  const tags = useTags();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const all = tags.data?.tags ?? [];
  const selected = all.filter(t => value.includes(t.id));
  return (
    <div className="relative">
      <div className="flex min-h-10 flex-wrap items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1.5">
        {selected.map(t => <TagChip key={t.id} tag={t} onRemove={() => onChange(value.filter(v => v !== t.id))} />)}
        <button type="button" onClick={() => setOpen(o => !o)} className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-muted hover:bg-surface-2 cursor-pointer"><Plus className="size-3" />etiqueta</button>
      </div>
      {open && (
        <div className="absolute z-30 mt-1 w-full rounded-xl border border-border bg-surface p-1 shadow-xl" onMouseLeave={() => setOpen(false)}>
          <Input className="mb-1 h-8" placeholder="Buscar etiqueta" value={q} onChange={e => setQ(e.target.value)} autoFocus />
          <div className="max-h-52 overflow-y-auto">
            {all.filter(t => t.name.toLowerCase().includes(q.toLowerCase())).map(t => (
              <button key={t.id} type="button" onClick={() => onChange(value.includes(t.id) ? value.filter(v => v !== t.id) : [...value, t.id])}
                className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-sm hover:bg-surface-2 cursor-pointer">
                <span className="flex items-center gap-2"><span className="size-2.5 rounded-full" style={{ background: t.color }} />{t.name}</span>
                {value.includes(t.id) && <Check className="size-4 text-primary" />}
              </button>
            ))}
            {all.length === 0 && <p className="flex items-center gap-1 px-2 py-2 text-xs text-muted"><TagIcon className="size-3" />Nenhuma etiqueta. Crie em Contatos → Etiquetas.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/** Campo personalizado conforme o tipo definido pela empresa. */
export function CustomFieldInput({ field, value, onChange }: { field: CustomField; value: unknown; onChange: (v: unknown) => void }) {
  const v = value === null || value === undefined ? '' : String(value);
  if (field.type === 'select') return <Select value={v} onChange={e => onChange(e.target.value || null)}><option value="">—</option>{field.options.map(o => <option key={o} value={o}>{o}</option>)}</Select>;
  if (field.type === 'boolean') return <Select value={v === '' ? '' : v === 'true' ? 'true' : 'false'} onChange={e => onChange(e.target.value === '' ? null : e.target.value === 'true')}><option value="">—</option><option value="true">Sim</option><option value="false">Não</option></Select>;
  if (field.type === 'date') return <Input type="date" value={v} onChange={e => onChange(e.target.value || null)} />;
  if (field.type === 'number' || field.type === 'currency') return <Input inputMode="decimal" value={v} onChange={e => onChange(e.target.value)} />;
  return <Input value={v} onChange={e => onChange(e.target.value)} />;
}

export function fieldDisplay(field: CustomField, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (field.type === 'boolean') return value ? 'Sim' : 'Não';
  if (field.type === 'currency') return money(Math.round(Number(value) * 100));
  if (field.type === 'date') { const [y, m, d] = String(value).split('-'); return `${d}/${m}/${y}`; }
  return String(value);
}

export const kindTone = (k: Stage['kind']) => (k === 'won' ? 'success' : k === 'lost' ? 'danger' : 'neutral') as 'success' | 'danger' | 'neutral';
export { cx };
