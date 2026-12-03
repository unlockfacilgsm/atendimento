import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, CreditCard, Headset, History, ImageUp, Smartphone, Trash2, UserRound } from 'lucide-react';
import { LIMIT_KEYS, FEATURE_KEYS, type FeatureKey, type LimitKey, type TenantSettings } from '@jarvis/shared';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { SUB_STATUS, actionLabel, fmtDate, fmtDateTime, fmtMoney } from '../../lib/format';
import { applyPrimary } from '../../lib/theme';
import { Badge, Button, Card, CardHeader, ErrorBlock, Field, Input, LoadingBlock, PageHeader, Select, Tabs, useToast } from '../../components/ui';
import { PasswordForm } from '../auth/ChangePassword';
import { WhatsAppSettings } from './WhatsAppSettings';
import { AttendanceSettingsTab } from './AttendanceSettings';

type Tab = 'geral' | 'atendimento' | 'whatsapp' | 'conta' | 'assinatura' | 'auditoria';

export function SettingsPage() {
  const { can } = useAuth();
  const [params, setParams] = useSearchParams();
  const items = ([
    can('settings.manage') && { value: 'geral', label: 'Empresa', icon: <Building2 className="size-4" /> },
    can('settings.manage') && { value: 'atendimento', label: 'Atendimento', icon: <Headset className="size-4" /> },
    can('whatsapp.manage') && { value: 'whatsapp', label: 'WhatsApp', icon: <Smartphone className="size-4" /> },
    { value: 'conta', label: 'Minha conta', icon: <UserRound className="size-4" /> },
    can('billing.view') && { value: 'assinatura', label: 'Assinatura', icon: <CreditCard className="size-4" /> },
    can('audit.view') && { value: 'auditoria', label: 'Auditoria', icon: <History className="size-4" /> },
  ].filter(Boolean)) as { value: Tab; label: string; icon: ReactNode }[];
  const requested = params.get('aba') as Tab | null;
  const tab = items.find(i => i.value === requested)?.value ?? items[0].value;
  return (
    <div className="animate-in">
      <PageHeader title="Configurações" />
      <Tabs value={tab} onChange={v => setParams({ aba: v }, { replace: true })} items={items} />
      {tab === 'geral' && <GeneralTab />}
      {tab === 'atendimento' && <AttendanceSettingsTab />}
      {tab === 'whatsapp' && <WhatsAppSettings />}
      {tab === 'conta' && <AccountTab />}
      {tab === 'assinatura' && <BillingTab />}
      {tab === 'auditoria' && <AuditTab />}
    </div>
  );
}

// ================================================================= empresa
const TIMEZONES = ['America/Sao_Paulo', 'America/Manaus', 'America/Belem', 'America/Fortaleza', 'America/Recife', 'America/Bahia', 'America/Cuiaba', 'America/Campo_Grande', 'America/Porto_Velho', 'America/Boa_Vista', 'America/Rio_Branco', 'America/Noronha', 'America/Lisbon', 'Europe/Lisbon', 'UTC'];

function GeneralTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { reload } = useAuth();
  const q = useQuery({ queryKey: ['settings'], queryFn: () => api.get<{ name: string; slug: string; settings: TenantSettings; hasLogo: boolean }>('/api/settings') });
  const [name, setName] = useState('');
  const [s, setS] = useState<TenantSettings | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const { me } = useAuth();

  useEffect(() => { if (q.data) { setName(q.data.name); setS(q.data.settings); } }, [q.data]);
  useEffect(() => { if (s) applyPrimary(s.primaryColor); }, [s?.primaryColor]); // prévia ao vivo

  const save = useMutation({
    mutationFn: () => api.put('/api/settings', { name, settings: s }),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['settings'] }); void reload(); toast('success', 'Configurações salvas.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  const logo = useMutation({
    mutationFn: (dataUrl: string | null) => dataUrl ? api.put('/api/settings/logo', { dataUrl }) : api.del('/api/settings/logo'),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ['settings'] }); void reload(); toast('success', 'Logotipo atualizado.'); },
    onError: e => toast('error', errorMessage(e)),
  });

  function pickLogo(file: File | undefined) {
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) { toast('error', 'Use PNG, JPG ou WEBP.'); return; }
    if (file.size > 512 * 1024) { toast('error', 'O logotipo pode ter no máximo 512 KB.'); return; }
    const r = new FileReader();
    r.onload = () => logo.mutate(String(r.result));
    r.readAsDataURL(file);
  }

  if (q.isLoading || !s) return q.error ? <ErrorBlock error={q.error} onRetry={() => void q.refetch()} /> : <LoadingBlock />;
  const set = <K extends keyof TenantSettings>(k: K, v: TenantSettings[K]) => setS(prev => prev && { ...prev, [k]: v });

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title="Identidade" description="Nome, logotipo e cor que aparecem para a sua equipe." />
        <div className="grid gap-5 p-5 md:grid-cols-2">
          <Field label="Nome da empresa">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="Nome exibido no painel" hint="Deixe vazio para usar o nome da empresa.">{id => <Input id={id} value={s.platformName} onChange={e => set('platformName', e.target.value)} />}</Field>
          <div className="space-y-1.5">
            <span className="block text-[13px] font-medium text-text">Logotipo</span>
            <div className="flex items-center gap-3">
              {q.data!.hasLogo
                ? <img src={`/api/public/tenants/${me!.tenant.id}/logo?v=${q.dataUpdatedAt}`} alt="Logotipo" className="size-12 rounded-lg border border-border object-contain" />
                : <span className="flex size-12 items-center justify-center rounded-lg border border-dashed border-border text-muted"><ImageUp className="size-5" /></span>}
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={e => { pickLogo(e.target.files?.[0]); e.target.value = ''; }} />
              <Button size="sm" variant="secondary" loading={logo.isPending} onClick={() => fileRef.current?.click()}>Enviar imagem</Button>
              {q.data!.hasLogo && <Button size="sm" variant="ghost" onClick={() => logo.mutate(null)}><Trash2 className="size-4" /></Button>}
            </div>
            <p className="text-xs text-muted">PNG, JPG ou WEBP, até 512 KB. Quadrado fica melhor.</p>
          </div>
          <Field label="Cor principal">{id => (
            <div className="flex items-center gap-2">
              <input id={id} type="color" value={s.primaryColor} onChange={e => set('primaryColor', e.target.value)} className="h-10 w-14 cursor-pointer rounded-lg border border-border bg-surface p-1" />
              <Input aria-label="Cor em hexadecimal" value={s.primaryColor} onChange={e => set('primaryColor', e.target.value)} className="max-w-32 font-mono" maxLength={7} />
            </div>
          )}</Field>
        </div>
      </Card>

      <Card>
        <CardHeader title="Preferências" description="Padrões da empresa. Cada pessoa pode trocar o tema no próprio navegador." />
        <div className="grid gap-5 p-5 md:grid-cols-3">
          <Field label="Tema padrão">{id => (
            <Select id={id} value={s.theme} onChange={e => set('theme', e.target.value as TenantSettings['theme'])}>
              <option value="system">Seguir o sistema</option><option value="light">Claro</option><option value="dark">Escuro</option>
            </Select>
          )}</Field>
          <Field label="Idioma" hint="A interface está disponível só em português por enquanto.">{id => (
            <Select id={id} value={s.language} onChange={e => set('language', e.target.value as TenantSettings['language'])}>
              <option value="pt-BR">Português (Brasil)</option>
              <option value="en" disabled>Inglês (em breve)</option>
              <option value="es" disabled>Espanhol (em breve)</option>
            </Select>
          )}</Field>
          <Field label="Fuso horário">{id => (
            <Select id={id} value={s.timezone} onChange={e => set('timezone', e.target.value)}>
              {[...new Set([s.timezone, ...TIMEZONES])].map(tz => <option key={tz} value={tz}>{tz.replace('_', ' ')}</option>)}
            </Select>
          )}</Field>
          <Field label="Formato de data">{id => (
            <Select id={id} value={s.dateFormat} onChange={e => set('dateFormat', e.target.value as TenantSettings['dateFormat'])}>
              <option value="dd/MM/yyyy">31/12/2026</option><option value="MM/dd/yyyy">12/31/2026</option><option value="yyyy-MM-dd">2026-12-31</option>
            </Select>
          )}</Field>
          <Field label="Formato de horário">{id => (
            <Select id={id} value={s.timeFormat} onChange={e => set('timeFormat', e.target.value as TenantSettings['timeFormat'])}>
              <option value="24h">24 horas (18:30)</option><option value="12h">12 horas (6:30 PM)</option>
            </Select>
          )}</Field>
        </div>
      </Card>

      <div className="flex justify-end"><Button loading={save.isPending} onClick={() => save.mutate()}>Salvar alterações</Button></div>
    </div>
  );
}

// ================================================================= minha conta
function AccountTab() {
  const { me, reload } = useAuth();
  const toast = useToast();
  const [name, setName] = useState(me?.user.name ?? '');
  const save = useMutation({
    mutationFn: () => api.patch('/api/auth/profile', { name }),
    onSuccess: () => { void reload(); toast('success', 'Nome atualizado.'); },
    onError: e => toast('error', errorMessage(e)),
  });
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader title="Perfil" />
        <div className="space-y-4 p-5">
          <Field label="Nome">{id => <Input id={id} value={name} onChange={e => setName(e.target.value)} />}</Field>
          <Field label="E-mail" hint="O e-mail de acesso não pode ser alterado por aqui.">{id => <Input id={id} value={me?.user.email ?? ''} disabled />}</Field>
          <Field label="Papel">{id => <Input id={id} value={me?.role.name ?? ''} disabled />}</Field>
          <Button loading={save.isPending} disabled={name.trim().length < 2} onClick={() => save.mutate()}>Salvar</Button>
        </div>
      </Card>
      <Card>
        <CardHeader title="Senha" description="Trocar a senha encerra suas sessões em outros aparelhos." />
        <div className="p-5"><PasswordForm /></div>
      </Card>
    </div>
  );
}

// ================================================================= assinatura
interface Billing {
  plan: { planName: string; status: string; priceCents: number; billingInterval: string; trialEndsAt: string | null; currentPeriodEnd: string | null; cancelAtPeriodEnd: boolean; limits: Partial<Record<LimitKey, number | null>>; features: Partial<Record<FeatureKey, boolean>> } | null;
  usage: Partial<Record<LimitKey, number>>;
  payments: { id: string; amount_cents: number; currency: string; status: string; method: string; reference: string | null; paid_at: string | null; created_at: string }[];
}
const PAY_STATUS: Record<string, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  paid: { label: 'Pago', tone: 'success' }, pending: { label: 'Pendente', tone: 'warning' }, failed: { label: 'Falhou', tone: 'danger' },
  refunded: { label: 'Estornado', tone: 'neutral' }, cancelled: { label: 'Cancelado', tone: 'neutral' },
};

function BillingTab() {
  const q = useQuery({ queryKey: ['billing'], queryFn: () => api.get<Billing>('/api/billing') });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error || !q.data?.plan) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const { plan, usage, payments } = q.data;
  const st = SUB_STATUS[plan.status];
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader title={`Plano ${plan.planName}`} actions={<Badge tone={st.tone}>{st.label}</Badge>}
          description={<>{plan.priceCents === 0 ? 'Gratuito' : `${fmtMoney(plan.priceCents)} por ${plan.billingInterval === 'year' ? 'ano' : 'mês'}`}
            {plan.status === 'trialing' && plan.trialEndsAt && ` · teste até ${fmtDate(plan.trialEndsAt)}`}
            {plan.status !== 'trialing' && plan.currentPeriodEnd && ` · vence em ${fmtDate(plan.currentPeriodEnd)}`}
            {plan.cancelAtPeriodEnd && ' · cancelamento agendado'}</>} />
        <div className="grid gap-x-8 gap-y-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          {(Object.keys(LIMIT_KEYS) as LimitKey[]).map(k => {
            const max = plan.limits[k];
            const used = usage[k];
            const pct = used !== undefined && max ? Math.min(100, (used / max) * 100) : 0;
            return (
              <div key={k}>
                <div className="flex justify-between text-[13px]"><span className="text-muted">{LIMIT_KEYS[k]}</span>
                  <span className="text-text">{used !== undefined ? `${used} / ` : ''}{max === null || max === undefined ? 'ilimitado' : max}</span></div>
                {used !== undefined && max ? <div className="mt-1.5 h-1.5 rounded-full bg-surface-2"><div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} /></div> : null}
              </div>
            );
          })}
        </div>
        <div className="flex flex-wrap gap-2 border-t border-border px-5 py-4">
          {(Object.keys(FEATURE_KEYS) as FeatureKey[]).map(k => <Badge key={k} tone={plan.features[k] ? 'success' : 'neutral'}>{plan.features[k] ? '✓' : '—'} {FEATURE_KEYS[k]}</Badge>)}
        </div>
      </Card>
      <Card>
        <CardHeader title="Pagamentos" description="Para mudar de plano ou pagar, fale com o suporte da plataforma. O pagamento online entra numa fase futura." />
        {payments.length === 0 ? <p className="px-5 py-8 text-center text-sm text-muted">Nenhum pagamento registrado.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted"><tr className="border-b border-border"><th className="px-5 py-2 font-medium">Data</th><th className="px-5 py-2 font-medium">Valor</th><th className="px-5 py-2 font-medium">Forma</th><th className="px-5 py-2 font-medium">Status</th></tr></thead>
              <tbody className="divide-y divide-border">
                {payments.map(p => (
                  <tr key={p.id}><td className="px-5 py-2.5 text-text">{fmtDate(p.paid_at ?? p.created_at)}</td><td className="px-5 py-2.5 text-text">{fmtMoney(p.amount_cents, p.currency)}</td>
                    <td className="px-5 py-2.5 capitalize text-muted">{p.method}</td><td className="px-5 py-2.5"><Badge tone={PAY_STATUS[p.status]?.tone}>{PAY_STATUS[p.status]?.label ?? p.status}</Badge></td></tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

// ================================================================= auditoria
interface AuditEntry { id: number; action: string; actor_kind: string; actor_name: string | null; actor_email: string | null; ip: string | null; created_at: string; target_type: string | null }

function AuditTab() {
  const q = useInfiniteQuery({
    queryKey: ['audit'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api.get<{ entries: AuditEntry[]; nextBefore: number | null }>(`/api/audit?limit=50${pageParam ? `&before=${pageParam}` : ''}`),
    getNextPageParam: last => last.nextBefore,
  });
  if (q.isLoading) return <LoadingBlock />;
  if (q.error) return <ErrorBlock error={q.error} onRetry={() => void q.refetch()} />;
  const entries = q.data!.pages.flatMap(p => p.entries);
  return (
    <Card>
      <CardHeader title="Histórico de atividades" description="Registro das operações importantes feitas na empresa." />
      <ul className="divide-y divide-border">
        {entries.map(e => (
          <li key={e.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-5 py-2.5 text-sm">
            <span className="w-36 shrink-0 text-xs text-muted">{fmtDateTime(e.created_at)}</span>
            <span className="flex-1 text-text">{actionLabel(e.action)}</span>
            <span className="text-xs text-muted">{e.actor_kind === 'system' ? 'Sistema' : e.actor_kind === 'platform' ? 'Suporte da plataforma' : e.actor_name ?? e.actor_email ?? '—'}{e.ip ? ` · ${e.ip}` : ''}</span>
          </li>
        ))}
      </ul>
      {q.hasNextPage && <div className="border-t border-border p-3 text-center"><Button size="sm" variant="secondary" loading={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>Carregar mais</Button></div>}
    </Card>
  );
}
