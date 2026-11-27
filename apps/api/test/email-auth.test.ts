import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { authFlags, config } from '../src/config.js';
import { devOutbox } from '../src/lib/email.js';
import { PASSWORD, auth, cookieFrom, getApp, lastCode, signup, uniq } from './helpers.js';

// Autenticação por e-mail (F-05, F-11, F-12). Tudo pela API, sem a interface.
const inject = async (opts: Parameters<Awaited<ReturnType<typeof getApp>>['inject']>[0]) => (await getApp()).inject(opts);
const post = (url: string, payload: unknown, extra: Record<string, unknown> = {}) => inject({ method: 'POST', url, payload: payload as any, ...extra });
const age = (email: string, minutes = 2) => withSystem(db => db.query(`UPDATE email_codes SET created_at = created_at - make_interval(mins => $2) WHERE email = $1`, [email, minutes]));
const newEmail = () => `pessoa-${uniq()}@teste.dev`;
const startSignup = (email: string) => post('/api/auth/signup', { companyName: `Empresa ${uniq()}`, name: 'Maria', email, password: PASSWORD, planKey: 'basico' });

describe('cadastro com código por e-mail (F-05/F-12)', () => {
  it('empresa e teste grátis só existem depois do código certo; código é de uso único e guardado só como hash', async () => {
    const email = newEmail();
    const start = await startSignup(email);
    expect(start.statusCode).toBe(202);
    expect(start.json().email).not.toBe(email);                       // e-mail mascarado
    expect(start.json().email).toMatch(/\*/);
    expect(start.json().accessToken).toBeUndefined();
    const code = lastCode(email, 'signup_code');
    const before = await withSystem(async db => ({
      users: (await db.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email])).rows[0].n,
      row: (await db.query('SELECT code_hash, payload FROM email_codes WHERE id = $1', [start.json().challengeId])).rows[0],
    }));
    expect(before.users).toBe(0);
    expect(before.row.code_hash).not.toContain(code);
    expect(JSON.stringify(before.row.payload)).not.toContain(PASSWORD);  // só o hash argon2 da senha

    const wrong = await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code: code === '000000' ? '111111' : '000000' });
    expect(wrong.statusCode).toBe(400);
    const ok = await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().accessToken).toBeTruthy();
    const me = (await inject({ method: 'GET', url: '/api/auth/me', headers: auth(ok.json().accessToken) })).json();
    expect(me.plan.status).toBe('trialing');
    const verified = await withSystem(async db => (await db.query('SELECT email_verified_at FROM users WHERE email = $1', [email])).rows[0].email_verified_at);
    expect(verified).not.toBeNull();
    const reuse = await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code });
    expect(reuse.statusCode).toBe(400);
  });

  it('5 tentativas erradas queimam o código; código expirado não vale', async () => {
    const email = newEmail();
    const start = await startSignup(email);
    const code = lastCode(email);
    const bad = code === '123456' ? '654321' : '123456';
    for (let i = 0; i < 4; i++) expect((await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code: bad })).statusCode).toBe(400);
    const fifth = await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code: bad });
    expect(fifth.json().error).toBe('code_burned');
    expect((await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code })).statusCode).toBe(400);

    const email2 = newEmail();
    const s2 = await startSignup(email2);
    await withSystem(db => db.query(`UPDATE email_codes SET expires_at = now() - interval '1 second' WHERE id = $1`, [s2.json().challengeId]));
    expect((await post('/api/auth/signup/verify', { challengeId: s2.json().challengeId, code: lastCode(email2) })).statusCode).toBe(400);
  });

  it('reenvio: intervalo mínimo, código novo invalida o anterior, limite por e-mail', async () => {
    const email = newEmail();
    const start = await startSignup(email);
    const first = lastCode(email);
    const tooSoon = await post('/api/auth/code/resend', { challengeId: start.json().challengeId });
    expect(tooSoon.statusCode).toBe(429);
    expect(tooSoon.json().error).toBe('code_cooldown');
    await age(email);
    const again = await post('/api/auth/code/resend', { challengeId: start.json().challengeId });
    expect(again.statusCode).toBe(200);
    const second = lastCode(email);
    expect((await post('/api/auth/signup/verify', { challengeId: start.json().challengeId, code: first })).statusCode).toBe(400);
    expect((await post('/api/auth/signup/verify', { challengeId: again.json().challengeId, code: second })).statusCode).toBe(201);

    const spam = newEmail();
    let last = 0;
    for (let i = 0; i < config.codes.perEmailHour + 1; i++) { last = (await startSignup(spam)).statusCode; await age(spam, 2); }
    expect(last).toBe(429);
  });

  it('limite de envios por IP', async () => {
    const original = config.codes.perIpHour;
    config.codes.perIpHour = 3;
    try {
      const ip = `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`;
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await post('/api/auth/signup', { companyName: 'Empresa', name: 'Maria', email: newEmail(), password: PASSWORD, planKey: 'basico' }, { remoteAddress: ip })).statusCode);
      expect(codes).toEqual([202, 202, 202, 429]);
    } finally { config.codes.perIpHour = original; }
  });

  it('cadastro com e-mail existente: mesma resposta, nenhum código utilizável, aviso para o dono', async () => {
    const c = await signup();
    await age(c.email);
    const r = await startSignup(c.email);
    expect(r.statusCode).toBe(202);
    expect(devOutbox()[0]).toMatchObject({ to: c.email, kind: 'signup_existing' });
    expect(devOutbox()[0].text).not.toMatch(/Código: \d{6}/);
  });
});

describe('login com código por e-mail e dispositivo confiável', () => {
  let company: Awaited<ReturnType<typeof signup>>;
  beforeAll(async () => { company = await signup(); authFlags.loginEmailCode = true; });
  afterAll(() => { authFlags.loginEmailCode = false; });

  it('senha certa não basta: pede código; código certo entra e pode confiar no dispositivo', async () => {
    const step1 = await post('/api/auth/login', { email: company.email, password: PASSWORD });
    expect(step1.statusCode).toBe(200);
    expect(step1.json()).toMatchObject({ codeRequired: true });
    expect(step1.json().accessToken).toBeUndefined();
    expect(cookieFrom(step1, 'rt')).toBeUndefined();
    const code = lastCode(company.email, 'login_code');
    const step2 = await post('/api/auth/login/verify', { challengeId: step1.json().challengeId, code, trustDevice: true });
    expect(step2.statusCode).toBe(200);
    expect(step2.json().accessToken).toBeTruthy();
    const td = cookieFrom(step2, 'td');
    expect(td).toBeTruthy();

    // Mesmo navegador (cookie td): entra direto.
    const trusted = await post('/api/auth/login', { email: company.email, password: PASSWORD }, { cookies: { td: td! } });
    expect(trusted.json().accessToken).toBeTruthy();
    // Outro navegador: pede código de novo.
    await age(company.email);
    const other = await post('/api/auth/login', { email: company.email, password: PASSWORD });
    expect(other.json().codeRequired).toBe(true);
    // Cookie td de outra pessoa não serve.
    const someoneElse = await signup();
    const foreign = await post('/api/auth/login', { email: someoneElse.email, password: PASSWORD }, { cookies: { td: td! } });
    expect(foreign.json().codeRequired).toBe(true);
  });

  it('código de cadastro não serve no login e código errado não entra', async () => {
    await age(company.email);
    const step1 = await post('/api/auth/login', { email: company.email, password: PASSWORD });
    expect((await post('/api/auth/login/verify', { challengeId: step1.json().challengeId, code: '000001' })).statusCode).toBe(400);
    const email = newEmail();
    const s = await startSignup(email);
    expect((await post('/api/auth/login/verify', { challengeId: s.json().challengeId, code: lastCode(email) })).statusCode).toBe(400);
  });

  it('senha errada não envia código', async () => {
    await age(company.email);
    const before = devOutbox().length;
    const r = await post('/api/auth/login', { email: company.email, password: 'errada-123456' });
    expect(r.statusCode).toBe(401);
    expect(devOutbox().length).toBe(before);
  });
});

describe('recuperação de senha por código', () => {
  it('resposta igual para e-mail com e sem conta', async () => {
    const known = await signup();
    await age(known.email);
    const a = await post('/api/auth/password/forgot', { email: known.email });
    const b = await post('/api/auth/password/forgot', { email: newEmail() });
    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(Object.keys(a.json()).sort()).toEqual(Object.keys(b.json()).sort());
    expect(devOutbox()[0]).toMatchObject({ to: known.email, kind: 'reset_code' });
  });

  it('código certo troca a senha, derruba todas as sessões e dispositivos confiáveis e avisa por e-mail', async () => {
    const c = await signup();
    await withSystem(db => db.query(`INSERT INTO trusted_devices (user_id, token_hash, expires_at) SELECT id, 'x-${uniq()}', now() + interval '1 day' FROM users WHERE email = $1`, [c.email]));
    await age(c.email);
    const f = await post('/api/auth/password/forgot', { email: c.email });
    const code = lastCode(c.email, 'reset_code');
    const weak = await post('/api/auth/password/reset', { challengeId: f.json().challengeId, code, newPassword: '123' });
    expect(weak.statusCode).toBe(400);
    const newPassword = 'NovaSenha98765';
    const r = await post('/api/auth/password/reset', { challengeId: f.json().challengeId, code, newPassword });
    expect(r.statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: '/api/auth/me', headers: auth(c.token) })).statusCode).toBe(401);
    const refresh = await inject({ method: 'POST', url: '/api/auth/refresh', headers: { 'x-requested-with': 'plataforma' }, cookies: { rt: c.refresh } });
    expect(refresh.statusCode).toBe(401);
    const devices = await withSystem(async db => (await db.query(
      `SELECT count(*)::int AS n FROM trusted_devices d JOIN users u ON u.id = d.user_id WHERE u.email = $1 AND d.revoked_at IS NULL`, [c.email],
    )).rows[0].n);
    expect(devices).toBe(0);
    expect((await post('/api/auth/login', { email: c.email, password: PASSWORD })).statusCode).toBe(401);
    expect((await post('/api/auth/login', { email: c.email, password: newPassword })).statusCode).toBe(200);
    await new Promise(res => setTimeout(res, 50));
    expect(devOutbox().some(m => m.to === c.email && m.kind === 'password_changed')).toBe(true);
    // O mesmo código não serve duas vezes.
    expect((await post('/api/auth/password/reset', { challengeId: f.json().challengeId, code, newPassword: 'OutraSenha12345' })).statusCode).toBe(400);
  });
});

describe('bloqueio de login por origem (F-11)', () => {
  it('tentativas erradas de um IP não trancam a conta para outro IP', async () => {
    const c = await signup();
    const attacker = { remoteAddress: '10.66.0.1' };
    for (let i = 0; i < config.lockPerIpFails; i++) await post('/api/auth/login', { email: c.email, password: 'errada-0000' }, attacker);
    expect((await post('/api/auth/login', { email: c.email, password: PASSWORD }, attacker)).statusCode).toBe(429);
    expect((await post('/api/auth/login', { email: c.email, password: PASSWORD }, { remoteAddress: '10.66.0.2' })).statusCode).toBe(200);
  });

  it('ataque distribuído: acima do limite da conta, bloqueia e avisa o dono', async () => {
    const c = await signup();
    let ip = 0;
    for (let i = 0; i < config.lockAccountFails; i++) {
      if (i % (config.lockPerIpFails - 1) === 0) ip++;
      await post('/api/auth/login', { email: c.email, password: 'errada-0000' }, { remoteAddress: `10.77.${ip}.1` });
    }
    expect((await post('/api/auth/login', { email: c.email, password: PASSWORD }, { remoteAddress: '10.77.200.1' })).statusCode).toBe(429);
    await new Promise(res => setTimeout(res, 50));
    expect(devOutbox().some(m => m.to === c.email && m.kind === 'security_alert')).toBe(true);
  });
});
