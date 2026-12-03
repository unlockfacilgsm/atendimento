// Agrupa os achados: node support/resumo.mjs [prefixo]
import { readdirSync, readFileSync } from 'node:fs';
const dir = new URL('../results/achados/', import.meta.url);
const g = new Map();
for (const f of readdirSync(dir).filter(f => f.startsWith(process.argv[2] ?? ''))) {
  const d = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
  for (const i of d.issues) {
    const k = `${i.type} | ${i.where.replace(/\d+/g, '#').slice(0, 110)}`;
    const e = g.get(k) ?? { n: 0, pages: new Set(), at: new Set(), d: i.detail };
    e.n++; e.pages.add(`${d.who ?? ''}${d.url}`); if (i.at) e.at.add(i.at);
    g.set(k, e);
  }
}
for (const [k, e] of [...g].sort((a, b) => b[1].n - a[1].n)) console.log(`${e.n}x ${k} :: ${e.d.slice(0, 110)} @ ${[...e.at].slice(0, 4)} em ${e.pages.size}: ${[...e.pages].slice(0, 3)}`);
