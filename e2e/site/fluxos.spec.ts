import { expect, test } from '@playwright/test';
import { monitor } from '../support/audit';
import { prepare, SCREENS } from '../support/site';

// Compra, login e Central com respostas simuladas: nenhum pagamento, mensagem ou dado real.
test('compra até o PIX e entrega', async ({ page }) => {
  const errors = monitor(page);
  await prepare(page, { name: 'checkout', url: '/checkout?plano=unlocktool-1m' });
  await page.locator('#name').fill('Cliente Teste');
  await page.locator('#phone').fill('11900000000');
  await page.locator('#email').fill('email-errado');
  await page.locator('#pay-button').click();
  await expect(page.locator('#pix-panel')).toBeHidden();
  await page.locator('#email').fill('cliente@exemplo.test');
  await page.locator('#accept').check();
  let status = 'pending';
  await page.route('**/api/orders/tok', r => r.fulfill({ json: status === 'pending' ? { status } : { status, amount: 30, delivery: { orderCode: 'UF-1', productName: 'Unlock Tool', planName: '1 mês', credentials: 'login: teste' } } }));
  await page.locator('#pay-button').click();
  await expect(page.locator('#pix-copy')).toHaveValue('000201-PIX-FICTICIO');
  status = 'delivered';
  await expect(page.locator('#delivery-content')).toContainText('login: teste', { timeout: 20_000 });
  expect(errors).toEqual([]);
});

test('conta exige login', async ({ page }) => {
  await prepare(page, { name: 'conta', url: '/conta' });
  await expect(page).toHaveURL(/login/);
});

test('Central abre conversa e envia resposta', async ({ page }) => {
  const sent: string[] = [];
  page.on('request', r => { if (/conversations\/\d+\/send/.test(r.url())) sent.push(r.postData() ?? ''); });
  await prepare(page, { name: 'central', url: '/atendimento', staff: true });
  await page.getByText('Cliente 1', { exact: true }).first().click();
  const box = page.locator('#ib-inbox textarea').first();
  await box.fill('Resposta de teste');
  await box.press('Enter');
  await expect.poll(() => sent.join()).toContain('Resposta de teste');
});

for (const [device, width] of [['celular', 390], ['computador', 1366]] as const) {
  test(`fluxo do robô da Central no ${device}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await prepare(page, SCREENS.find(s => s.name === 'central kb')!);
    await expect(page.getByText('Edição só no computador')).toBeVisible({ visible: width < 768 });
    await expect(page.locator('#fx-stage')).toBeVisible({ visible: width >= 768 });
  });
}
