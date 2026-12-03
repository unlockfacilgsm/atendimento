import type { Page } from '@playwright/test';
import { settle } from './jarvis';

export type Screen = { name: string; url: string; logged?: boolean; staff?: boolean; open?: string };
const pub = ['/', '/catalogo', '/checkout?plano=unlocktool-1m', '/ativacoes', '/buscar-aparelhos', '/curso', '/download', '/faq', '/login', '/privacidade', '/termos', '/redefinir-senha?token=x', '/verificar-email?token=x', '/ticket', '/unlocktool', '/nao-existe'];
const admin = ['vendas', 'estoque', 'planos', 'checador', 'curso', 'backups', 'discord', 'usuarios', 'gastos', 'notificacoes'];
const central = ['inbox', 'stats', 'kb', 'qr', 'campaigns', 'settings'];

export const SCREENS: Screen[] = [
  ...pub.map(url => ({ name: `publico ${url}`, url })),
  ...['/', '/conta', '/curso-aula'].map(url => ({ name: `logado ${url}`, url, logged: true })),
  { name: 'admin login', url: '/admin-entregas' },
  ...admin.map(t => ({ name: `admin ${t}`, url: '/admin-entregas', staff: true, open: `.nav-item[data-nav="${t}"]` })),
  { name: 'central login', url: '/atendimento-sem-sessao' },
  ...central.map(t => ({ name: `central ${t}`, url: '/atendimento', staff: true, open: `[data-tab="${t}"]` })),
];

export async function prepare(page: Page, s: Screen) {
  // Nada sai para a internet (pixel, fontes, vídeos): só o site de teste.
  await page.route(u => u.hostname !== '127.0.0.1', r => r.fulfill({ status: 200, contentType: r.request().resourceType() === 'stylesheet' ? 'text/css' : 'text/plain', body: '' }));
  if (s.logged) await page.context().addCookies([{ name: 'uf_teste', value: '1', url: 'http://127.0.0.1:5291' }]);
  if (s.staff) await page.addInitScript(() => { try { sessionStorage.setItem('uf-admin-token', 'teste'); } catch { /* about:blank */ } });
  let url = s.url;
  if (s.name === 'central login') {
    url = '/atendimento';
    await page.route('**/smart/admin/me', r => r.fulfill({ status: 401, json: { error: 'sessão' } }));
    await page.route('**/api/staff/token', r => r.fulfill({ status: 401, json: { error: 'Entre na sua conta.' } }));
  }
  await page.goto(url).catch(() => page.goto(url)); // "Sair" recarrega a página e pode cancelar a primeira tentativa
  await settle(page);
  if (s.open) { await page.evaluate(sel => (document.querySelector(sel) as HTMLElement).click(), s.open); await settle(page); }
}
