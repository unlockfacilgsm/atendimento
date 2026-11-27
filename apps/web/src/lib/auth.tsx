import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Permission, TenantSettings } from '@plataforma/shared';
import { api } from './api';
import { applyPrimary, setTenantTheme } from './theme';
import { setFormatPrefs } from './format';

export interface Me {
  user: { id: string; email: string; name: string; mustChangePassword: boolean };
  tenant: { id: string; name: string; slug: string; settings: TenantSettings; hasLogo: boolean };
  role: { key: string; name: string };
  isOwner: boolean;
  permissions: Permission[];
  plan: { key: string; name: string; status: string; trialEndsAt: string | null; currentPeriodEnd: string | null; features: Record<string, boolean> } | null;
  tenantCount: number;
}

export interface TenantChoice { id: string; name: string; slug: string }

export interface LoginChallenge { challengeId: string; email: string; expiresInSec: number; resendInSec: number }
type LoginResult = { ok: true } | { ok: false; tenants: TenantChoice[] } | { ok: false; code: LoginChallenge };

interface AuthCtx {
  status: 'loading' | 'anon' | 'ready';
  me: Me | null;
  can: (p: Permission) => boolean;
  login: (email: string, password: string, tenantId?: string) => Promise<LoginResult>;
  verifyLoginCode: (challengeId: string, code: string, trustDevice: boolean) => Promise<void>;
  acceptToken: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  switchTenant: (tenantId: string) => Promise<void>;
  reload: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

function applyTenant(me: Me) {
  const s = me.tenant.settings;
  applyPrimary(s.primaryColor);
  setTenantTheme(s.theme ?? 'system');
  setFormatPrefs({ timezone: s.timezone, dateFormat: s.dateFormat, timeFormat: s.timeFormat });
  document.title = s.platformName || me.tenant.name;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthCtx['status']>('loading');
  const [me, setMe] = useState<Me | null>(null);

  const reload = useCallback(async () => {
    const data = await api.get<Me>('/api/auth/me');
    applyTenant(data);
    setMe(data);
    setStatus('ready');
  }, []);

  useEffect(() => {
    // Ao abrir a página, tenta retomar a sessão pelo cookie de refresh.
    api.refresh().then(ok => (ok ? reload() : setStatus('anon'))).catch(() => setStatus('anon'));
    return api.onUnauthorized(() => { api.setToken(null); setMe(null); setStatus('anon'); });
  }, [reload]);

  const acceptToken = useCallback(async (token: string) => { api.setToken(token); await reload(); }, [reload]);

  const login = useCallback(async (email: string, password: string, tenantId?: string): Promise<LoginResult> => {
    const r = await api.post<{ accessToken?: string; chooseTenant?: boolean; tenants?: TenantChoice[]; codeRequired?: boolean } & Partial<LoginChallenge>>('/api/auth/login', { email, password, tenantId });
    if (r.chooseTenant) return { ok: false, tenants: r.tenants ?? [] };
    if (r.codeRequired) return { ok: false, code: { challengeId: r.challengeId!, email: r.email!, expiresInSec: r.expiresInSec!, resendInSec: r.resendInSec! } };
    await acceptToken(r.accessToken!);
    return { ok: true };
  }, [acceptToken]);

  const verifyLoginCode = useCallback(async (challengeId: string, code: string, trustDevice: boolean) => {
    const r = await api.post<{ accessToken: string }>('/api/auth/login/verify', { challengeId, code, trustDevice });
    await acceptToken(r.accessToken);
  }, [acceptToken]);

  const logout = useCallback(async () => {
    await api.post('/api/auth/logout').catch(() => {});
    api.setToken(null);
    setMe(null);
    setStatus('anon');
  }, []);

  const switchTenant = useCallback(async (tenantId: string) => {
    const r = await api.post<{ accessToken: string }>('/api/auth/switch-tenant', { tenantId });
    await acceptToken(r.accessToken);
  }, [acceptToken]);

  const value = useMemo<AuthCtx>(() => ({
    status, me, login, verifyLoginCode, logout, switchTenant, reload, acceptToken,
    can: (p: Permission) => !!me?.permissions.includes(p),
  }), [status, me, login, verifyLoginCode, logout, switchTenant, reload, acceptToken]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth fora do AuthProvider');
  return c;
}
