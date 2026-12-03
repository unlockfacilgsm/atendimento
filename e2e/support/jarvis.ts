import { expect, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';

export const PASSWORD = 'SenhaForte123';
export type Who = 'publico' | 'dono' | 'atendente' | 'vazia' | 'saas';
type State = { chatbotId: string; tenantId: string; connectionId: string };
const FILE = new URL('../.state/state.json', import.meta.url);
// Na listagem dos testes o ambiente ainda não existe; os ids reais são lidos dentro de cada teste.
export const state = (): State => {
  const id = '00000000-0000-0000-0000-000000000000';
  return existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : { chatbotId: id, tenantId: id, connectionId: id };
};

export async function login(page: Page, who: Who, email = `${who}@teste.dev`) {
  if (who === 'publico') return;
  const res = await page.context().request.post(who === 'saas' ? '/api/platform/auth/login' : '/api/auth/login', { data: { email, password: PASSWORD } });
  expect(res.status(), await res.text()).toBe(200);
}

export async function settle(page: Page) {
  await page.waitForLoadState('load');
  await page.waitForFunction(() => {
    const w = window as any;
    const n = document.body.innerHTML.length;
    if (w.__n !== n || document.querySelector('.animate-spin')) { w.__n = n; w.__t = Date.now(); return false; }
    return Date.now() - w.__t > 250;
  }, null, { polling: 60, timeout: 10_000 }).catch(() => {});
}

export function pages(): { who: Who; url: string }[] {
  const s = state();
  const tenant = ['/', '/atendimento', '/contatos', '/crm', '/chatbots', `/chatbots/${s.chatbotId}`, '/ia', '/campanhas', '/agendamentos', '/respostas-rapidas', '/relatorios', '/integracoes', '/equipe',
    ...['geral', 'atendimento', 'whatsapp', 'conta', 'assinatura', 'auditoria'].map(a => `/configuracoes?aba=${a}`)];
  return [
    ...['/', '/cadastro', '/esqueci-senha', '/convite/token-invalido', '/saas'].map(url => ({ who: 'publico' as const, url })),
    ...tenant.map(url => ({ who: 'dono' as const, url })),
    ...['/', '/atendimento', '/contatos', '/crm', '/chatbots', '/campanhas', '/relatorios'].map(url => ({ who: 'vazia' as const, url })),
    ...['/', '/atendimento'].map(url => ({ who: 'atendente' as const, url })),
    ...['/saas', '/saas/empresas', `/saas/empresas/${s.tenantId}`, '/saas/planos', '/saas/auditoria', '/saas/seguranca', '/saas/sistema'].map(url => ({ who: 'saas' as const, url })),
  ];
}
export const label = (url: string) => url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, ':id');
