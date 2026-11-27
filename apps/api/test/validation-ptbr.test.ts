import { describe, expect, it } from 'vitest';
import { auth, getApp, signup } from './helpers.js';

// F-14: mensagens padrão de validação vinham em inglês ("Too small: expected...").
describe('mensagens de validação em português (F-14)', () => {
  it('erros genéricos chegam em português pela API', async () => {
    const app = await getApp();
    const c = await signup();
    const bad = await app.inject({ method: 'POST', url: '/api/team/roles', headers: auth(c.token), payload: { name: 'X', permissions: [] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().message).toMatch(/Pequeno demais|caracteres/);
    expect(bad.json().message).not.toMatch(/Too small|expected|Invalid/);
    const uuid = await app.inject({ method: 'GET', url: '/api/team/members/nao-e-uuid/sessions', headers: auth(c.token) });
    expect(uuid.json().message).not.toMatch(/Invalid/);
    expect(uuid.json().message).toMatch(/inválido/i);
  });
});
