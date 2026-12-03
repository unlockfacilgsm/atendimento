import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { layoutIssues, monitor, save, type Issue } from '../support/audit';
import { settle } from '../support/jarvis';
import { prepare, SCREENS } from '../support/site';
import { CORE_VIEWPORTS, VIEWPORTS } from '../support/viewports';

for (const s of SCREENS) {
  test(s.name, async ({ page }, info) => {
    const errors = monitor(page);
    await prepare(page, s);
    const found: Issue[] = [];
    const full = info.project.name === 'site';
    for (const [width, height] of full ? VIEWPORTS : CORE_VIEWPORTS) {
      await page.setViewportSize({ width, height });
      await settle(page);
      const at = `${width}x${height}`, bad = await layoutIssues(page);
      found.push(...bad.map(x => ({ ...x, at })));
      if (bad.length) await info.attach(at, { body: await page.screenshot(), contentType: 'image/png' });
      if (full && (width === 390 || width === 1366)) {
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        found.push(...axe.violations.flatMap(v => v.nodes.map(n => ({ type: `acessibilidade:${v.id}`, where: n.html.slice(0, 90), detail: n.any[0]?.data?.contrastRatio ? `${n.any[0].data.contrastRatio} ${n.any[0].data.fgColor} em ${n.any[0].data.bgColor}` : `${v.impact}`, at }))));
        await info.attach(`tela-${at}`, { body: await page.screenshot(), contentType: 'image/png' });
      }
    }
    const all = [...errors, ...found];
    save(info, { url: s.name, issues: all });
    expect(all.map(x => `${x.at ?? ''} ${x.type} ${x.where} ${x.detail}`)).toEqual([]);
  });
}
