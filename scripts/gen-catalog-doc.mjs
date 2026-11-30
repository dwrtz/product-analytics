// Regenerates the operation list in spec/design.md from src/worker/mcp/catalog.ts.
// The tuples are the source of truth; this script only prints them.
import fs from 'node:fs';

const src = fs.readFileSync('src/worker/mcp/catalog.ts', 'utf8');
const start = src.indexOf('const ROWS: Row[] = [');
const end = src.indexOf('];', start);
const body = src.slice(start, end);
const rows = [...body.matchAll(/\['([^']+)', '([^']+)', '([^']+)', '([^']+)', '([^']*)', '([^']*)'(?:, (\d))?\]/g)]
  .map(m => ({ name: m[1], cls: m[2], method: m[3], path: m[4], screen: m[5], action: m[6], heavy: m[7] === '1' }));
if (rows.length !== 111) { console.error(`expected 111 operations, found ${rows.length}`); process.exit(1); }
const lines = [
  '<!-- catalog:generated:start -->',
  '',
  'Generated from `src/worker/mcp/catalog.ts`. Do not edit by hand; run `node scripts/gen-catalog-doc.mjs`.',
  '',
  '| Operation | Class | Method | Path |',
  '|---|---|---|---|',
  ...rows.map(r => `| \`${r.name}\` | ${r.cls}${r.heavy ? ', heavy' : ''} | ${r.method} | \`${r.path}\` |`),
  '',
  '<!-- catalog:generated:end -->',
];
const block = lines.join('\n');
const design = fs.readFileSync('spec/design.md', 'utf8');
const a = design.indexOf('<!-- catalog:generated:start -->');
const b = design.indexOf('<!-- catalog:generated:end -->');
let next;
if (a >= 0 && b > a) next = design.slice(0, a) + block + design.slice(b + '<!-- catalog:generated:end -->'.length);
else {
  const at = design.indexOf('That is 101 parity operations');
  if (at < 0) { console.error('catalog anchor missing'); process.exit(1); }
  const lineEnd = design.indexOf('\n', at);
  next = design.slice(0, lineEnd + 1) + '\n' + block + '\n' + design.slice(lineEnd + 1);
}
fs.writeFileSync('spec/design.md', next);
console.log(`catalog doc: ${rows.length} operations`);
