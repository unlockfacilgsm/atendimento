import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { Building2, Check, ChevronsLeft, ChevronsRight, ChevronsUpDown, LogOut, Menu, Monitor, Moon, Sun, UserRound, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../lib/auth';
import { api, errorMessage } from '../lib/api';
import { effectiveTheme, setUserTheme, type ThemePref } from '../lib/theme';
import { MODULES } from './modules';
import { Avatar, cx, useToast } from './ui';
import { TeamChatButton } from './TeamChat';

function usePersistent(key: string, initial: boolean): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(() => { try { return localStorage.getItem(key) === '1' ? true : localStorage.getItem(key) === '0' ? false : initial; } catch { return initial; } });
  return [v, (n: boolean) => { setV(n); try { localStorage.setItem(key, n ? '1' : '0'); } catch { /* */ } }];
}

function Brand({ collapsed }: { collapsed: boolean }) {
  const { me } = useAuth();
  const name = me?.tenant.settings.platformName || me?.tenant.name || 'Jarvis';
  return (
    <div className="flex h-14 items-center gap-2.5 px-4">
      {me?.tenant.hasLogo
        ? <img src={`/api/public/tenants/${me.tenant.id}/logo`} alt="" className="size-8 shrink-0 rounded-lg object-contain" />
        : <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-sm font-bold text-primary-fg">{name[0]?.toUpperCase()}</span>}
      {!collapsed && <span className="truncate text-[15px] font-semibold text-text">{name}</span>}
    </div>
  );
}

function NavItems({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const { can } = useAuth();
  return (
    <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2" aria-label="Módulos">
      {MODULES.filter(m => !m.permission || can(m.permission)).map(m => (
        <NavLink
          key={m.path} to={m.path} end={m.path === '/'} onClick={onNavigate} title={collapsed ? m.label : undefined}
          className={({ isActive }) => cx(
            'group flex h-9 items-center gap-3 rounded-lg px-2.5 text-[13.5px] font-medium transition',
            isActive ? 'bg-[color-mix(in_srgb,var(--primary)_12%,transparent)] text-primary' : 'text-muted hover:bg-surface-2 hover:text-text',
            collapsed && 'justify-center px-0',
          )}
        >
          <m.icon className="size-[18px] shrink-0" />
          {!collapsed && <span className="flex-1 truncate">{m.label}</span>}
          {!collapsed && m.phase !== null && <span className="text-[10px] font-normal text-muted/70">Fase {m.phase}</span>}
        </NavLink>
      ))}
    </nav>
  );
}

function AvailabilityToggle() {
  const { can } = useAuth();
  const toast = useToast();
  const q = useQuery({ queryKey: ['my-availability'], queryFn: () => api.get<{ availability: 'available' | 'paused' }>('/api/me/availability'), enabled: can('conversations.reply') });
  const [saving, setSaving] = useState(false);
  if (!can('conversations.reply') || !q.data) return null;
  const available = q.data.availability === 'available';
  async function toggle() {
    setSaving(true);
    try {
      await api.put('/api/me/availability', { availability: available ? 'paused' : 'available' });
      await q.refetch();
    } catch (e) { toast('error', errorMessage(e)); } finally { setSaving(false); }
  }
  return (
    <button onClick={() => void toggle()} disabled={saving} title={available ? 'Recebendo conversas novas. Clique para pausar.' : 'Em pausa: não recebe conversas novas. Clique para voltar.'}
      className={cx('flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition cursor-pointer', available ? 'border-border text-text' : 'border-warning text-warning')}>
      <span className={cx('size-2 rounded-full', available ? 'bg-success' : 'bg-warning')} />{available ? 'Disponível' : 'Em pausa'}
    </button>
  );
}

function ThemeButton() {
  const [pref, setPref] = useState<ThemePref>(effectiveTheme());
  const next: Record<ThemePref, ThemePref> = { system: 'light', light: 'dark', dark: 'system' };
  const Icon = pref === 'dark' ? Moon : pref === 'light' ? Sun : Monitor;
  const label = pref === 'dark' ? 'Tema escuro' : pref === 'light' ? 'Tema claro' : 'Tema do sistema';
  return (
    <button onClick={() => { const n = next[pref]; setUserTheme(n); setPref(n); }} title={`${label} (clique para trocar)`} aria-label={label}
      className="flex size-9 items-center justify-center rounded-lg text-muted hover:bg-surface-2 hover:text-text cursor-pointer">
      <Icon className="size-[18px]" />
    </button>
  );
}

function useClickOutside(ref: React.RefObject<HTMLElement | null>, onOut: () => void) {
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onOut(); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [ref, onOut]);
}

function TenantSwitcher() {
  const { me, switchTenant } = useAuth();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, () => setOpen(false));
  const q = useQuery({ queryKey: ['my-tenants'], queryFn: () => api.get<{ tenants: { id: string; name: string }[] }>('/api/auth/tenants'), enabled: open });
  if (!me || me.tenantCount < 2) return null;
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(o => !o)} className="flex h-9 items-center gap-2 rounded-lg border border-border px-2.5 text-[13px] font-medium text-text hover:bg-surface-2 cursor-pointer">
        <Building2 className="size-4 text-muted" /><span className="max-w-40 truncate">{me.tenant.name}</span><ChevronsUpDown className="size-3.5 text-muted" />
      </button>
      {open && (
        <div className="animate-in absolute right-0 z-40 mt-1 w-64 rounded-xl border border-border bg-surface p-1 shadow-xl">
          <p className="px-2.5 py-1.5 text-xs text-muted">Suas empresas</p>
          {q.data?.tenants.map(t => (
            <button key={t.id} onClick={async () => {
              setOpen(false);
              if (t.id === me.tenant.id) return;
              try { await switchTenant(t.id); window.location.assign('/'); } catch (e) { toast('error', errorMessage(e)); }
            }} className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-sm text-text hover:bg-surface-2 cursor-pointer">
              <span className="truncate">{t.name}</span>{t.id === me.tenant.id && <Check className="size-4 text-primary" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function UserMenu() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useClickOutside(ref, () => setOpen(false));
  if (!me) return null;
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(o => !o)} className="flex items-center gap-2 rounded-lg p-1 hover:bg-surface-2 cursor-pointer"><span className="sr-only">Menu da conta</span>
        <Avatar name={me.user.name} />
        <span className="hidden text-left md:block">
          <span className="block max-w-36 truncate text-[13px] font-medium leading-tight text-text">{me.user.name}</span>
          <span className="block text-[11px] leading-tight text-muted">{me.role.name}</span>
        </span>
      </button>
      {open && (
        <div className="animate-in absolute right-0 z-40 mt-1 w-56 rounded-xl border border-border bg-surface p-1 shadow-xl">
          <div className="px-2.5 py-2"><p className="truncate text-sm font-medium text-text">{me.user.name}</p><p className="truncate text-xs text-muted">{me.user.email}</p></div>
          <div className="my-1 h-px bg-border" />
          <button onClick={() => { setOpen(false); navigate('/configuracoes?aba=conta'); }} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-text hover:bg-surface-2 cursor-pointer"><UserRound className="size-4 text-muted" />Minha conta</button>
          <button onClick={() => void logout()} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-sm text-danger hover:bg-surface-2 cursor-pointer"><LogOut className="size-4" />Sair</button>
        </div>
      )}
    </div>
  );
}

function PlanBanner() {
  const { me, can } = useAuth();
  if (!me?.plan) return null;
  const { status, trialEndsAt } = me.plan;
  if (status === 'trialing' && trialEndsAt) {
    const days = Math.max(0, Math.ceil((new Date(trialEndsAt).getTime() - Date.now()) / 86400_000));
    return <div className="border-b border-border bg-[color-mix(in_srgb,var(--primary)_8%,transparent)] px-4 py-2 text-center text-[13px] text-text">Teste grátis do plano {me.plan.name}: {days === 0 ? 'termina hoje' : `${days} dia(s) restante(s)`}.</div>;
  }
  if (status === 'past_due') {
    return <div className="border-b border-border bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-4 py-2 text-center text-[13px] text-text">Pagamento da assinatura pendente. {can('billing.view') ? 'Veja em Configurações → Assinatura.' : 'Avise o administrador da empresa.'} O acesso será suspenso se não for regularizado.</div>;
  }
  return null;
}

export function AppShell() {
  const [collapsed, setCollapsed] = usePersistent('sidebar-collapsed', false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setMobileOpen(false), [location.pathname]);
  const current = MODULES.find(m => (m.path === '/' ? location.pathname === '/' : location.pathname.startsWith(m.path)));
  // Telas de trabalho (atendimento) ocupam a área inteira, sem o contêiner centralizado.
  const fullBleed = location.pathname.startsWith('/atendimento') || /^\/chatbots\/[^/]+/.test(location.pathname);

  return (
    <div className="flex h-full">
      {/* barra lateral (desktop) */}
      <aside className={cx('hidden shrink-0 flex-col border-r border-border bg-surface transition-[width] duration-200 lg:flex', collapsed ? 'w-[68px]' : 'w-64')}>
        <Brand collapsed={collapsed} />
        <NavItems collapsed={collapsed} />
        <button onClick={() => setCollapsed(!collapsed)} className="m-2 flex h-9 items-center justify-center gap-2 rounded-lg text-[13px] text-muted hover:bg-surface-2 hover:text-text cursor-pointer" aria-label={collapsed ? 'Expandir menu' : 'Recolher menu'}>
          {collapsed ? <ChevronsRight className="size-4" /> : <><ChevronsLeft className="size-4" />Recolher</>}
        </button>
      </aside>

      {/* gaveta (celular/tablet) */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <aside role="dialog" aria-modal="true" aria-label="Menu" className="animate-in absolute inset-y-0 left-0 flex w-72 max-w-[85%] flex-col border-r border-border bg-surface">
            <div className="flex items-center justify-between pr-2"><div className="min-w-0 flex-1"><Brand collapsed={false} /></div><button onClick={() => setMobileOpen(false)} className="shrink-0 rounded-md p-2 text-muted cursor-pointer" aria-label="Fechar menu"><X className="size-5" /></button></div>
            <NavItems collapsed={false} onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border bg-surface px-4">
          <button onClick={() => setMobileOpen(true)} className="rounded-md p-1.5 text-muted hover:bg-surface-2 lg:hidden cursor-pointer" aria-label="Abrir menu"><Menu className="size-5" /></button>
          <span className="truncate text-sm font-medium text-text lg:hidden">{current?.label}</span>
          <div className="ml-auto flex items-center gap-1.5">
            <AvailabilityToggle />
            <TeamChatButton />
            <TenantSwitcher />
            <ThemeButton />
            <UserMenu />
          </div>
        </header>
        <PlanBanner />
        {fullBleed ? (
          <main className="min-h-0 flex-1 overflow-hidden"><Outlet /></main>
        ) : (
          <main className="flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:py-8"><Outlet /></div>
          </main>
        )}
      </div>
    </div>
  );
}
