import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Ban, LogOut, Play, Plus, Trash2 } from 'lucide-react';
import { LIMIT_KEYS, SUBSCRIPTION_STATUS, type LimitKey } from '@jarvis/shared';
import { platformApi, errorMessage } from '../../lib/api';
import { SUB_STATUS, TENANT_STATUS, actionLabel, fmtDate, fmtDateTime, fmtMoney } from '../../lib/format';
import { Badge, Button, Card, CardHeader, Checkbox, ConfirmDialog, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, Select, Textarea, useToast } from '../../components/ui';

interface Detail {
  tenant: { id: string; name: string; slug: string; status: string; createdAt: string; suspendedReason: string | null; retentionUntil: string | null };
  plan: { planKey: string; planName: string; status: string; priceCents: number; billingInterval: string; trialEndsAt: string | null; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; limits: Partial<Record<LimitKey, number | null>> } | null;
  usage: Partial<Record<LimitKey, number>>;
  members: { id: string; name: string; email: string; status: string; is_owner: boolean; role_name: string; last_login_at: string | null }[];
  payments: { id: string; amount_cents: number; status: string; method: string; reference: string | null; paid_at: string | null; created_at: string; notes: string | null }[];
  events: { id: number; type: string; from_value: string | null; to_value: string | null; created_at: string }[];
  audit: { id: number; action: string; actor_email: string | null; actor_kind: string; created_at: string }[];
}

const toInputDate = (iso: string | null) => (iso ? iso.slice(0, 10) : '');
const fromInputDate = (d: string) => (d ? new Date(`${d}T23:59:59`).toISOString() : null);

export function TenantDetailPage() {
  const { id } = useParams();
  const qc = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const q = useQuery({ queryKey: ['p-tenant', id], queryFn: () => platformApi.get<Detail>(`/api/platform/tenants/${id}`) });
  const [dialog, setDialog] = useState<'suspend' | 'delete' | 'disconnect' | 'payment' | null>(null);
  const [reason, setReason] = useState('');
  const [confirmSlug, setConfirmSlug] = useState('');
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['p-tenant', id] }); void qc.invalidateQueries({ queryKey: ['p-tenants'] }); };

  const act = useMutation({
    mutationFn: async (kind: 'suspend' | 'reactivate' | 'delete' | 'disconnect') => {
      if (kind === 'suspend') return platformApi.post(`/api/platform/tenants/${id}/suspend`, { reason });
      if (kind === 'reactivate') return platformApi.post(`/api/platform/tenants/${id}/reactivate`);
      if (kind === 'disconnect') return platformApi.post(`/api/platform/tenants/${id}/revoke-sessions`);
      return platformApi.del(`/api/platform/tenants/${id}`, { confirmSlug });
    },
    onSuccess: (_d, kind) => {
      setDialog(null); setReason(''); setConfirmSlug(''); refresh();
      toast('success', { suspend: 'Empresa suspensa.', reactivate: 'Empresa reativada.', delete: 'Empresa excluída (dados retidos pelo prazo de retenção).', disconnect: 'Sessões encerradas.' }[kind]);
      if (kind === 'delete') navigate('/saas/empresas');
    },
    onError: e => toast('error', errorMessage(e)),
  });

  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const d = q.data!;
  const t = d.tenant;
  return (
    <div className="animate-in">
      <Link to="/saas/empresas" className="mb-3 inline-flex items-center gap-1 py-1 text-[13px] text-muted hover:text-text"><ArrowLeft className="size-3.5" />Empresas</Link>
      <PageHeader title={t.name} description={<span className="flex flex-wrap items-center gap-2">{t.slug} · criada em {fmtDate(t.createdAt)}<Badge tone={TENANT_STATUS[t.status]?.tone}>{TENANT_STATUS[t.status]?.label}</Badge></span>}
        actions={<>
          {t.status === 'active'
            ? <Button variant="secondary" icon={<Ban className="size-4" />} onClick={() => setDialog('suspend')}>Suspender</Button>
            : <Button variant="secondary" icon={<Play className="size-4" />} loading={act.isPending} onClick={() => act.mutate('reactivate')}>Reativar</Button>}
          <Button variant="secondary" icon={<LogOut className="size-4" />} onClick={() => setDialog('disconnect')}>Desconectar todos</Button>
          {t.status !== 'cancelled' && <Button variant="danger" icon={<Trash2 className="size-4" />} onClick={() => setDialog('delete')}>Excluir</Button>}
        </>} />
      {t.status === 'suspended' && t.suspendedReason && <p className="mb-4 rounded-lg border border-border bg-surface-2 px-4 py-2 text-sm text-muted">Motivo da suspensão: {t.suspendedReason}</p>}
      {t.status === 'cancelled' && <p className="mb-4 rounded-lg border border-border bg-surface-2 px-4 py-2 text-sm text-muted">Excluída. Os dados ficam retidos até {fmtDate(t.retentionUntil)} e podem ser restaurados com "Reativar" até lá.</p>}

      <div className="grid gap-6 lg:grid-cols-[1.3fr_1fr]">
        <div className="space-y-6">
          {d.plan && <SubscriptionCard tenantId={t.id} plan={d.plan} usage={d.usage} onSaved={refresh} />}
          <Card>
            <CardHeader title="Pagamentos" actions={<Button size="sm" icon={<Plus className="size-4" />} onClick={() => setDialog('payment')}>Registrar pagamento</Button>} />
            {d.payments.length === 0 ? <p className="px-5 py-6 text-center text-sm text-muted">Nenhum pagamento.</p> : (
              <ul className="divide-y divide-border">
                {d.payments.map(p => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 text-sm">
                    <span className="text-text">{fmtMoney(p.amount_cents)} <span className="text-muted">· {p.method}{p.reference ? ` · ${p.reference}` : ''}</span></span>
                    <span className="flex items-center gap-2 text-xs text-muted">{fmtDate(p.paid_at ?? p.created_at)}<Badge tone={p.status === 'paid' ? 'success' : p.status === 'pending' ? 'warning' : 'neutral'}>{p.status}</Badge></span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <div className="space-y-6">
          <Card>
            <CardHeader title={`Equipe (${d.members.filter(m => m.status === 'active').length})`} />
            <ul className="divide-y divide-border">
              {d.members.map(m => (
                <li key={m.id} className="px-5 py-2.5 text-sm">
                  <p className="flex items-center gap-1.5 text-text">{m.name}{m.is_owner && <Badge tone="primary">proprietário</Badge>}{m.status !== 'active' && <Badge tone="danger">desativado</Badge>}</p>
                  <p className="text-xs text-muted">{m.email} · {m.role_name}</p>
                </li>
              ))}
            </ul>
          </Card>
          <Card>
            <CardHeader title="Histórico" />
            <ul tabIndex={0} className="max-h-96 divide-y divide-border overflow-y-auto">
              {d.audit.map(a => (
                <li key={a.id} className="px-5 py-2 text-[13px]"><p className="text-text">{actionLabel(a.action)}</p><p className="text-xs text-muted">{fmtDateTime(a.created_at)} · {a.actor_email ?? (a.actor_kind === 'system' ? 'Sistema' : '—')}</p></li>
              ))}
            </ul>
          </Card>
        </div>
      </div>

      <ConfirmDialog open={dialog === 'suspend'} onClose={() => setDialog(null)} danger title="Suspender empresa" confirmLabel="Suspender" loading={act.isPending}
        onConfirm={() => act.mutate('suspend')} message="Todas as pessoas da empresa perdem o acesso na hora. Os dados são mantidos.">
        <Field label="Motivo (registrado na auditoria)">{fid => <Textarea id={fid} rows={2} value={reason} onChange={e => setReason(e.target.value)} />}</Field>
      </ConfirmDialog>
      <ConfirmDialog open={dialog === 'disconnect'} onClose={() => setDialog(null)} title="Desconectar todos" confirmLabel="Desconectar" loading={act.isPending}
        onConfirm={() => act.mutate('disconnect')} message="Encerra todas as sessões abertas desta empresa. As pessoas podem entrar de novo." />
      <ConfirmDialog open={dialog === 'delete'} onClose={() => setDialog(null)} danger title="Excluir empresa" confirmLabel="Excluir" loading={act.isPending}
        onConfirm={() => act.mutate('delete')} message={<>A empresa é bloqueada e a assinatura cancelada. Os dados ficam retidos por 30 dias (restauráveis) antes da remoção definitiva.</>}>
        <Field label={`Digite ${t.slug} para confirmar`}>{fid => <Input id={fid} value={confirmSlug} onChange={e => setConfirmSlug(e.target.value)} />}</Field>
      </ConfirmDialog>
      {dialog === 'payment' && <PaymentModal tenantId={t.id} defaultCents={d.plan?.priceCents ?? 0} onClose={() => setDialog(null)} onSaved={refresh} />}
    </div>
  );
}

function SubscriptionCard({ tenantId, plan, usage, onSaved }: { tenantId: string; plan: NonNullable<Detail['plan']>; usage: Detail['usage']; onSaved: () => void }) {
  const toast = useToast();
  const plans = useQuery({ queryKey: ['p-plans'], queryFn: () => platformApi.get<{ plans: { key: string; name: string; active: boolean; limits: Partial<Record<LimitKey, number | null>> }[] }>('/api/platform/plans') });
  const [planKey, setPlanKey] = useState(plan.planKey);
  const [status, setStatus] = useState(plan.status);
  const [periodEnd, setPeriodEnd] = useState(toInputDate(plan.currentPeriodEnd));
  const [cancelAtEnd, setCancelAtEnd] = useState(plan.cancelAtPeriodEnd);
  const [custom, setCustom] = useState<Record<string, string>>({});
  useEffect(() => { setPlanKey(plan.planKey); setStatus(plan.status); setPeriodEnd(toInputDate(plan.currentPeriodEnd)); setCancelAtEnd(plan.cancelAtPeriodEnd); }, [plan]);
  const base = plans.data?.plans.find(p => p.key === planKey)?.limits ?? {};

  const save = useMutation({
    mutationFn: () => {
      const customLimits: Record<string, number | null> = {};
      for (const [k, v] of Object.entries(custom)) if (v !== '') customLimits[k] = v === 'ilimitado' ? null : Number(v);
      return platformApi.post(`/api/platform/tenants/${tenantId}/subscription`, {
        planKey, status, currentPeriodEnd: fromInputDate(periodEnd), cancelAtPeriodEnd: cancelAtEnd,
        ...(Object.keys(custom).length ? { customLimits } : {}),
      });
    },
    onSuccess: () => { setCustom({}); onSaved(); toast('success', 'Assinatura atualizada.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  const st = SUB_STATUS[plan.status];
  return (
    <Card>
      <CardHeader title="Assinatura" actions={<Badge tone={st.tone}>{st.label}</Badge>} description={`${plan.planName} · ${plan.priceCents ? fmtMoney(plan.priceCents) + (plan.billingInterval === 'year' ? '/ano' : '/mês') : 'gratuito'}`} />
      <div className="grid gap-4 p-5 sm:grid-cols-2">
        <Field label="Plano">{id => <Select id={id} value={planKey} onChange={e => setPlanKey(e.target.value)}>{plans.data?.plans.filter(p => p.active || p.key === plan.planKey).map(p => <option key={p.key} value={p.key}>{p.name}</option>)}</Select>}</Field>
        <Field label="Situação">{id => <Select id={id} value={status} onChange={e => setStatus(e.target.value)}>{SUBSCRIPTION_STATUS.map(s => <option key={s} value={s}>{SUB_STATUS[s].label}</option>)}</Select>}</Field>
        <Field label="Vencimento do período" hint="Vazio = sem vencimento.">{id => <Input id={id} type="date" value={periodEnd} onChange={e => setPeriodEnd(e.target.value)} />}</Field>
        <div className="flex items-end pb-2"><Checkbox checked={cancelAtEnd} onChange={setCancelAtEnd} label="Cancelar no fim do período" /></div>
      </div>
      <div className="border-t border-border px-5 py-4">
        <p className="mb-1 text-[13px] font-medium text-text">Limites desta empresa</p>
        <p className="mb-3 text-xs text-muted">Em vigor: plano + ajustes. Digite um número ou "ilimitado" para sobrescrever (plano personalizado).</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {(Object.keys(LIMIT_KEYS) as LimitKey[]).map(k => (
            <Field key={k} label={`${LIMIT_KEYS[k]}${usage[k] !== undefined ? ` (uso: ${usage[k]})` : ''}`}>{id => (
              <Input id={id} placeholder={`${plan.limits[k] ?? 'ilimitado'}${base[k] !== plan.limits[k] ? ` (plano: ${base[k] ?? 'ilimitado'})` : ''}`}
                value={custom[k] ?? ''} onChange={e => setCustom(c => ({ ...c, [k]: e.target.value.replace(/[^0-9a-z]/gi, '') }))} />
            )}</Field>
          ))}
        </div>
      </div>
      <div className="flex justify-end border-t border-border px-5 py-3"><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar assinatura</Button></div>
    </Card>
  );
}

function PaymentModal({ tenantId, defaultCents, onClose, onSaved }: { tenantId: string; defaultCents: number; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [amount, setAmount] = useState((defaultCents / 100).toFixed(2).replace('.', ','));
  const [status, setStatus] = useState('paid');
  const [method, setMethod] = useState('pix');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [renew, setRenew] = useState(true);
  const save = useMutation({
    mutationFn: () => platformApi.post(`/api/platform/tenants/${tenantId}/payments`, {
      amountCents: Math.round(Number(amount.replace(/\./g, '').replace(',', '.')) * 100), status, method,
      reference: reference || undefined, notes: notes || undefined, renew: status === 'paid' && renew,
    }),
    onSuccess: () => { onSaved(); toast('success', 'Pagamento registrado.'); onClose(); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <Modal open onClose={onClose} title="Registrar pagamento" description="Lançamento manual (o recebimento automático por gateway entra numa fase futura)."
      footer={<><Button variant="secondary" onClick={onClose}>Cancelar</Button><Button loading={save.isPending} onClick={() => save.mutate()}>Registrar</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Valor (R$)">{id => <Input id={id} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value.replace(/[^0-9,.]/g, ''))} />}</Field>
        <Field label="Situação">{id => <Select id={id} value={status} onChange={e => setStatus(e.target.value)}><option value="paid">Pago</option><option value="pending">Pendente</option><option value="failed">Falhou</option><option value="refunded">Estornado</option></Select>}</Field>
        <Field label="Forma">{id => <Select id={id} value={method} onChange={e => setMethod(e.target.value)}><option value="pix">PIX</option><option value="boleto">Boleto</option><option value="cartao">Cartão</option><option value="transferencia">Transferência</option><option value="manual">Outro</option></Select>}</Field>
        <Field label="Referência">{id => <Input id={id} placeholder="ID da transação" value={reference} onChange={e => setReference(e.target.value)} />}</Field>
        <Field label="Observações" className="sm:col-span-2">{id => <Textarea id={id} rows={2} value={notes} onChange={e => setNotes(e.target.value)} />}</Field>
        {status === 'paid' && <div className="sm:col-span-2"><Checkbox checked={renew} onChange={setRenew} label="Renovar a assinatura" description="Estende o vencimento em 1 ciclo do plano e reativa a assinatura." /></div>}
      </div>
    </Modal>
  );
}
