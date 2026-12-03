// Ambiente descartável: recria o banco jarvis_e2e, sobe API + worker (WhatsApp simulado),
// cria dados fictícios e publica o painel em http://127.0.0.1:5290.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Redis } from 'ioredis';

const e2e = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(e2e, '..');
const api = path.join(repo, 'apps/api');
const tsx = path.join(repo, 'node_modules/tsx/dist/cli.mjs');
const vite = path.join(repo, 'apps/web/node_modules/vite/bin/vite.js');
const DB = 'jarvis_e2e';
const url = (role, db = DB) => `postgres://jarvis_${role}:dev_${role}_pw@127.0.0.1:5441/${db}`;
const REDIS = 'redis://127.0.0.1:6381/2';
const PASSWORD = 'SenhaForte123';

const env = {
  ...process.env,
  NODE_ENV: 'test', PORT: '3290', WEB_ORIGIN: 'http://127.0.0.1:5290', APP_URL: 'http://127.0.0.1:5290', APP_NAME: 'Jarvis',
  DATABASE_URL_OWNER: url('owner'), DATABASE_URL_APP: url('app'), DATABASE_URL_SYSTEM: url('system'), REDIS_URL: REDIS,
  JWT_SECRET: randomBytes(48).toString('base64url'), ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  STORAGE_DIR: path.join(e2e, '.state/storage'), WA_DRIVER: 'simulator', EMAIL_DRIVER: 'log', RESEND_API_KEY: '',
  PLATFORM_REQUIRE_TOTP: '0', AUTH_LOGIN_EMAIL_CODE: '0',
};
const children = [];
const run = (name, args, cwd) => {
  const c = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
  c.stderr.on('data', d => process.stderr.write(`[${name}] ${d}`));
  children.push(c);
};
const stop = () => { for (const c of children) c.kill(); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
process.on('exit', () => { for (const c of children) c.kill(); });

async function resetDb() {
  const c = new pg.Client({ connectionString: url('owner', 'postgres') });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${DB}`);
  await c.query(`GRANT CONNECT ON DATABASE ${DB} TO jarvis_app, jarvis_system`);
  await c.end();
  const d = new pg.Client({ connectionString: url('owner') });
  await d.connect();
  await d.query('CREATE EXTENSION citext; CREATE EXTENSION pgcrypto;');
  await d.end();
  const r = new Redis(REDIS);
  await r.flushdb();
  r.disconnect();
}

const until = async (what, fn, ms = 60_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`tempo esgotado: ${what}`);
    await new Promise(r => setTimeout(r, 300));
  }
};

let token = '';
async function call(method, p, body) {
  const res = await fetch(`http://127.0.0.1:3290${p}`, {
    method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function signup(companyName, email) {
  token = '';
  const s = await call('POST', '/api/auth/signup', { companyName, name: 'Dona Teste', email, password: PASSWORD, planKey: 'empresarial' });
  const mails = await call('GET', '/api/dev/emails');
  const code = /\b(\d{6})\b/.exec(JSON.stringify((mails.emails ?? mails.items ?? mails).find(m => m.to === email)))[1];
  token = (await call('POST', '/api/auth/signup/verify', { challengeId: s.challengeId, code })).accessToken;
}

async function seed() {
  await signup('Empresa Vazia', 'vazia@teste.dev');
  await signup('Assistência Técnica Modelo de Nome Bem Comprido', 'dono@teste.dev');
  const { roles } = await call('GET', '/api/team/roles');
  const agentRole = roles.find(r => /atendente/i.test(r.name));
  await call('POST', '/api/team/members', { name: 'Atendente Teste', email: 'atendente@teste.dev', roleId: agentRole.id, password: PASSWORD });
  await call('POST', '/api/departments', { name: 'Suporte' });
  await call('POST', '/api/departments', { name: 'Vendas' });
  const tag = await call('POST', '/api/tags', { name: 'VIP', color: '#f59e0b', description: '' });
  const conn = await call('POST', '/api/whatsapp/connections', { name: 'Principal' });
  const status = async () => (await call('GET', `/api/whatsapp/connections/${conn.id}`)).status;
  await until('QR', async () => (await status()) === 'qr');
  await call('POST', `/api/dev/wa/${conn.id}`, { type: 'scan', phone: '5511900000000' });
  await until('WhatsApp simulado', async () => (await status()) === 'connected');
  for (let i = 1; i <= 8; i++) {
    const phone = `55119000010${String(i).padStart(2, '0')}`;
    for (const text of ['Olá, bom dia!', i === 1 ? `Link muito longo: https://exemplo.test/${'a'.repeat(120)}` : `Preciso de ajuda com o pedido ${i}`]) {
      await call('POST', `/api/dev/wa/${conn.id}`, { type: 'inbound', phone, pushName: i === 2 ? 'Maria Aparecida dos Santos Oliveira de Albuquerque' : `Cliente ${i}`, text });
    }
  }
  await until('mensagens', async () => (await call('GET', '/api/conversations')).conversations?.length >= 8);
  const contacts = [];
  for (let i = 1; i <= 30; i++) {
    contacts.push(await call('POST', '/api/contacts', { name: `Contato ${i}`, lastName: 'Exemplo', phone: `55119000020${String(i).padStart(2, '0')}`, email: `contato${i}@exemplo.test`, company: 'Loja Exemplo', tagIds: [] }));
  }
  await call('PUT', `/api/contacts/${contacts[0].id}/tags`, { tagIds: [tag.id] }).catch(() => {});
  const { pipelines } = await call('GET', '/api/pipelines');
  for (let i = 0; i < 5; i++) await call('POST', '/api/deals', { pipelineId: pipelines[0].id, contactId: contacts[i].id, title: `Oportunidade ${i + 1}`, valueCents: 12345600 });
  await call('POST', '/api/quick-replies', { shortcut: 'ola', title: 'Saudação', body: 'Olá {{primeiro_nome}}!', scope: 'team' });
  const bot = await call('POST', '/api/chatbots', { name: 'Boas-vindas' });
  await call('POST', '/api/campaigns', { name: 'Campanha rascunho', body: 'Oi {{nome}}', connectionId: conn.id });
  await call('POST', '/api/scheduled-messages', { contactId: contacts[0].id, connectionId: conn.id, body: 'Lembrete', sendAt: new Date(Date.now() + 5 * 864e5).toISOString(), recurrence: 'none' });
  const prov = await call('POST', '/api/ai/providers', { name: 'Provedor de teste', type: 'mock', defaultModel: 'mock' });
  await call('POST', '/api/ai/agents', { name: 'Assistente', providerId: prov.id });
  await call('POST', '/api/ai/knowledge-bases', { name: 'Perguntas frequentes' });

  const c = new pg.Client({ connectionString: url('owner') });
  await c.connect();
  await c.query('UPDATE app.users SET must_change_password = false');
  const tenant = (await c.query("SELECT t.id FROM app.tenants t WHERE name LIKE 'Assist%'")).rows[0].id;
  await c.end();
  writeFileSync(path.join(e2e, '.state/state.json'), JSON.stringify({ chatbotId: bot.id, tenantId: tenant, connectionId: conn.id }));
}

mkdirSync(path.join(e2e, '.state'), { recursive: true });
await resetDb();
run('api', [tsx, 'src/index.ts'], api);
await until('API', async () => (await fetch('http://127.0.0.1:3290/api/health')).ok);
const seedPlans = spawnSync(process.execPath, [tsx, 'src/scripts/seed.ts'], { cwd: api, env, encoding: 'utf8' });
if (seedPlans.status) throw new Error(seedPlans.stderr);
const admin = spawnSync(process.execPath, [tsx, 'src/scripts/create-platform-admin.ts', 'saas@teste.dev', 'Admin SaaS', PASSWORD], { cwd: api, env, encoding: 'utf8' });
if (admin.status) throw new Error(admin.stderr);
run('worker', [tsx, 'src/worker.ts'], api);
await seed();
const build = spawnSync(process.execPath, [vite, 'build', '--config', path.join(e2e, 'vite.e2e.config.ts'), '--logLevel', 'error'], { cwd: e2e, encoding: 'utf8' });
if (build.status) throw new Error(build.stderr || build.stdout);
run('web', [vite, 'preview', '--config', path.join(e2e, 'vite.e2e.config.ts')], e2e);
console.log('ambiente pronto');
