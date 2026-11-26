// Cliente HTTP. O access token fica só na memória (nunca em localStorage);
// a sessão persiste pelo cookie httpOnly de refresh, renovado automaticamente.

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

type Kind = 'tenant' | 'platform';
const REFRESH_URL: Record<Kind, string> = { tenant: '/api/auth/refresh', platform: '/api/platform/auth/refresh' };

function createClient(kind: Kind) {
  let token: string | null = null;
  let refreshing: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  async function refresh(): Promise<boolean> {
    // Uma única renovação por vez, mesmo com várias requisições caindo juntas.
    refreshing ??= (async () => {
      try {
        const res = await fetch(REFRESH_URL[kind], { method: 'POST', credentials: 'same-origin', headers: { 'X-Requested-With': 'plataforma' } });
        if (!res.ok) { token = null; return false; }
        token = (await res.json()).accessToken;
        return true;
      } catch {
        return false;
      } finally {
        setTimeout(() => { refreshing = null; }, 0);
      }
    })();
    return refreshing;
  }

  async function request<T>(method: string, url: string, body?: unknown, retry = true): Promise<T> {
    const headers: Record<string, string> = { 'X-Requested-With': 'plataforma' };
    const isForm = body instanceof FormData;
    if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), isForm ? 120_000 : 30_000);
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body), credentials: 'same-origin', signal: ctrl.signal });
    } catch {
      throw new ApiError(0, 'network', 'Sem conexão com o servidor. Verifique sua internet.');
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 && retry && !url.endsWith('/login')) {
      if (await refresh()) return request<T>(method, url, body, false);
      listeners.forEach(l => l());
    }
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (!res.ok) throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Algo deu errado.', data?.details);
    return data as T;
  }

  return {
    setToken: (t: string | null) => { token = t; },
    hasToken: () => !!token,
    getToken: () => token,
    upload: <T>(url: string, form: FormData) => request<T>('POST', url, form),
    /** Baixa um arquivo de rota autenticada (CSV, exportações) e entrega ao navegador. */
    download: async (url: string, filename: string) => {
      const go = () => fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, credentials: 'same-origin' });
      let res = await go();
      if (res.status === 401 && (await refresh())) res = await go();
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Não foi possível baixar o arquivo.');
      }
      const blobUrl = URL.createObjectURL(await res.blob());
      const a = Object.assign(document.createElement('a'), { href: blobUrl, download: filename });
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
    },
    refresh,
    onUnauthorized: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get: <T>(url: string) => request<T>('GET', url),
    post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
    put: <T>(url: string, body?: unknown) => request<T>('PUT', url, body ?? {}),
    patch: <T>(url: string, body?: unknown) => request<T>('PATCH', url, body ?? {}),
    del: <T>(url: string, body?: unknown) => request<T>('DELETE', url, body),
  };
}

export const api = createClient('tenant');
export const platformApi = createClient('platform');

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'Algo deu errado.';
}
