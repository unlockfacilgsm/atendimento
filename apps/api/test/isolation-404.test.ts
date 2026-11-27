import { describe, expect, it } from 'vitest';
import { auth, getApp, signup } from './helpers.js';

// F-13: com o ID de outra empresa, estas rotas respondiam 200 com lista vazia.
// Não vazava dado (o RLS segura), mas a resposta precisa ser 404, igual às demais rotas.
describe('ID de outra empresa → 404 (F-13)', () => {
  it('busca na base de conhecimento, indicadores do pipeline e entregas do webhook', async () => {
    const app = await getApp();
    const a = await signup('empresarial');
    const b = await signup('empresarial');
    const call = (token: string, method: 'GET' | 'POST', url: string, payload?: object) => app.inject({ method, url, headers: auth(token), payload });

    const kb = (await call(a.token, 'POST', '/api/ai/knowledge-bases', { name: 'Loja A' })).json().id;
    const pipe = (await call(a.token, 'GET', '/api/pipelines')).json().pipelines[0].id;
    const hook = (await call(a.token, 'POST', '/api/integrations/webhooks', { name: 'Sistema A', url: 'https://example.com/hook', events: ['deal.created'] })).json().id;
    expect(kb && pipe && hook).toBeTruthy();

    // Dono vê os próprios.
    expect((await call(a.token, 'GET', `/api/ai/knowledge-bases/${kb}/search?q=preco`)).statusCode).toBe(200);
    expect((await call(a.token, 'GET', `/api/pipelines/${pipe}/stats`)).statusCode).toBe(200);
    expect((await call(a.token, 'GET', `/api/integrations/webhooks/${hook}/deliveries`)).statusCode).toBe(200);
    // Outra empresa: 404.
    expect((await call(b.token, 'GET', `/api/ai/knowledge-bases/${kb}/search?q=preco`)).statusCode).toBe(404);
    expect((await call(b.token, 'GET', `/api/pipelines/${pipe}/stats`)).statusCode).toBe(404);
    expect((await call(b.token, 'GET', `/api/ai/knowledge-bases/${kb}/documents`)).statusCode).toBe(404);
    expect((await call(b.token, 'GET', `/api/integrations/webhooks/${hook}/deliveries`)).statusCode).toBe(404);
  });
});
