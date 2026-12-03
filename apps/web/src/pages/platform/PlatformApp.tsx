import { createContext, useCallback, useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { NavLink, Navigate, Outlet, Route, Routes, useNavigate } from 'react-router';
import { Activity, Building2, History, LayoutGrid, LogOut, Menu, Package, Shield, X } from 'lucide-react';
import { platformApi, errorMessage } from '../../lib/api';
import { applyPrimary } from '../../lib/theme';
import { Button, Card, Field, Input, LoadingBlock, cx } from '../../components/ui';
import { AuthLayout, FormError } from '../auth/AuthLayout';
import { OverviewPage } from './Overview';
import { TenantsPage } from './Tenants';
import { TenantDetailPage } from './TenantDetail';
import { PlansPage } from './Plans';
import { PlatformAuditPage } from './Audit';
import { SecurityPage } from './Security';
import { SystemPage } from './System';

interface PlatformMe { user: { id: string; name: string; email: string }; totpEnabled: boolean }
interface Ctx { me: PlatformMe | null; reload: () => Promise<void>; logout: () => Promise<void> }
const PlatformCtx = createContext<Ctx | null>(null);
export const usePlatform = () => useContext(PlatformCtx)!;

function PlatformLogin({ onDone }: { onDone: () => Promise<void> }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const r = await platformApi.post<{ accessToken?: string; totpRequired?: boolean }>('/api/platform/auth/login', { email, password, totp: needTotp ? totp : undefined });
      if (r.totpRequired) { setNeedTotp(true); return; }
      platformApi.setToken(r.accessToken!);
      await onDone();
    } catch (err) { setError(errorMessage(err)); } finally { setLoading(false); }
  }
  return (
    <AuthLayout title="Administração do Jarvis" subtitle="Acesso restrito aos administradores do SaaS.">
      <Card className="p-6">
        <form className="space-y-4" onSubmit={submit}>
          {!needTotp ? <>
            <Field label="E-mail">{id => <Input id={id} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} />}</Field>
            <Field label="Senha">{id => <Input id={id} type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} />}</Field>
          </> : (
            <Field label="Código de verificação" hint="Abra o aplicativo autenticador e digite o código de 6 dígitos.">{id => (
              <Input id={id} inputMode="numeric" autoComplete="one-time-code" maxLength={6} required autoFocus value={totp} onChange={e => setTotp(e.target.value.replace(/\D/g, ''))} className="text-center font-mono text-lg tracking-[0.4em]" />
            )}</Field>
          )}
          <FormError message={error} />
          <Button type="submit" className="w-full" loading={loading}>{needTotp ? 'Verificar' : 'Entrar'}</Button>
        </form>
      </Card>
    </AuthLayout>
  );
}

const NAV = [
  { to: '/saas', label: 'Visão geral', icon: LayoutGrid, end: true },
  { to: '/saas/empresas', label: 'Empresas', icon: Building2 },
  { to: '/saas/planos', label: 'Planos', icon: Package },
  { to: '/saas/auditoria', label: 'Auditoria', icon: History },
  { to: '/saas/sistema', label: 'Sistema', icon: Activity },
  { to: '/saas/seguranca', label: 'Segurança', icon: Shield },
];

function PlatformShell() {
  const { me, logout } = usePlatform();
  const [open, setOpen] = useState(false);
  const nav = (
    <nav className="flex-1 space-y-0.5 px-2 py-2">
      {NAV.map(n => (
        <NavLink key={n.to} to={n.to} end={n.end} onClick={() => setOpen(false)}
          className={({ isActive }) => cx('flex h-9 items-center gap-3 rounded-lg px-2.5 text-[13.5px] font-medium transition',
            isActive ? 'bg-[color-mix(in_srgb,var(--primary)_12%,transparent)] text-primary' : 'text-muted hover:bg-surface-2 hover:text-text')}>
          <n.icon className="size-[18px]" />{n.label}
        </NavLink>
      ))}
    </nav>
  );
  const brand = <div className="flex h-14 items-center gap-2.5 px-4"><span className="flex size-8 items-center justify-center rounded-lg bg-text text-sm font-bold text-bg">S</span><span className="text-[15px] font-semibold text-text">Admin do SaaS</span></div>;
  return (
    <div className="flex h-full">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-surface lg:flex">{brand}{nav}</aside>
      {open && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setOpen(false)} />
          <aside role="dialog" aria-modal="true" aria-label="Menu" className="animate-in absolute inset-y-0 left-0 flex w-64 flex-col border-r border-border bg-surface">
            <div className="flex items-center justify-between pr-2">{brand}<button className="p-2 text-muted cursor-pointer" onClick={() => setOpen(false)} aria-label="Fechar menu"><X className="size-5" /></button></div>{nav}
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-surface px-4">
          <button onClick={() => setOpen(true)} className="rounded-md p-1.5 text-muted lg:hidden cursor-pointer" aria-label="Abrir menu"><Menu className="size-5" /></button>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden text-right sm:block"><span className="block text-[13px] font-medium text-text">{me?.user.name}</span><span className="block text-[11px] text-muted">{me?.user.email}</span></span>
            <Button size="sm" variant="ghost" icon={<LogOut className="size-4" />} onClick={() => void logout()}>Sair</Button>
          </div>
        </header>
        {me && !me.totpEnabled && (
          <div className="border-b border-border bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-4 py-2 text-center text-[13px] text-text">
            A verificação em duas etapas está desativada. <NavLink to="/saas/seguranca" className="font-medium underline">Ativar agora</NavLink> (obrigatória em produção).
          </div>
        )}
        <main className="flex-1 overflow-y-auto" tabIndex={0}><div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:py-8"><Outlet /></div></main>
      </div>
    </div>
  );
}

export function PlatformApp() {
  const [status, setStatus] = useState<'loading' | 'anon' | 'ready'>('loading');
  const [me, setMe] = useState<PlatformMe | null>(null);
  const navigate = useNavigate();
  const reload = useCallback(async () => {
    setMe(await platformApi.get<PlatformMe>('/api/platform/auth/me'));
    setStatus('ready');
  }, []);
  useEffect(() => {
    applyPrimary('#4f46e5');
    document.title = 'Admin do SaaS';
    platformApi.refresh().then(ok => (ok ? reload() : setStatus('anon'))).catch(() => setStatus('anon'));
    return platformApi.onUnauthorized(() => { platformApi.setToken(null); setStatus('anon'); });
  }, [reload]);
  const logout = useCallback(async () => {
    await platformApi.post('/api/platform/auth/logout').catch(() => {});
    platformApi.setToken(null); setMe(null); setStatus('anon'); navigate('/saas');
  }, [navigate]);

  if (status === 'loading') return <LoadingBlock />;
  if (status === 'anon') return <PlatformLogin onDone={reload} />;
  return (
    <PlatformCtx.Provider value={{ me, reload, logout }}>
      <Routes>
        <Route element={<PlatformShell />}>
          <Route index element={<OverviewPage />} />
          <Route path="empresas" element={<TenantsPage />} />
          <Route path="empresas/:id" element={<TenantDetailPage />} />
          <Route path="planos" element={<PlansPage />} />
          <Route path="auditoria" element={<PlatformAuditPage />} />
          <Route path="seguranca" element={<SecurityPage />} />
          <Route path="sistema" element={<SystemPage />} />
          <Route path="*" element={<Navigate to="/saas" replace />} />
        </Route>
      </Routes>
    </PlatformCtx.Provider>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <Card className="p-5">
      <p className="text-[13px] text-muted">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tracking-tight text-text">{value}</p>
      {hint && <p className="mt-1 text-xs text-muted">{hint}</p>}
    </Card>
  );
}
