import { useState } from 'react';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Plus, Search } from 'lucide-react';
import { platformApi, errorMessage } from '../../lib/api';
import { SUB_STATUS, TENANT_STATUS, fmtDate, fmtRelative } from '../../lib/format';
import { Badge, Button, Card, EmptyState, ErrorBlock, Field, Input, LoadingBlock, Modal, PageHeader, SecretReveal, Select, useToast } from '../../components/ui';

interface TenantRow {
  id: string; name: string; slug: string; status: string; created_at: string; plan_name: string | null; sub_status: string | null;
  current_period_end: string | null; users: number; last_activity_at: string | null;
}

export function TenantsPage() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const list = useQuery({
    queryKey: ['p-tenants', q, status],
    queryFn: () => platformApi.get<{ tenants: TenantRow[]; total: number }>(`/api/platform/tenants?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}${status ? `&status=${status}` : ''}`),
  });
  return (
    <div className="animate-in">
      <PageHeader title="Empresas" description="Todas as contas da plataforma." actions={<Button icon={<Plus className="size-4" />} onClick={() => setCreating(true)}>Nova empresa</Button>} />
      <div className="mb-4 flex flex-wrap gap-2">
        <div className="relative min-w-56 flex-1"><Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" /><Input className="pl-9" placeholder="Buscar por nome" value={q} onChange={e => setQ(e.target.value)} /></div>
        <Select aria-label="Situação" className="w-44" value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">Todas as situações</option><option value="active">Ativas</option><option value="suspended">Suspensas</option><option value="cancelled">Excluídas</option>
        </Select>
      </div>
      <Card>
        {list.isLoading ? <LoadingBlock /> : list.error ? <ErrorBlock error={list.error} onRetry={() => void list.refetch()} /> : list.data!.tenants.length === 0 ? (
          <EmptyState icon={<Building2 className="size-5" />} title="Nenhuma empresa encontrada" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead className="text-left text-xs text-muted"><tr className="border-b border-border">
                <th className="px-5 py-2.5 font-medium">Empresa</th><th className="px-3 py-2.5 font-medium">Plano</th><th className="px-3 py-2.5 font-medium">Assinatura</th>
                <th className="px-3 py-2.5 font-medium">Usuários</th><th className="px-3 py-2.5 font-medium">Última atividade</th><th className="px-3 py-2.5 font-medium">Criada</th>
              </tr></thead>
              <tbody className="divide-y divide-border">
                {list.data!.tenants.map(t => (
                  <tr key={t.id} className="hover:bg-surface-2">
                    <td className="px-5 py-3"><Link to={`/saas/empresas/${t.id}`} className="font-medium text-text hover:text-primary">{t.name}</Link>
                      <div className="flex items-center gap-1.5 text-xs text-muted">{t.slug}{t.status !== 'active' && <Badge tone={TENANT_STATUS[t.status]?.tone}>{TENANT_STATUS[t.status]?.label}</Badge>}</div></td>
                    <td className="px-3 py-3 text-text">{t.plan_name ?? '—'}</td>
                    <td className="px-3 py-3">{t.sub_status ? <Badge tone={SUB_STATUS[t.sub_status]?.tone}>{SUB_STATUS[t.sub_status]?.label}</Badge> : '—'}</td>
                    <td className="px-3 py-3 text-text">{t.users}</td>
                    <td className="px-3 py-3 text-muted">{fmtRelative(t.last_activity_at)}</td>
                    <td className="px-3 py-3 text-muted">{fmtDate(t.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <CreateTenantModal open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

function CreateTenantModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const plans = useQuery({ queryKey: ['p-plans'], queryFn: () => platformApi.get<{ plans: { key: string; name: string; active: boolean }[] }>('/api/platform/plans'), enabled: open });
  const [f, setF] = useState({ companyName: '', adminName: '', adminEmail: '', planKey: '' });
  const [secret, setSecret] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => platformApi.post<{ id: string; temporaryPassword?: string }>('/api/platform/tenants', { ...f, planKey: f.planKey || plans.data?.plans.find(p => p.active)?.key }),
    onSuccess: r => { void qc.invalidateQueries({ queryKey: ['p-tenants'] }); toast('success', 'Empresa criada.'); setSecret(r.temporaryPassword ?? null); if (!r.temporaryPassword) close(); },
    onError: e => toast('error', errorMessage(e)),
  });
  function close() { setF({ companyName: '', adminName: '', adminEmail: '', planKey: '' }); setSecret(null); onClose(); }
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF(x => ({ ...x, [k]: e.target.value }));
  return (
    <Modal open={open} onClose={close} title="Nova empresa" description="Cria a empresa, o administrador dela e a assinatura."
      footer={secret ? <Button onClick={close}>Pronto</Button> : <><Button variant="secondary" onClick={close}>Cancelar</Button><Button loading={create.isPending} onClick={() => create.mutate()} disabled={!f.companyName || !f.adminName || !f.adminEmail}>Criar</Button></>}>
      {secret ? <SecretReveal label={`Senha temporária de ${f.adminEmail}`} value={secret} /> : (
        <div className="space-y-4">
          <Field label="Nome da empresa">{id => <Input id={id} value={f.companyName} onChange={set('companyName')} />}</Field>
          <Field label="Nome do administrador">{id => <Input id={id} value={f.adminName} onChange={set('adminName')} />}</Field>
          <Field label="E-mail do administrador" hint="Se a pessoa já tiver conta, ela é vinculada sem mudar a senha.">{id => <Input id={id} type="email" value={f.adminEmail} onChange={set('adminEmail')} />}</Field>
          <Field label="Plano">{id => (
            <Select id={id} value={f.planKey || plans.data?.plans.find(p => p.active)?.key || ''} onChange={set('planKey')}>
              {plans.data?.plans.filter(p => p.active).map(p => <option key={p.key} value={p.key}>{p.name}</option>)}
            </Select>
          )}</Field>
        </div>
      )}
    </Modal>
  );
}
