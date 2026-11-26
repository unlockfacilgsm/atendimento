import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus } from 'lucide-react';
import { FEATURE_KEYS, LIMIT_KEYS, type FeatureKey, type LimitKey } from '@plataforma/shared';
import { platformApi, errorMessage } from '../../lib/api';
import { fmtMoney } from '../../lib/format';
import { Badge, Button, Card, Checkbox, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Textarea, useToast } from '../../components/ui';

interface Plan {
  id: string; key: string; name: string; description: string; price_cents: number; billing_interval: 'month' | 'year'; trial_days: number;
  limits: Partial<Record<LimitKey, number | null>>; features: Partial<Record<FeatureKey, boolean>>; is_public: boolean; active: boolean; sort_order: number; subscribers: number;
}

export function PlansPage() {
  const q = useQuery({ queryKey: ['p-plans'], queryFn: () => platformApi.get<{ plans: Plan[] }>('/api/platform/plans') });
  const [editing, setEditing] = useState<Plan | 'new' | null>(null);
  return (
    <div className="animate-in">
      <PageHeader title="Planos" description="Preços, limites e recursos. Os limites valem no backend." actions={<Button icon={<Plus className="size-4" />} onClick={() => setEditing('new')}>Novo plano</Button>} />
      {q.isLoading ? <LoadingBlock /> : q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {q.data!.plans.map(p => (
            <Card key={p.id} className="p-5">
              <div className="flex items-start justify-between">
                <div>
                  <p className="font-semibold text-text">{p.name}</p>
                  <p className="text-xs text-muted">{p.key}</p>
                </div>
                <Button size="sm" variant="ghost" onClick={() => setEditing(p)} aria-label="Editar"><Pencil className="size-4" /></Button>
              </div>
              <p className="mt-3 text-xl font-semibold text-text">{p.price_cents ? fmtMoney(p.price_cents) : 'Grátis'}<span className="text-xs font-normal text-muted">{p.price_cents ? (p.billing_interval === 'year' ? '/ano' : '/mês') : ''}</span></p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {!p.active && <Badge tone="danger">inativo</Badge>}
                {!p.is_public && <Badge>oculto no cadastro</Badge>}
                {p.trial_days > 0 && <Badge tone="primary">{p.trial_days} dias de teste</Badge>}
                <Badge>{p.subscribers} assinante(s)</Badge>
              </div>
            </Card>
          ))}
        </div>
      )}
      {editing && <PlanModal plan={editing === 'new' ? null : editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function PlanModal({ plan, onClose }: { plan: Plan | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [f, setF] = useState({
    key: plan?.key ?? '', name: plan?.name ?? '', description: plan?.description ?? '',
    price: plan ? (plan.price_cents / 100).toFixed(2).replace('.', ',') : '0,00',
    billingInterval: plan?.billing_interval ?? 'month', trialDays: String(plan?.trial_days ?? 0),
    isPublic: plan?.is_public ?? true, active: plan?.active ?? true, sortOrder: String(plan?.sort_order ?? 0),
  });
  const [limits, setLimits] = useState<Record<string, string>>(
    Object.fromEntries((Object.keys(LIMIT_KEYS) as LimitKey[]).map(k => [k, plan?.limits[k] === null || plan?.limits[k] === undefined ? '' : String(plan.limits[k])])),
  );
  const [features, setFeatures] = useState<Partial<Record<FeatureKey, boolean>>>(plan?.features ?? {});
  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: f.name, description: f.description, priceCents: Math.round(Number(f.price.replace(/\./g, '').replace(',', '.')) * 100),
        billingInterval: f.billingInterval, trialDays: Number(f.trialDays) || 0, isPublic: f.isPublic, active: f.active, sortOrder: Number(f.sortOrder) || 0,
        limits: Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, v === '' ? null : Number(v)])), features,
      };
      return plan ? platformApi.patch(`/api/platform/plans/${plan.id}`, body) : platformApi.post('/api/platform/plans', { key: f.key, ...body });
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['p-plans'] }); toast('success', 'Plano salvo.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF(x => ({ ...x, [k]: e.target.value }));
  return (
    <Modal open onClose={onClose} size="lg" title={plan ? `Editar ${plan.name}` : 'Novo plano'}
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar</Button></>}>
      <div className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Identificador" hint="Não muda depois de criado.">{id => <Input id={id} value={f.key} disabled={!!plan} onChange={set('key')} placeholder="profissional" />}</Field>
          <Field label="Nome">{id => <Input id={id} value={f.name} onChange={set('name')} />}</Field>
          <Field label="Preço (R$)">{id => <Input id={id} inputMode="decimal" value={f.price} onChange={set('price')} />}</Field>
          <Field label="Cobrança">{id => <Select id={id} value={f.billingInterval} onChange={set('billingInterval')}><option value="month">Mensal</option><option value="year">Anual</option></Select>}</Field>
          <Field label="Dias de teste grátis">{id => <Input id={id} inputMode="numeric" value={f.trialDays} onChange={set('trialDays')} />}</Field>
          <Field label="Ordem de exibição">{id => <Input id={id} inputMode="numeric" value={f.sortOrder} onChange={set('sortOrder')} />}</Field>
          <Field label="Descrição" className="sm:col-span-2">{id => <Textarea id={id} rows={2} value={f.description} onChange={set('description')} />}</Field>
        </div>
        <div className="flex flex-wrap gap-6">
          <Checkbox checked={f.active} onChange={v => setF(x => ({ ...x, active: v }))} label="Ativo" description="Inativo: ninguém novo assina." />
          <Checkbox checked={f.isPublic} onChange={v => setF(x => ({ ...x, isPublic: v }))} label="Aparece no cadastro" />
        </div>
        <div>
          <p className="mb-1 text-[13px] font-medium text-text">Limites</p>
          <p className="mb-3 text-xs text-muted">Vazio = ilimitado.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            {(Object.keys(LIMIT_KEYS) as LimitKey[]).map(k => (
              <Field key={k} label={LIMIT_KEYS[k]}>{id => <Input id={id} inputMode="numeric" placeholder="ilimitado" value={limits[k]} onChange={e => setLimits(l => ({ ...l, [k]: e.target.value.replace(/\D/g, '') }))} />}</Field>
            ))}
          </div>
        </div>
        <div>
          <p className="mb-2 text-[13px] font-medium text-text">Recursos incluídos</p>
          <div className="grid gap-2 sm:grid-cols-3">
            {(Object.keys(FEATURE_KEYS) as FeatureKey[]).map(k => <Checkbox key={k} checked={!!features[k]} onChange={v => setFeatures(x => ({ ...x, [k]: v }))} label={FEATURE_KEYS[k]} />)}
          </div>
        </div>
      </div>
    </Modal>
  );
}
