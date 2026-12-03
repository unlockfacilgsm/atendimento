import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { layoutIssues, monitor, save, type Issue } from '../support/audit';
import { label, login, pages, settle } from '../support/jarvis';
import { CORE_VIEWPORTS, VIEWPORTS } from '../support/viewports';

// As URLs com id mudam a cada execução; os títulos usam ":id".
for (const [i, { who, url }] of pages().entries()) {
  test(`${who} ${label(url)}`, async ({ page }, info) => {
    const real = pages()[i];
    const errors = monitor(page);
    await login(page, who);
    await page.goto(real.url);
    await settle(page);
    const found: Issue[] = [];
    const sizes = info.project.name === 'telas' ? VIEWPORTS : CORE_VIEWPORTS;
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await settle(page);
      const at = `${width}x${height}`;
      const issues = await layoutIssues(page);
      found.push(...issues.map(x => ({ ...x, at })));
      if (issues.length) await info.attach(at, { body: await page.screenshot(), contentType: 'image/png' });
      if (info.project.name === 'telas' && (width === 390 || width === 1366)) {
        const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
        found.push(...axe.violations.flatMap(v => v.nodes.map(n => {
          const d = n.any[0]?.data;
          return { type: `acessibilidade:${v.id}`, where: n.html.replace(/class="[^"]*"/, '').slice(0, 90), detail: d?.contrastRatio ? `${d.contrastRatio} ${d.fgColor} em ${d.bgColor}` : `${v.impact} ${n.target.join(' ')}`, at };
        })));
        await info.attach(`tela-${at}`, { body: await page.screenshot(), contentType: 'image/png' });
      }
    }
    const all = [...errors, ...found];
    save(info, { who, url: label(url), sizes: sizes.length, issues: all });
    expect(all.map(x => `${x.at ?? ''} ${x.type} ${x.where} ${x.detail}`)).toEqual([]);
  });
}
