import { describe, expect, it } from 'vitest';
import { withSystem } from '../src/db/pool.js';
import { devOutbox } from '../src/lib/email.js';
import { PASSWORD, addMember, auth, getApp, roleId, signup, uniq } from './helpers.js';

// Convites de funcionários por e-mail. Tentativas de abuso feitas direto pela API.
const inject = async (o: Parameters<Awaited<ReturnType<typeof getApp>>['inject']>[0]) => (await getApp()).inject(o);
const tokenOf = (url: string) => url.split('/convite/')[1]!;

const codeFor = (email: string) => /\b(\d{6})\b/.exec(devOutbox().filter(m => m.to === email && m.kind === 'invite_code').at(-1)!.text)![1]!;
const verify = (challengeId: string, code: string) => inject({ method: 'POST', url: '/api/auth/invites/accept/verify', payload: { challengeId, code } });

async function invite(token: string, email: string, roleKey: string, ownerToken = token, extra: string[] = []) {
  return inject({ method: 'POST', url: '/api/team/invites', headers: auth(token), payload: { email, roleId: await roleId(ownerToken, roleKey), extraPermissions: extra } });
}

describe('convites de funcionários', () => {
  it('convite por e-mail → pessoa cria a senha e entra com o papel do convite', async () => {
    const owner = await signup('profissional');
    const email = `convidado-${uniq()}@teste.dev`;
    const r = await invite(owner.token, email, 'attendant');
    expect(r.statusCode).toBe(201);
    expect(r.json().emailSent).toBe(true);
    const mail = devOutbox().find(m => m.to === email && m.kind === 'invite')!;
    expect(mail.text).toContain(r.json().inviteUrl);
    const token = tokenOf(r.json().inviteUrl);
    const stored = await withSystem(async db => (await db.query('SELECT token_hash FROM invites WHERE id = $1', [r.json().id])).rows[0].token_hash);
    expect(stored).not.toBe(token);

    const info = await inject({ method: 'GET', url: `/api/auth/invites/${token}` });
    expect(info.json()).toMatchObject({ email, role: 'Atendente', accountExists: false });
    expect((await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token, name: 'Nova Pessoa', password: '123' } })).statusCode).toBe(400);
    // Campos extras (papel, empresa) são ignorados: quem aceita não escolhe o próprio acesso.
    const step = await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token, name: 'Nova Pessoa', password: PASSWORD, roleId: await roleId(owner.token, 'admin'), extraPermissions: ['billing.view'] } });
    // Só o link não basta: sem o código do e-mail não há sessão nem usuário criado.
    expect(step.statusCode).toBe(202);
    expect(step.json().accessToken).toBeUndefined();
    expect(step.cookies).toHaveLength(0);
    expect(await withSystem(async db => (await db.query('SELECT 1 FROM users WHERE email = $1', [email])).rowCount)).toBe(0);
    const code = codeFor(email);
    expect((await verify(step.json().challengeId, code === '000000' ? '111111' : '000000')).statusCode).toBe(400);
    const ok = await verify(step.json().challengeId, code);
    expect(ok.statusCode).toBe(201);
    const me = (await inject({ method: 'GET', url: '/api/auth/me', headers: auth(ok.json().accessToken) })).json();
    expect(me.role.key).toBe('attendant');
    expect(me.permissions).not.toContain('team.manage');
    expect(me.tenant.id).toBe(owner.tenantId);
    // Link de uso único.
    expect((await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token, name: 'Xavier', password: PASSWORD } })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: `/api/auth/invites/${token}` })).statusCode).toBe(404);
  });

  it('Gestor não convida Administrador nem dá permissões que não tem', async () => {
    const owner = await signup('profissional');
    const gestor = await addMember(owner, 'manager');
    expect((await invite(gestor.token, `a-${uniq()}@teste.dev`, 'admin', owner.token)).statusCode).toBe(403);
    expect((await invite(gestor.token, `b-${uniq()}@teste.dev`, 'attendant', owner.token, ['billing.view'])).statusCode).toBe(403);
    expect((await invite(gestor.token, `c-${uniq()}@teste.dev`, 'attendant', owner.token, ['contacts.manage'])).statusCode).toBe(201);
    const atendente = await addMember(owner, 'attendant');
    expect((await invite(atendente.token, `d-${uniq()}@teste.dev`, 'attendant', owner.token)).statusCode).toBe(403);
  });

  it('convite cancelado ou vencido não vale; reenvio troca o link', async () => {
    const owner = await signup('profissional');
    const r = await invite(owner.token, `e-${uniq()}@teste.dev`, 'attendant');
    const del = await inject({ method: 'DELETE', url: `/api/team/invites/${r.json().id}`, headers: auth(owner.token) });
    expect(del.statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `/api/auth/invites/${tokenOf(r.json().inviteUrl)}` })).statusCode).toBe(404);

    const r2 = await invite(owner.token, `f-${uniq()}@teste.dev`, 'attendant');
    await withSystem(db => db.query(`UPDATE invites SET last_sent_at = now() - interval '2 minutes' WHERE id = $1`, [r2.json().id]));
    const again = await inject({ method: 'POST', url: `/api/team/invites/${r2.json().id}/resend`, headers: auth(owner.token) });
    expect(again.statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `/api/auth/invites/${tokenOf(r2.json().inviteUrl)}` })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: `/api/auth/invites/${tokenOf(again.json().inviteUrl)}` })).statusCode).toBe(200);
    expect((await inject({ method: 'POST', url: `/api/team/invites/${r2.json().id}/resend`, headers: auth(owner.token) })).statusCode).toBe(429);

    await withSystem(db => db.query(`UPDATE invites SET expires_at = now() - interval '1 minute' WHERE id = $1`, [r2.json().id]));
    expect((await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token: tokenOf(again.json().inviteUrl), name: 'Xavier', password: PASSWORD } })).statusCode).toBe(404);
  });

  it('convite cancelado depois do pedido do código não libera o acesso', async () => {
    const owner = await signup('profissional');
    const email = `cancelado-${uniq()}@teste.dev`;
    const r = await invite(owner.token, email, 'attendant');
    const step = await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token: tokenOf(r.json().inviteUrl), name: 'Pessoa', password: PASSWORD } });
    await inject({ method: 'DELETE', url: `/api/team/invites/${r.json().id}`, headers: auth(owner.token) });
    expect((await verify(step.json().challengeId, codeFor(email))).statusCode).toBe(404);
  });

  it('quem já tem conta em outra empresa confirma com a senha atual (não troca a senha)', async () => {
    const other = await signup();
    const owner = await signup('profissional');
    const r = await invite(owner.token, other.email, 'seller');
    const token = tokenOf(r.json().inviteUrl);
    expect((await inject({ method: 'GET', url: `/api/auth/invites/${token}` })).json().accountExists).toBe(true);
    expect((await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token, password: 'SenhaDeOutraPessoa1' } })).statusCode).toBe(401);
    const step = await inject({ method: 'POST', url: '/api/auth/invites/accept', payload: { token, password: PASSWORD } });
    expect(step.statusCode).toBe(202);
    const ok = await verify(step.json().challengeId, codeFor(other.email));
    expect(ok.statusCode).toBe(201);
    expect(ok.json().tenantId).toBe(owner.tenantId);
  });

  it('isolamento: outra empresa não vê, não reenvia e não cancela o convite', async () => {
    const a = await signup('profissional');
    const b = await signup('profissional');
    const r = await invite(a.token, `g-${uniq()}@teste.dev`, 'attendant');
    const list = (await inject({ method: 'GET', url: '/api/team/invites', headers: auth(b.token) })).json().invites;
    expect(list.find((i: { id: string }) => i.id === r.json().id)).toBeUndefined();
    expect((await inject({ method: 'DELETE', url: `/api/team/invites/${r.json().id}`, headers: auth(b.token) })).statusCode).toBe(404);
    expect((await inject({ method: 'POST', url: `/api/team/invites/${r.json().id}/resend`, headers: auth(b.token) })).statusCode).toBe(404);
    // E não dá para convidar alguém com papel de outra empresa.
    const foreignRole = await inject({ method: 'POST', url: '/api/team/invites', headers: auth(b.token), payload: { email: `h-${uniq()}@teste.dev`, roleId: await roleId(a.token, 'attendant') } });
    expect(foreignRole.statusCode).toBe(400);
  });

  it('convites pendentes contam no limite de funcionários do plano', async () => {
    const owner = await signup('basico');   // 5 funcionários
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push((await invite(owner.token, `lim-${i}-${uniq()}@teste.dev`, 'attendant')).statusCode);
    expect(codes).toEqual([201, 201, 201, 201, 402]);
  });
});
