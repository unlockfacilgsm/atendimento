import { expect, test } from '@playwright/test';
import { monitor, save } from '../support/audit';
import { clickEverything } from '../support/clicker';
import { label, login, pages, PASSWORD, settle } from '../support/jarvis';

for (const [i, { who, url }] of pages().entries()) {
  for (const [device, size] of [['computador', { width: 1366, height: 768 }], ['celular', { width: 390, height: 844 }]] as const) {
    test(`${device} ${who} ${label(url)}`, async ({ page }, info) => {
      test.setTimeout(15 * 60_000);
      const real = pages()[i].url;
      const errors = monitor(page, [/clipboard/i]);
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write', 'notifications']);
      await page.setViewportSize(size);
      // Os cliques do dono em Equipe alteram usuários: o atendente daqui é criado na hora.
      let email: string | undefined;
      if (who === 'atendente') {
        const rq = page.context().request;
        const { accessToken } = await (await rq.post('/api/auth/login', { data: { email: 'dono@teste.dev', password: PASSWORD } })).json();
        const headers = { authorization: `Bearer ${accessToken}` };
        const { roles } = await (await rq.get('/api/team/roles', { headers })).json();
        email = `clique-${Date.now()}-${info.workerIndex}@teste.dev`;
        const res = await rq.post('/api/team/members', { headers, data: { name: 'Atendente Clique', email, roleId: roles.find((r: any) => r.key === 'attendant').id, password: PASSWORD } });
        expect(res.status(), await res.text()).toBe(201);
        await page.context().clearCookies();
      }
      await login(page, who, email);
      // O menu lateral é igual em todas as telas: só é clicado na inicial.
      const r = await clickEverything(page, async () => {
        await page.goto('about:blank');
        await page.goto(real);
        await settle(page);
        // Um clique anterior pode ter encerrado a sessão (ex.: "Sair").
        if (who !== 'publico' && await page.locator('#login-password, form:has(input[type=password]) button:has-text("Entrar")').count()) {
          await login(page, who, email);
          await page.goto('about:blank');
          await page.goto(real);
          await settle(page);
        }
      }, { skipNav: !['/', '/saas'].includes(real) });
      const issues = [...errors, ...r.issues].map(x => ({ ...x, at: device }));
      save(info, { ...r, who, url: label(url), issues });
      expect(issues.map(x => `${x.type} ${x.where} ${x.detail}`)).toEqual([]);
    });
  }
}
