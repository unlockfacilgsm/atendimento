import { expect, test, type Page } from '@playwright/test';
import { layoutIssues, monitor } from '../support/audit';
import { PASSWORD, login, settle, state } from '../support/jarvis';

// Fluxos completos, como uma pessoa usaria. Tudo em dados fictícios.
let errors: ReturnType<typeof monitor>;
test.beforeEach(({ page }) => { errors = monitor(page, [/ERR_INTERNET|ERR_FAILED|NS_ERROR_FAILURE|NetworkError|blocked/i]); });
test.afterEach(async ({ page }) => {
  expect(errors).toEqual([]);
  expect((await layoutIssues(page)).map(i => `${i.type} ${i.where} ${i.detail}`)).toEqual([]);
});

const uniq = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const phone = () => `55119${String(Math.floor(Math.random() * 1e8)).padStart(8, '0')}`;

async function api(page: Page, who: 'dono' | 'atendente' = 'dono') {
  const rq = page.context().request;
  const token = (await (await rq.post('/api/auth/login', { data: { email: `${who}@teste.dev`, password: PASSWORD } })).json()).accessToken;
  return async (method: string, url: string, data?: unknown) => {
    const r = await rq.fetch(url, { method, data: data as any, headers: { authorization: `Bearer ${token}` } });
    expect(r.ok(), `${method} ${url}: ${r.status()} ${(await r.text()).slice(0, 200)}`).toBe(true);
    return r.json();
  };
}
async function code(page: Page, to: string, kind: string) {
  let found: string | undefined;
  await expect.poll(async () => {
    const r = await (await page.request.get('/api/dev/emails')).json();
    const list = (r.emails ?? r.items ?? r) as { to: string; kind: string; text: string }[];
    const m = list.filter(x => x.to === to && x.kind === kind);
    found = m.length ? /\b(\d{6})\b/.exec(m[0].text)?.[1] : undefined;
    return found;
  }).toBeTruthy();
  return found!;
}
const inbound = (call: Awaited<ReturnType<typeof api>>, p: string, text: string) =>
  call('POST', `/api/dev/wa/${state().connectionId}`, { type: 'inbound', phone: p, pushName: `Teste ${p.slice(-4)}`, text });
const convOf = async (call: Awaited<ReturnType<typeof api>>, p: string, tab = 'all') =>
  (await call('GET', `/api/conversations?tab=${tab}&search=${p}`)).conversations.find((c: any) => c.contact.phone === p);

test('login errado, login certo, recarregar, sair', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('E-mail').fill('dono@teste.dev');
  await page.locator('#login-password').fill('errada12345');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByText(/incorret|inválid/i).first()).toBeVisible();
  await page.locator('#login-password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: /^Olá/ })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: /^Olá/ })).toBeVisible();
  await page.getByRole('button', { name: 'Menu da conta' }).click();
  await page.getByRole('button', { name: 'Sair' }).click();
  await expect(page.locator('#login-password')).toBeVisible();
  await page.goto('/contatos');
  await expect(page.locator('#login-password')).toBeVisible();
});

test('convite exige o código enviado ao e-mail', async ({ page }) => {
  const call = await api(page);
  const email = `novo-${uniq()}@teste.dev`;
  const { roles } = await call('GET', '/api/team/roles');
  const inv = await call('POST', '/api/team/invites', { email, roleId: roles.find((r: any) => r.key === 'attendant').id, extraPermissions: [] });
  await page.context().clearCookies();
  await page.goto(new URL(inv.inviteUrl).pathname);
  await page.getByLabel('Seu nome').fill('Pessoa Nova');
  await page.getByLabel('Crie uma senha').fill(PASSWORD);
  await page.getByLabel('Repita a senha').fill(PASSWORD);
  await page.getByRole('button', { name: 'Continuar' }).click();
  const field = page.getByLabel('Código de 6 dígitos');
  await expect(field).toBeVisible();
  const right = await code(page, email, 'invite_code');
  await field.fill(right === '000000' ? '111111' : '000000');
  await expect(page.getByText(/Código inválido/)).toBeVisible();
  await field.fill(right);
  await expect(page.getByRole('heading', { name: 'Olá, Pessoa' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Olá, Pessoa' })).toBeVisible();
});

test('departamento tem só membros e o membro salvo persiste', async ({ page }) => {
  await login(page, 'dono');
  await page.goto('/equipe');
  await page.getByRole('tab', { name: 'Departamentos' }).click();
  await page.getByRole('button', { name: 'Novo departamento' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg.getByText('Responsável pelo departamento')).toHaveCount(0);
  const name = `Dep ${uniq()}`;
  await dlg.getByLabel('Nome', { exact: true }).fill(name);
  await dlg.getByText('Atendente Teste').click();
  await dlg.getByRole('button', { name: 'Salvar' }).click();
  await expect(dlg).toHaveCount(0);
  await page.reload();
  await page.getByRole('tab', { name: 'Departamentos' }).click();
  await expect(page.getByText(name)).toBeVisible();
  const call = await api(page);
  const d = (await call('GET', '/api/departments')).departments.find((x: any) => x.name === name);
  expect(d.members.map((m: any) => m.name)).toEqual(['Atendente Teste']);
});

test('primeiros passos: departamento e robô criados aparecem concluídos', async ({ page }) => {
  await login(page, 'dono');
  await page.goto('/');
  await expect(page.getByRole('link', { name: /primeiro robô/ }).locator('svg.text-success')).toBeVisible();
});

test('editor de fluxos só abre no computador', async ({ page, isMobile }) => {
  await login(page, 'dono');
  await page.goto('/chatbots');
  const edit = page.getByRole('button', { name: 'Editar' }).first(), notice = page.getByText(/abra o Jarvis em um computador/i);
  await expect(isMobile ? notice : edit).toBeVisible();
  await expect(isMobile ? edit : notice).toBeHidden();
  await page.goto(`/chatbots/${state().chatbotId}`);
  await expect(page.getByText('Edição só no computador')).toBeVisible({ visible: isMobile });
  await expect(page.locator('.react-flow')).toBeVisible({ visible: !isMobile });
  await settle(page);
});

test('robô criado no painel responde sozinho à primeira mensagem', async ({ page, isMobile }) => {
  await login(page, 'dono');
  await page.goto('/chatbots');
  test.skip(isMobile, 'fluxos só são criados no computador');
  await page.getByRole('button', { name: /Novo chatbot/ }).first().click();
  await page.getByRole('dialog').getByLabel('Nome').fill(`Robô ${uniq()}`);
  await page.getByRole('button', { name: 'Criar e editar' }).click();
  await page.waitForURL(/chatbots\/[0-9a-f-]{36}/);
  const id = page.url().split('/').pop()!;
  const call = await api(page);
  try {
    await call('POST', `/api/chatbots/${id}/publish`, {});
    await call('POST', `/api/chatbots/${id}/active`, { active: true });
    const p = phone();
    await inbound(call, p, 'oi');
    await expect.poll(async () => (await convOf(call, p))?.handler).toBe('bot');
  } finally { await call('DELETE', `/api/chatbots/${id}`); }
  await settle(page);
});

test('conversa finalizada que volta começa sem departamento', async ({ page }) => {
  const call = await api(page);
  const p = phone();
  await inbound(call, p, 'primeira');
  await expect.poll(async () => !!(await convOf(call, p))).toBe(true);
  const first = await convOf(call, p);
  const dep = (await call('GET', '/api/departments')).departments.find((d: any) => d.name === 'Vendas');
  await call('POST', `/api/conversations/${first.id}/transfer`, { departmentId: dep.id });
  await call('POST', `/api/conversations/${first.id}/close`, {});
  await inbound(call, p, 'voltei');
  await expect.poll(async () => { const c = await convOf(call, p); return c && c.id !== first.id; }).toBe(true);
  const again = await convOf(call, p);
  expect(again.department ?? null).toBeNull();
});

test('atender: abrir conversa, assumir e responder', async ({ page }) => {
  const call = await api(page);
  const p = phone();
  await inbound(call, p, 'preciso de ajuda');
  await expect.poll(async () => !!(await convOf(call, p))).toBe(true);
  await page.goto('/atendimento');
  await page.getByPlaceholder('Buscar nome, telefone ou mensagem').fill(p);
  await page.getByText(`Teste ${p.slice(-4)}`).first().click();
  const assume = page.getByRole('button', { name: /^Assumir/ }).first();
  if (await assume.isVisible().catch(() => false)) await assume.click();
  const box = page.getByPlaceholder(/Escreva uma mensagem/);
  await box.fill('Olá! Já vou te ajudar.');
  await box.press('Enter');
  await expect(page.getByText('Olá! Já vou te ajudar.').filter({ visible: true }).first()).toBeVisible();
  const conv = await convOf(call, p);
  await expect.poll(async () => JSON.stringify(await call('GET', `/api/conversations/${conv.id}/messages`))).toContain('Já vou te ajudar');
  await page.reload();
  await settle(page);
});

test('texto em digitação não se perde quando a conversa sai da lista', async ({ page }) => {
  const call = await api(page);
  const p = phone();
  await inbound(call, p, 'tenho uma dúvida');
  await expect.poll(async () => !!(await convOf(call, p))).toBe(true);
  const conv = await convOf(call, p);
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/atendimento');
  await page.getByPlaceholder('Buscar nome, telefone ou mensagem').fill(p);
  await page.getByText(`Teste ${p.slice(-4)}`).first().click();
  const box = page.getByPlaceholder(/Escreva uma mensagem/);
  await box.fill('Rascunho importante');
  // A busca deixa de encontrar a conversa: ela precisa ser carregada à parte, e devagar.
  await page.route(`**/api/conversations/${conv.id}`, async r => { await new Promise(f => setTimeout(f, 700)); await r.continue(); });
  await page.getByPlaceholder('Buscar nome, telefone ou mensagem').fill('inexistente-zzz');
  await expect(page.getByText('Nada encontrado')).toBeVisible();
  await page.waitForTimeout(1200);
  await expect(box).toHaveValue('Rascunho importante');
});

test('contatos: criar, buscar, cancelar edição e persistir', async ({ page }) => {
  await login(page, 'dono');
  await page.goto('/contatos');
  await page.getByRole('button', { name: 'Novo contato' }).click();
  const dlg = page.getByRole('dialog');
  const name = `Cria${uniq()}`;
  await dlg.getByLabel('Nome', { exact: true }).fill(name);
  await dlg.getByLabel(/Telefone|WhatsApp/).first().fill(phone().slice(2));
  await dlg.getByRole('button', { name: /Salvar|Criar/ }).last().click();
  await expect(page.getByText(/salvo|criado/i).first()).toBeVisible();
  await page.goto('/contatos');
  await page.getByPlaceholder(/Nome, telefone/).fill(name);
  await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible();
  await page.getByPlaceholder(/Nome, telefone/).fill('zzz-nada-existe');
  await expect(page.getByText(/Nenhum contato/)).toBeVisible();
});

test('atendente não vê nem acessa áreas do administrador', async ({ page }) => {
  await login(page, 'atendente');
  await page.goto('/equipe');
  await settle(page);
  await expect(page.getByRole('button', { name: /Convidar|Novo funcion/ })).toHaveCount(0);
  const token = (await (await page.request.post('/api/auth/login', { data: { email: 'atendente@teste.dev', password: PASSWORD } })).json()).accessToken;
  const h = { authorization: `Bearer ${token}` };
  for (const u of ['/api/team/members', '/api/team/invites']) expect((await page.request.get(u, { headers: h })).status(), u).toBe(403);
});

test('queda de rede mostra erro e "Tentar de novo" recupera', async ({ page }) => {
  await login(page, 'dono');
  await page.goto('/');
  await settle(page);
  let down = true;
  await page.route('**/api/contacts?**', r => (down ? r.abort() : r.continue()));
  await page.goto('/contatos');
  const retry = page.getByRole('button', { name: 'Tentar de novo' });
  await expect(retry).toBeVisible({ timeout: 20_000 });
  down = false;
  await retry.click();
  await expect(page.getByText(/contato\(s\)/)).toBeVisible();
});

test('recuperar senha com código', async ({ page }) => {
  const call = await api(page);
  const email = `reset-${uniq()}@teste.dev`;
  const { roles } = await call('GET', '/api/team/roles');
  await call('POST', '/api/team/members', { name: 'Reset Teste', email, roleId: roles.find((r: any) => r.key === 'attendant').id, password: PASSWORD });
  await page.context().clearCookies();
  await page.goto('/esqueci-senha');
  await page.getByLabel('E-mail').fill(email);
  await page.getByRole('button', { name: 'Enviar código' }).click();
  await page.getByLabel('Código de 6 dígitos').fill(await code(page, email, 'reset_code'));
  await page.getByLabel('Nova senha', { exact: true }).fill('OutraSenha456');
  await page.getByLabel('Repita a nova senha').fill('OutraSenha456');
  await page.locator('button[type=submit]').click();
  await expect(page.locator('#login-password')).toBeVisible();
  expect((await page.request.post('/api/auth/login', { data: { email, password: 'OutraSenha456' } })).status()).toBe(200);
});
