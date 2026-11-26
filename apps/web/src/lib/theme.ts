export type ThemePref = 'system' | 'light' | 'dark';

// O tema padrão vem da empresa; cada pessoa pode sobrescrever no próprio navegador.
const USER_KEY = 'theme-user';
const EFFECTIVE_KEY = 'theme';

function safeGet(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } }
function safeSet(k: string, v: string | null) { try { v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch { /* sem storage */ } }

let tenantDefault: ThemePref = 'system';

export function userThemePref(): ThemePref | null {
  const v = safeGet(USER_KEY);
  return v === 'light' || v === 'dark' || v === 'system' ? v : null;
}

export function effectiveTheme(): ThemePref { return userThemePref() ?? tenantDefault; }

export function applyTheme(): void {
  const pref = effectiveTheme();
  const dark = pref === 'dark' || (pref === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  safeSet(EFFECTIVE_KEY, pref);
}

export function setTenantTheme(pref: ThemePref) { tenantDefault = pref; applyTheme(); }
export function setUserTheme(pref: ThemePref | null) { safeSet(USER_KEY, pref); applyTheme(); }

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

/** Cor principal da empresa + cor do texto sobre ela com contraste legível. */
export function applyPrimary(hex: string | undefined) {
  const color = /^#[0-9a-f]{6}$/i.test(hex ?? '') ? hex! : '#4f46e5';
  const [r, g, b] = [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const root = document.documentElement.style;
  root.setProperty('--primary', color);
  root.setProperty('--primary-fg', lum > 0.45 ? '#111318' : '#ffffff');
}
