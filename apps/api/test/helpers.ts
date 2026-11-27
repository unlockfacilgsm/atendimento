import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { withSystem } from '../src/db/pool.js';
import { seedPlans } from '../src/db/default-plans.js';
import { hashPassword } from '../src/lib/crypto.js';
import { devOutbox } from '../src/lib/email.js';

/** Último código de 6 dígitos "enviado" para o e-mail (driver de log, só em testes/dev). */
export function lastCode(email: string, kind?: string): string {
  const m = devOutbox().find(x => x.to.toLowerCase() === email.toLowerCase() && (!kind || x.kind === kind));
  const code = m?.text.match(/Código: (\d{6})/)?.[1];
  if (!code) throw new Error(`nenhum código enviado para ${email}`);
  return code;
}

let app: FastifyInstance | null = null;

export async function getApp(): Promise<FastifyInstance> {
  if (app) return app;
  await withSystem(db => seedPlans(db));
  app = await buildApp();
  await app.ready();
  return app;
}

export const PASSWORD = 'SenhaForte123';
export const uniq = () => randomUUID().slice(0, 8);

export function cookieFrom(res: { headers: Record<string, unknown> }, name: string): string | undefined {
  const raw = res.headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [String(raw)] : [];
  for (const c of list) {
    const m = new RegExp(`^${name}=([^;]*)`).exec(c);
    if (m) return m[1];
  }
  return undefined;
}

export interface Company { tenantId: string; token: string; email: string; refresh: string }

export async function signup(planKey = 'basico', name = `Empresa ${uniq()}`): Promise<Company> {
  const a = await getApp();
  const email = `dono-${uniq()}@teste.dev`;
  const start = await a.inject({ method: 'POST', url: '/api/auth/signup', payload: { companyName: name, name: 'Dono', email, password: PASSWORD, planKey } });
  if (start.statusCode !== 202) throw new Error(`signup falhou: ${start.body}`);
  const res = await a.inject({ method: 'POST', url: '/api/auth/signup/verify', payload: { challengeId: start.json().challengeId, code: lastCode(email) } });
  if (res.statusCode !== 201) throw new Error(`verificação do cadastro falhou: ${res.body}`);
  const body = res.json();
  return { tenantId: body.tenantId, token: body.accessToken, email, refresh: cookieFrom(res, 'rt')! };
}

export async function login(email: string, password = PASSWORD, tenantId?: string) {
  const a = await getApp();
  return a.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password, tenantId } });
}

export function auth(token: string) {
  return { authorization: `Bearer ${token}` };
}

export async function roleId(token: string, key: string): Promise<string> {
  const a = await getApp();
  const res = await a.inject({ method: 'GET', url: '/api/team/roles', headers: auth(token) });
  return res.json().roles.find((r: { key: string }) => r.key === key).id;
}

/** Adiciona funcionário e já faz login com ele (trocando a senha temporária). */
export async function addMember(owner: Company, roleKey: string, email = `func-${uniq()}@teste.dev`) {
  const a = await getApp();
  const res = await a.inject({
    method: 'POST', url: '/api/team/members', headers: auth(owner.token),
    payload: { name: 'Funcionário', email, roleId: await roleId(owner.token, roleKey), password: PASSWORD },
  });
  if (res.statusCode !== 201) throw new Error(`addMember falhou: ${res.statusCode} ${res.body}`);
  // Simula o 1º acesso já feito (a pessoa trocou a senha temporária). Desde a correção F-10
  // o servidor bloqueia quem ainda está com senha temporária; isso é testado em team.test.ts.
  await withSystem(db => db.query('UPDATE users SET must_change_password = false WHERE email = $1', [email]));
  const lr = await login(email, PASSWORD, owner.tenantId);
  return { membershipId: res.json().id as string, email, token: lr.json().accessToken as string };
}

export async function createPlatformAdmin() {
  const email = `saas-${uniq()}@teste.dev`;
  await withSystem(async db => {
    const u = (await db.query('INSERT INTO users (email, name, password_hash) VALUES ($1,$2,$3) RETURNING id', [email, 'Admin SaaS', await hashPassword(PASSWORD)])).rows[0];
    await db.query('INSERT INTO platform_admins (user_id) VALUES ($1)', [u.id]);
  });
  const a = await getApp();
  const res = await a.inject({ method: 'POST', url: '/api/platform/auth/login', payload: { email, password: PASSWORD } });
  return { email, token: res.json().accessToken as string };
}
