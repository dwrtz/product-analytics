// Writes tests/fixtures/charts/*.svg from shared/chart.ts so the plot tests compare exact bytes.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const out = 'tests/fixtures/charts';
fs.mkdirSync(out, { recursive: true });
const bundled = await build({
  entryPoints: ['src/shared/chart.ts'],
  bundle: true, format: 'esm', platform: 'node', write: false,
});
const mod = await import('data:text/javascript,' + encodeURIComponent(bundled.outputFiles[0].text));
const footer = { project: 'Shop', range: '-7d', drawn: '2026-01-01 00:00 UTC' };
const base = { title: 'Signups', footer, width: 800, height: 400 };
const models = {
  line: { ...base, type: 'line', series: [{ name: 'Signups', data: [2, 5, 3, 8], labels: ['Mon', 'Tue', 'Wed', 'Thu'] }] },
  area: { ...base, type: 'area', series: [{ name: 'Signups', data: [2, 5, 3, 8], labels: ['Mon', 'Tue', 'Wed', 'Thu'] }] },
  bar: { ...base, type: 'bar', series: [{ name: 'Signups', data: [2, 5, 3], labels: ['Mon', 'Tue', 'Wed'] }] },
  stacked_bar: { ...base, type: 'stacked_bar', stack: 'normal', series: [{ name: 'A', data: [2, 4], labels: ['Mon', 'Tue'] }, { name: 'B', data: [1, 3], labels: ['Mon', 'Tue'] }] },
  hbar: { ...base, type: 'hbar', series: [{ name: 'Chrome', data: [12] }, { name: 'Firefox', data: [4] }] },
  number: { ...base, type: 'number', series: [{ name: 'Signups', data: [42] }] },
  funnel: { ...base, type: 'funnel', steps: [{ name: 'View', count: 100 }, { name: 'Signup', count: 40 }] },
  retention: { ...base, type: 'retention', cohorts: [{ label: 'Mar 1', values: [10, 6, 4] }, { label: 'Mar 2', values: [8, 5, 3] }] },
  scatter: { ...base, type: 'scatter', series: [{ name: 'Signups', data: [1, 4, 2], labels: ['Mon', 'Tue', 'Wed'] }] },
  table: { ...base, type: 'table', columns: ['event', 'count'], rows: [['$pageview', 10], ['signup', 4]] },
};
fs.writeFileSync(path.join(out, 'models.json'), JSON.stringify(models, null, 2));
for (const [name, model] of Object.entries(models)) {
  for (const theme of ['light', 'dark']) {
    fs.writeFileSync(path.join(out, `${name}-${theme}.svg`), mod.renderChart({ ...model, theme }));
  }
}
console.log(`wrote ${Object.keys(models).length * 2} chart fixtures`);
