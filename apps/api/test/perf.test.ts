import { describe, expect, it } from 'vitest';
import { systemPool } from '../src/db/pool.js';
import { auth, getApp, signup } from './helpers.js';

// Desempenho com volume realista numa empresa: 1.500 contatos/conversas e 30.000 mensagens.
// Os limites são folgados (máquina de desenvolvimento); o objetivo é pegar consulta sem índice ou N+1.

describe('desempenho com volume', () => {
  it('telas principais respondem rápido com 30 mil mensagens', async () => {
    const c = await signup('empresarial');
    const t = c.tenantId;
    const conn = (await systemPool.query(`INSERT INTO wa_connections (tenant_id, name) VALUES ($1,'Perf') RETURNING id`, [t])).rows[0].id;
    await systemPool.query(
      `INSERT INTO contacts (tenant_id, wa_id, phone, name, created_at)
       SELECT $1, '55119' || lpad(g::text, 8, '0'), '55119' || lpad(g::text, 8, '0'), 'Cliente ' || g, now() - (g || ' minutes')::interval
         FROM generate_series(1, 1500) g`, [t]);
    await systemPool.query(
      `INSERT INTO conversations (tenant_id, connection_id, contact_id, status, handler, created_at, closed_at, last_message_at, first_response_at)
       SELECT $1, $2, ct.id, CASE WHEN row_number() OVER () % 3 = 0 THEN 'open' ELSE 'closed' END, 'waiting',
              ct.created_at, CASE WHEN row_number() OVER () % 3 = 0 THEN NULL ELSE ct.created_at + interval '20 minutes' END,
              ct.created_at + interval '10 minutes', ct.created_at + interval '2 minutes'
         FROM contacts ct WHERE ct.tenant_id = $1`, [t, conn]);
    await systemPool.query(
      `INSERT INTO messages (tenant_id, conversation_id, connection_id, direction, sender_type, type, body, status, created_at)
       SELECT $1, cv.id, $2, CASE WHEN g % 2 = 0 THEN 'in' ELSE 'out' END, CASE WHEN g % 2 = 0 THEN 'contact' ELSE 'system' END, 'text',
              'Mensagem de teste número ' || g, 'delivered', cv.created_at + (g || ' seconds')::interval
         FROM conversations cv, generate_series(1, 20) g WHERE cv.tenant_id = $1`, [t, conn]);
    // Estatísticas do banco inteiro (os outros arquivos de teste acabaram de criar muitos dados; em produção o autovacuum faz isso).
    await systemPool.query('ANALYZE');

    const app = await getApp();
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
    const monthAgo = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() - 29 * 86400_000));
    const conv = (await systemPool.query(`SELECT id FROM conversations WHERE tenant_id = $1 LIMIT 1`, [t])).rows[0].id;
    const timings: Record<string, number> = {};
    const time = async (name: string, method: 'GET' | 'POST', url: string, payload?: object) => {
      await app.inject({ method, url, headers: auth(c.token), payload });   // aquece
      // Mediana de 3: uma pausa isolada do processo de teste (já rodou todos os outros arquivos) não reprova a tela.
      const runs: number[] = [];
      for (let i = 0; i < 3; i++) {
        const s = performance.now();
        const r = await app.inject({ method, url, headers: auth(c.token), payload });
        runs.push(performance.now() - s);
        expect(r.statusCode, `${name}: ${r.body.slice(0, 200)}`).toBe(200);
      }
      timings[name] = Math.round(runs.sort((x, y) => x - y)[1]);
    };
    await time('caixa de entrada', 'GET', '/api/conversations?tab=all');
    await time('busca na caixa', 'GET', '/api/conversations?tab=all&search=Cliente%2012');
    await time('mensagens da conversa', 'GET', `/api/conversations/${conv}/messages`);
    await time('lista de contatos', 'GET', '/api/contacts?limit=50');
    await time('busca de contatos', 'GET', '/api/contacts?q=Cliente%20149');
    await time('público de campanha', 'POST', '/api/campaigns/audience-preview', {});
    await time('relatório geral 30 dias', 'GET', `/api/reports/overview?from=${monthAgo}&to=${today}`);
    await time('relatório por atendente', 'GET', `/api/reports/agents?from=${monthAgo}&to=${today}`);
    console.log('[desempenho]', JSON.stringify(timings));
    // Típico: < 150 ms. O limite é folgado porque no Docker do Windows o disco é compartilhado com o resto da máquina
    // e às vezes atrasa tudo por alguns segundos (medido: COMMITs de até ~0,9 s). Índice faltando deixa a tela lenta SEMPRE — isso o teste pega.
    for (const [name, ms] of Object.entries(timings)) expect(ms, name).toBeLessThan(3000);
  }, 120_000);
});
