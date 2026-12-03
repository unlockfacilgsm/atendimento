import { expect, test } from '@playwright/test';
import { monitor, save } from '../support/audit';
import { clickEverything } from '../support/clicker';
import { prepare, SCREENS } from '../support/site';

for (const s of SCREENS) {
  for (const [device, size] of [['computador', { width: 1366, height: 768 }], ['celular', { width: 390, height: 844 }]] as const) {
    test(`${device} ${s.name}`, async ({ page }, info) => {
      test.setTimeout(15 * 60_000);
      const errors = monitor(page);
      await page.setViewportSize(size);
      const r = await clickEverything(page, () => prepare(page, s));
      const issues = [...errors, ...r.issues].map(i => ({ ...i, at: device }));
      save(info, { ...r, url: s.name, issues });
      expect(issues.map(x => `${x.type} ${x.where} ${x.detail}`)).toEqual([]);
    });
  }
}
