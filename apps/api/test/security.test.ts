import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config } from '../src/config.js';
import { systemPool } from '../src/db/pool.js';
import { storage } from '../src/lib/storage.js';
import { guardedLookup } from '../src/lib/safe-fetch.js';
import { runMaintenance } from '../src/services/maintenance.js';
import { auth, createPlatformAdmin, getApp, signup, addMember, uniq } from './helpers.js';

describe('revisão de segurança (verificações automáticas)', () => {
  it('toda tabela com tenant_id tem RLS ligado, FORÇADO e política de isolamento', async () => {
    const rows = (await systemPool.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
              EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS has_policy
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'app' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)`,
    )).rows;
    expect(rows.length).toBeGreaterThan(40);
    const bad = rows.filter(r => !r.relrowsecurity || !r.relforcerowsecurity || !r.has_policy).map(r => r.relname);
    expect(bad).toEqual([]);
  });

  it('papéis do banco: o da API não ignora RLS e não lê sessões do WhatsApp', async () => {
    const roles = Object.fromEntries((await systemPool.query(`SELECT rolname, rolbypassrls, rolsuper FROM pg_roles WHERE rolname LIKE 'plataforma_%'`)).rows.map(r => [r.rolname, r]));
    expect(roles.plataforma_app).toMatchObject({ rolbypassrls: false, rolsuper: false });
    expect(roles.plataforma_system.rolsuper).toBe(false);
    const priv = (await systemPool.query(`SELECT has_table_privilege('plataforma_app', 'app.wa_auth', 'SELECT') AS wa_auth`)).rows[0];
    expect(priv.wa_auth).toBe(false);
  });

  it('DNS rebinding: nome que resolve para rede interna é recusado na hora de conectar', async () => {
    const resolve = (host: string, all: boolean) => new Promise<{ err: any; addr: any }>(ok => guardedLookup(host, { all }, (err, addr) => ok({ err, addr })));
    const local = await resolve('localhost', false);
    expect(local.err?.code).toBe('EBLOCKED');
    expect((await resolve('localhost', true)).err?.code).toBe('EBLOCKED');
  });

  it('cabeçalhos de segurança e erros sem detalhes internos', async () => {
    const app = await getApp();
    const r = await app.inject({ method: 'GET', url: '/api/health' });
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBeDefined();
    expect(r.headers['x-powered-by']).toBeUndefined();
    const bad = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'content-type': 'application/json' }, payload: '{quebrado' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toMatch(/stack|at .*\.ts/);
  });

  it('funcionário sem permissão não acessa módulos sensíveis', async () => {
    const owner = await signup('profissional');
    const att = await addMember(owner, 'attendant');
    const app = await getApp();
    for (const url of ['/api/integrations/tokens', '/api/ai/providers', '/api/campaigns', '/api/team/members', '/api/settings/attendance', '/api/reports/agents?from=2026-11-01&to=2026-11-02']) {
      expect((await app.inject({ method: 'GET', url, headers: auth(att.token) })).statusCode, url).toBe(403);
    }
  });
});

describe('manutenção', () => {
  it('empresa excluída é apagada de vez depois do prazo (banco, arquivos e usuários só dela); as outras ficam', async () => {
    const admin = await createPlatformAdmin();
    const gone = await signup('profissional', `Some ${uniq()}`);
    const stays = await signup('profissional');
    const app = await getApp();
    // Um funcionário que também trabalha em outra empresa não pode ser apagado.
    const shared = await addMember(gone, 'attendant');
    await app.inject({ method: 'POST', url: '/api/team/members', headers: auth(stays.token), payload: { name: 'Compartilhado', email: shared.email, roleId: (await app.inject({ method: 'GET', url: '/api/team/roles', headers: auth(stays.token) })).json().roles.find((r: any) => r.key === 'attendant').id } });
    await storage.put(gone.tenantId, 'media/teste.txt', Buffer.from('arquivo'));
    const slug = (await systemPool.query('SELECT slug FROM tenants WHERE id = $1', [gone.tenantId])).rows[0].slug;
    const d = await app.inject({ method: 'DELETE', url: `/api/platform/tenants/${gone.tenantId}`, headers: auth(admin.token), payload: { confirmSlug: slug } });
    expect(d.statusCode, d.body).toBe(200);
    // Ainda no prazo: nada é apagado.
    await runMaintenance();
    expect((await systemPool.query('SELECT 1 FROM tenants WHERE id = $1', [gone.tenantId])).rowCount).toBe(1);
    // Prazo vencido.
    await systemPool.query(`UPDATE tenants SET retention_until = now() - interval '1 minute' WHERE id = $1`, [gone.tenantId]);
    const rep = await runMaintenance();
    expect(rep?.purgedTenants.map(t => t.id)).toContain(gone.tenantId);
    expect((await systemPool.query('SELECT 1 FROM tenants WHERE id = $1', [gone.tenantId])).rowCount).toBe(0);
    expect((await systemPool.query('SELECT 1 FROM users WHERE email = $1', [gone.email])).rowCount).toBe(0);
    expect((await systemPool.query('SELECT 1 FROM users WHERE email = $1', [shared.email])).rowCount).toBe(1);
    expect(existsSync(path.join(path.resolve(config.storageDir), 'tenants', gone.tenantId))).toBe(false);
    expect((await systemPool.query(`SELECT 1 FROM audit_logs WHERE action = 'platform.tenant_purged' AND target_id = $1`, [gone.tenantId])).rowCount).toBe(1);
    expect((await systemPool.query('SELECT 1 FROM tenants WHERE id = $1', [stays.tenantId])).rowCount).toBe(1);
  });

  it('limpa registros técnicos antigos e informa a saúde do sistema ao painel do SaaS', async () => {
    const c = await signup('profissional');
    const app = await getApp();
    const wr = await app.inject({ method: 'POST', url: '/api/integrations/webhooks', headers: auth(c.token), payload: { name: 'Destino', url: 'http://127.0.0.1:9/x', events: ['contact.created'] } });
    expect(wr.statusCode, wr.body).toBe(201);
    const w = wr.json();
    await systemPool.query(`INSERT INTO webhook_deliveries (tenant_id, webhook_id, event, payload, status, created_at) VALUES ($1,$2,'x','{}','success', now() - interval '40 days'), ($1,$2,'y','{}','success', now())`, [c.tenantId, w.id]);
    const rep = await runMaintenance();
    expect(rep!.deleted.webhook_deliveries).toBeGreaterThanOrEqual(1);
    expect((await systemPool.query('SELECT count(*)::int AS n FROM webhook_deliveries WHERE webhook_id = $1', [w.id])).rows[0].n).toBe(1);
    const admin = await createPlatformAdmin();
    const s = await app.inject({ method: 'GET', url: '/api/platform/system', headers: auth(admin.token) });
    expect(s.statusCode, s.body).toBe(200);
    expect(s.json()).toMatchObject({ db: { migration: expect.stringMatching(/^\d{4}_/) }, lastMaintenance: { at: expect.any(String) } });
    expect(Array.isArray(s.json().alerts)).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/platform/system', headers: auth(c.token) })).statusCode).toBe(401);
  });
});
