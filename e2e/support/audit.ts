import type { Page, TestInfo } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export type Issue = { type: string; where: string; detail: string; at?: string };

/** Procura defeitos visuais no estado atual da página.
 * `overlays`: há menu ou janela recém-aberta; ficar por baixo dela é o esperado. */
export async function layoutIssues(page: Page, overlays = false): Promise<Issue[]> {
  return page.evaluate(overlays => {
    const out: { type: string; where: string; detail: string }[] = [];
    const W = document.documentElement.clientWidth, H = window.innerHeight;
    const name = (e: Element) => `<${e.tagName.toLowerCase()}> ${(e.getAttribute('aria-label') || (e as HTMLElement).innerText || e.getAttribute('placeholder') || e.id || String(e.className)).trim().replace(/\s+/g, ' ').slice(0, 60)}`;
    const add = (type: string, e: Element, detail: string) => { if (out.length < 60) out.push({ type, where: name(e), detail }); };
    const visible = (e: Element) => (e as any).checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) ?? true;
    const ancestors = (e: Element) => { const a: Element[] = []; for (let p = e.parentElement; p; p = p.parentElement) a.push(p); return a; };
    const scrollsX = (e: Element) => /(auto|scroll)/.test(getComputedStyle(e).overflowX);
    const scrollsY = (e: Element) => /(auto|scroll)/.test(getComputedStyle(e).overflowY);

    const doc = document.scrollingElement!;
    if (doc.scrollWidth > W + 1) {
      const wide = [...document.body.querySelectorAll('*')].find(e => visible(e) && e.getBoundingClientRect().right > W + 1 && !ancestors(e).some(a => a !== document.body && a !== document.documentElement && getComputedStyle(a).overflowX !== 'visible'));
      add('rolagem-horizontal', wide ?? document.body, `${doc.scrollWidth}px em tela de ${W}px`);
    }
    for (const d of document.querySelectorAll('[role=dialog],dialog[open]')) {
      if (!visible(d)) continue;
      const r = d.getBoundingClientRect();
      if (r.left < -1 || r.right > W + 1 || ((r.top < -1 || r.bottom > H + 1) && !ancestors(d).some(scrollsY))) add('modal-fora-da-tela', d, `${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    const controls = [...document.querySelectorAll('button,a[href],input:not([type=hidden]),select,textarea,[role=button],[role=tab],[role=switch]')];
    const pannable = '.react-flow__viewport,#fx-canvas';   // área que se arrasta
    for (const e of controls) {
      if (e.closest(pannable)) continue;
      if (!visible(e) || (e as HTMLButtonElement).disabled) continue;
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const anc = ancestors(e);
      const fixed = getComputedStyle(e).position === 'fixed' || anc.some(a => getComputedStyle(a).position === 'fixed');
      if ((r.right > W + 1 || r.left < -1) && !anc.some(scrollsX)) add('controle-fora-da-tela', e, `x ${Math.round(r.left)} a ${Math.round(r.right)} de ${W}`);
      if (fixed && (r.bottom > H + 1 || r.top < -1) && !anc.some(scrollsY)) add('controle-fora-da-tela', e, `y ${Math.round(r.top)} a ${Math.round(r.bottom)} de ${H}`);
      for (const a of anc) {
        const s = getComputedStyle(a), b = a.getBoundingClientRect();
        if (scrollsX(a)) break;   // dá para rolar até ele
        if (s.overflowX === 'hidden' && b.width > 4 && (r.left >= b.right - 2 || r.right <= b.left + 2)) { add('controle-cortado', e, 'escondido pelo contêiner'); break; }
      }
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const reachable = anc.every(a => { if (!scrollsX(a) && !scrollsY(a)) return true; const b = a.getBoundingClientRect(); return cx > b.left && cx < b.right && cy > b.top && cy < b.bottom; });
      if (!overlays && reachable && cx > 0 && cx < W && cy > 0 && cy < H && !document.querySelector('[role=dialog],dialog[open]') && getComputedStyle(e).pointerEvents !== 'none') {
        const hit = document.elementFromPoint(cx, cy);
        const label = e.closest('label');
        if (hit && !e.contains(hit) && !hit.contains(e) && !(label && label.contains(hit))) add('controle-coberto', e, `por ${name(hit)}`);
      }
      const inline = e.tagName === 'A' && getComputedStyle(e).display === 'inline';
      if (W < 800 && !inline && (r.width < 24 || r.height < 24) && !e.closest('label')) add('toque-pequeno', e, `${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    for (const e of document.querySelectorAll('h1,h2,h3,h4,p,span,button,a,label,td,th,li,strong')) {
      if (!visible(e) || !e.childNodes.length || ![...e.childNodes].some(n => n.nodeType === 3 && n.textContent!.trim())) continue;
      const s = getComputedStyle(e), h = e as HTMLElement;
      if (s.overflowX === 'hidden' && s.textOverflow !== 'ellipsis' && h.scrollWidth > h.clientWidth + 2 && h.clientWidth > 4) add('texto-cortado', e, `${h.scrollWidth}px em ${h.clientWidth}px`);
      if (![...e.children].some(c => getComputedStyle(c).position === 'absolute') && s.overflowX === 'visible' && s.display !== 'inline' && h.scrollWidth > h.clientWidth + 4 && h.clientWidth > 0 && !ancestors(e).some(scrollsX)) add('texto-vazando', e, `${h.scrollWidth}px em ${h.clientWidth}px`);
    }
    return out;
  }, overlays);
}

/** Coleta erros de console, exceções, 5xx e falhas de carregamento. */
export function monitor(page: Page, ignore: RegExp[] = []) {
  const issues: Issue[] = [];
  const add = (type: string, detail: string) => {
    if (!ignore.some(r => r.test(detail))) issues.push({ type, where: page.url(), detail: detail.slice(0, 300) });
  };
  // O WebKit relata como exceção as requisições canceladas ao recarregar ou sair da página.
  page.on('pageerror', e => { if (!/due to access control checks/.test(e.message)) add('excecao', e.message); });
  page.on('console', m => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) add('console', m.text()); });
  page.on('response', r => { if (r.status() >= 500) add('http-5xx', `${r.status()} ${r.request().method()} ${r.url()}`); });
  page.on('requestfailed', r => { const f = r.failure()?.errorText ?? ''; if (!/ABORTED|cancelled|aborted/i.test(f)) add('falha-rede', `${f} ${r.url()}`); });
  return issues;
}

export function save(info: TestInfo, data: unknown) {
  const dir = path.resolve(info.config.rootDir, '../results/achados');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${info.project.name}-${info.titlePath.slice(1).join('-').replace(/[^\p{L}\d]+/gu, '_')}.json`), JSON.stringify(data, null, 1));
}
