import type { Page } from '@playwright/test';
import { layoutIssues, type Issue } from './audit';
import { settle } from './jarvis';

// Clica em cada controle visível de uma tela (e dos menus e janelas que ele abre). Um clique só vale se
// produzir efeito: mudança na página, endereço, requisição, download, aviso do navegador etc.
const SELECTOR = 'button,a[href],[role=tab],[role=switch],[role=menuitem],input[type=checkbox],input[type=radio],summary';
type Step = { sig: string; nth: number };
export type ClickReport = { clicked: number; skipped: string[]; list: string[]; issues: Issue[] };

/** Lista os controles clicáveis; com `target`, devolve o próprio elemento. Linhas repetidas contam como um tipo só. */
function scan([sel, target]: [string, Step | null]): any {
  const top = [...document.querySelectorAll('[role=dialog],dialog[open],.modal-overlay:not([hidden])')].filter(e => (e as any).checkVisibility()).at(-1);
  const seen: Record<string, number> = {}, out: any[] = [];
  let similar: HTMLElement | null = null;   // a linha mudou de texto (hora, contador…)
  for (const e of (top ?? document).querySelectorAll<HTMLElement>(sel)) {
    const r = e.getBoundingClientRect();
    if (!(e as any).checkVisibility({ visibilityProperty: true, opacityProperty: true }) || r.width <= 1 || (e as any).disabled) continue;
    const text = (e.getAttribute('aria-label') || e.innerText || e.title || e.closest('label')?.innerText || e.querySelector('svg')?.getAttribute('class') || '').trim();
    const sig = `${e.tagName}|${text.replace(/\s+/g, ' ').replace(/\d+/g, '#').slice(0, 50)}`;
    const nth = seen[sig] = (seen[sig] ?? -1) + 1;
    if (target) { if (sig === target.sig && nth === target.nth) return e; if (sig.length > 18 && sig.slice(0, 18) === target.sig.slice(0, 18)) similar ??= e; continue; }
    const current = e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-pressed') === 'true' || !!e.getAttribute('aria-current') || /(^| )(on|active|is-active)( |$)/.test(e.className)
      || ((e as HTMLInputElement).type === 'radio' && (e as HTMLInputElement).checked) || (e.tagName === 'A' && (e as HTMLAnchorElement).href.split('#')[0] === location.href.split('#')[0]);
    out.push({ sig, nth, current, nav: !!e.closest('nav'), external: e.tagName === 'A' && new URL((e as HTMLAnchorElement).href).origin !== location.origin });
  }
  return target ? similar : out;
}

async function click(page: Page, s: Step) {
  const el = (await page.evaluateHandle(scan, [SELECTOR, s] as [string, Step | null])).asElement();
  if (!el) return false;
  await el.click({ timeout: 4000 });
  return true;
}

export async function clickEverything(page: Page, open: () => Promise<void>, opts: { depth?: number; max?: number; skipNav?: boolean; done?: Set<string> } = {}): Promise<ClickReport> {
  const { depth = 2, max = 110, skipNav = false, done = new Set<string>() } = opts;
  const rep: ClickReport = { clicked: 0, skipped: [], list: [], issues: [] };
  let fx = 0;
  page.on('request', () => fx++); page.on('download', () => fx++); page.on('filechooser', () => fx++);
  page.context().on('page', p => { fx++; void p.close().catch(() => {}); });
  page.on('dialog', d => { fx++; void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => {}); });
  const queue: Step[][] = [];
  const push = async (path: Step[]) => {
    for (const c of await page.evaluate(scan, [SELECTOR, null] as [string, Step | null])) {
      if (done.has(c.sig) || c.current || c.external || (skipNav && c.nav)) continue;
      done.add(c.sig);
      queue.push([...path, { sig: c.sig, nth: c.nth }]);
    }
  };
  // Tema, pausa e última aba ficam salvos no navegador: cada clique parte do mesmo estado.
  await page.addInitScript(() => { try { localStorage.clear(); } catch { /* about:blank */ } });
  await open();
  const home = new URL(page.url()).pathname;
  await push([]);
  while (queue.length) {
    const path = queue.shift()!, name = path.map(s => s.sig).join(' > ');
    if (rep.clicked >= max) { rep.skipped.push(`limite: ${name}`); continue; }
    await open();
    try {
      let ok = true;
      for (const s of path.slice(0, -1)) { ok = await click(page, s) && ok; await settle(page); }
      const snap = () => page.evaluate(() => `${location.href}|${scrollY}|${document.querySelectorAll('input:checked').length}`).catch(() => 'navegou');
      await page.evaluate(() => {
        (window as any).__m = 0;
        document.addEventListener('invalid', () => { (window as any).__m++; }, true);
        new MutationObserver(m => { (window as any).__m += m.length; }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      });
      const before = await snap(), fx0 = fx;
      if (!ok || !await click(page, path.at(-1)!)) { rep.skipped.push(`sumiu: ${name}`); continue; }
      rep.clicked++; rep.list.push(name);
      await page.waitForTimeout(150);
      await settle(page);
      const m = await page.evaluate(() => (window as any).__m).catch(() => 1);
      if (await snap() === before && m === 0 && fx === fx0) rep.issues.push({ type: 'sem-efeito', where: name, detail: 'o clique não mudou nada' });
      if (new URL(page.url()).pathname !== home) continue;
      rep.issues.push(...(await layoutIssues(page, true)).map(b => ({ ...b, detail: `${b.detail} (após ${name})` })));
      if (path.length < depth) await push(path);
    } catch (err) {
      const m = (err as Error).message;
      rep.issues.push({ type: 'nao-clicou', where: name, detail: `${m.split('\n')[0]} ${/<.*intercepts pointer events/.exec(m)?.[0].slice(0, 150) ?? ''}` });
    }
  }
  return rep;
}
