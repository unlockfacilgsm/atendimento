import { afterEach, describe, expect, it, vi } from 'vitest';
import { authenticator } from 'otplib';
import { config } from '../src/config.js';
import { withSystem } from '../src/db/pool.js';
import { EmailError, sendEmail } from '../src/lib/email.js';
import { PASSWORD, createPlatformAdmin, getApp, signup, uniq } from './helpers.js';

const inject = async (o: Parameters<Awaited<ReturnType<typeof getApp>>['inject']>[0]) => (await getApp()).inject(o);

// F-08: 2FA do administrador do SaaS — erro conta como tentativa e o mesmo código não vale duas vezes.
describe('TOTP do administrador do SaaS (F-08)', () => {
  async function adminWithTotp() {
    const admin = await createPlatformAdmin();
    const setup = await inject({ method: 'POST', url: '/api/platform/auth/totp/setup', headers: { authorization: `Bearer ${admin.token}` } });
    const secret = setup.json().secret as string;
    const enableCode = authenticator.generate(secret);
    expect((await inject({ method: 'POST', url: '/api/platform/auth/totp/enable', headers: { authorization: `Bearer ${admin.token}` }, payload: { code: enableCode } })).statusCode).toBe(200);
    return { ...admin, secret, enableCode };
  }
  const loginWith = (email: string, totp?: string, ip = '10.55.0.1') =>
    inject({ method: 'POST', url: '/api/platform/auth/login', payload: { email, password: PASSWORD, totp }, remoteAddress: ip });

  it('código usado para ativar ou para entrar não vale de novo', async () => {
    const a = await adminWithTotp();
    expect((await loginWith(a.email, a.enableCode)).statusCode).toBe(401);   // reaproveitar o da ativação
    // Próximo código válido (janela seguinte) entra uma vez só.
    const next = authenticator.generate(a.secret);
    await withSystem(db => db.query('UPDATE platform_admins SET totp_last_step = totp_last_step - 1 WHERE user_id = (SELECT id FROM users WHERE email = $1)', [a.email]));
    expect((await loginWith(a.email, next)).statusCode).toBe(200);
    expect((await loginWith(a.email, next)).statusCode).toBe(401);
  });

  it('códigos errados contam como tentativas e bloqueiam', async () => {
    const a = await adminWithTotp();
    const ip = `10.56.${Math.floor(Math.random() * 250)}.1`;
    for (let i = 0; i < config.lockPerIpFails; i++) expect((await loginWith(a.email, '000000', ip)).statusCode).toBe(401);
    const locked = await loginWith(a.email, authenticator.generate(a.secret), ip);
    expect(locked.statusCode).toBe(429);
  });
});

// Driver do Resend com a API simulada (nenhum e-mail sai): formato da requisição e erros.
describe('driver de e-mail Resend (API simulada)', () => {
  const original = { ...config.email };
  afterEach(() => { Object.assign(config.email, original); vi.restoreAllMocks(); });
  const useResend = () => Object.assign(config.email, { driver: 'resend', resendKey: 're_teste_falso', from: 'Central <nao-responda@exemplo.dev>' });

  it('envia com Bearer, User-Agent, Idempotency-Key e corpo correto', async () => {
    useResend();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ id: 'abc' }), { status: 200 }));
    await sendEmail({ to: 'x@exemplo.dev', subject: 'Assunto', html: '<p>oi</p>', text: 'oi', kind: 'login_code', idempotencyKey: 'code-1' });
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    const h = init!.headers as Record<string, string>;
    expect(h.Authorization).toBe('Bearer re_teste_falso');
    expect(h['User-Agent']).toBeTruthy();
    expect(h['Idempotency-Key']).toBe('code-1');
    expect(JSON.parse(init!.body as string)).toMatchObject({ from: 'Central <nao-responda@exemplo.dev>', to: ['x@exemplo.dev'], subject: 'Assunto', tags: [{ name: 'kind', value: 'login_code' }] });
  });

  it('domínio não verificado (403) vira erro sem repetir; 429/5xx tenta de novo uma vez', async () => {
    useResend();
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ name: 'validation_error', message: 'domain not verified' }), { status: 403 }));
    await expect(sendEmail({ to: 'x@exemplo.dev', subject: 's', html: 'h', text: 't', kind: 'k' })).rejects.toBeInstanceOf(EmailError);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockReset();
    spy.mockResolvedValueOnce(new Response('{}', { status: 503 })).mockResolvedValueOnce(new Response('{"id":"ok"}', { status: 200 }));
    await sendEmail({ to: 'x@exemplo.dev', subject: 's', html: 'h', text: 't', kind: 'k' });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('falha de envio no cadastro: resposta 502 clara e o código é descartado', async () => {
    useResend();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"message":"invalid key"}', { status: 401 }));
    const email = `falha-${uniq()}@teste.dev`;
    const r = await inject({ method: 'POST', url: '/api/auth/signup', payload: { companyName: 'Empresa', name: 'Maria', email, password: PASSWORD, planKey: 'basico' } });
    expect(r.statusCode).toBe(502);
    expect(r.json().message).not.toContain('invalid key');
    const row = await withSystem(async db => (await db.query('SELECT consumed_reason FROM email_codes WHERE email = $1', [email])).rows[0]);
    expect(row.consumed_reason).toBe('send_failed');
  });

  it('recuperação de senha continua neutra mesmo se o envio falhar', async () => {
    const c = await signup();
    useResend();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    await withSystem(db => db.query(`UPDATE email_codes SET created_at = created_at - interval '2 minutes' WHERE email = $1`, [c.email]));
    expect((await inject({ method: 'POST', url: '/api/auth/password/forgot', payload: { email: c.email } })).statusCode).toBe(200);
  });
});
