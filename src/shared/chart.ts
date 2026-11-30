// SVG charts for plots and the SQL/snapshot insight tiles (spec R35). Pure: the same model draws the same bytes.
// Palette, niceMax and number shapes match the web app's charts (app.ts). DOM charts there are left alone.

export const PALETTE = ['#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#0ea5e9', '#ec4899', '#84cc16', '#64748b', '#f97316'];
export const DEFAULT_BRAND = '#1d4ed8';
export function color(i: number, brand = DEFAULT_BRAND) { return i === 0 ? brand : PALETTE[(i - 1) % PALETTE.length]; }
export function niceMax(v: number) { if (v <= 0) return 1; const p = Math.pow(10, Math.floor(Math.log10(v))); const n = v / p; return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p; }

export type YFormat = 'number' | 'percent' | 'duration_s' | 'usd' | 'bytes';
export type ChartType = 'line' | 'area' | 'bar' | 'stacked_bar' | 'hbar' | 'number' | 'funnel' | 'retention' | 'scatter' | 'table';
export type ChartSeries = { name: string; data: number[]; labels?: string[] };
export type ChartModel = {
  type: ChartType;
  title?: string;
  subtitle?: string;
  series?: ChartSeries[];
  columns?: string[];
  rows?: unknown[][];
  steps?: { name: string; count: number }[];
  cohorts?: { label: string; values: number[] }[];
  footer?: { project?: string; range?: string; drawn?: string };
  x?: string;
  y?: string[];
  seriesBy?: string;
  theme?: 'light' | 'dark';
  width?: number;
  height?: number;
  yFormat?: YFormat;
  yLog?: boolean;
  stack?: 'normal' | 'percent';
  annotations?: { x: string; label: string }[];
  brand?: string;
};

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return '–';
  const neg = n < 0; const a = Math.abs(n);
  const rounded = Math.abs(a - Math.round(a)) < 1e-9 ? String(Math.round(a)) : String(Math.round(a * 100) / 100);
  const [w, f] = rounded.split('.');
  return (neg ? '-' : '') + w.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (f ? '.' + f : '');
}
export function fmtValue(n: number, format: YFormat = 'number'): string {
  if (!Number.isFinite(n)) return '–';
  if (format === 'percent') return `${fmtNum(n)}%`;
  if (format === 'usd') return `$${fmtNum(n)}`;
  if (format === 'bytes') { const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = n, i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${fmtNum(Math.round(v * 10) / 10)} ${u[i]}`; }
  if (format === 'duration_s') { const s = Math.abs(n); const body = s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${(s / 3600).toFixed(1)}h` : `${(s / 86400).toFixed(1)}d`; return n < 0 ? `-${body}` : body; }
  return fmtNum(n);
}

const MAX_SERIES = 50;
const MAX_POINTS = 2000;

/** More than 50 series: the rest are summed into "Other". A series over 2,000 points keeps the min and max of each bucket. */
export function limitSeries(series: ChartSeries[]): ChartSeries[] {
  const trimmed = series.map(s => {
    if (s.data.length <= MAX_POINTS) return s;
    const buckets = Math.floor(MAX_POINTS / 2);
    const size = Math.ceil(s.data.length / buckets);
    const data: number[] = []; const labels: string[] = [];
    for (let i = 0; i < s.data.length; i += size) {
      const slice = s.data.slice(i, i + size);
      data.push(Math.min(...slice), Math.max(...slice));
      const lab = s.labels?.[i] ?? '';
      labels.push(lab, s.labels?.[Math.min(s.data.length - 1, i + size - 1)] ?? lab);
    }
    return { ...s, data, labels };
  });
  if (trimmed.length <= MAX_SERIES) return trimmed;
  const keep = trimmed.slice(0, MAX_SERIES - 1);
  const rest = trimmed.slice(MAX_SERIES - 1);
  const n = Math.max(...rest.map(s => s.data.length));
  const data = Array.from({ length: n }, (_, i) => rest.reduce((a, s) => a + (s.data[i] ?? 0), 0));
  return [...keep, { name: 'Other', data, labels: rest[0]?.labels }];
}

function themeOf(m: ChartModel) {
  const dark = m.theme === 'dark';
  return { bg: dark ? '#0f172a' : '#ffffff', fg: dark ? '#e2e8f0' : '#111827', muted: dark ? '#94a3b8' : '#6b7280', grid: dark ? '#334155' : '#e5e7eb', brand: m.brand || DEFAULT_BRAND };
}

function yOf(v: number, max: number, top: number, height: number, log: boolean) {
  if (!log) return top + height * (1 - (max ? v / max : 0));
  const lv = Math.log10(Math.max(v, 1e-9)); const lm = Math.log10(Math.max(max, 1e-9));
  return top + height * (1 - (lm ? lv / lm : 0));
}

function footer(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number) {
  const parts = [m.footer?.project, m.footer?.range, m.footer?.drawn].filter(Boolean);
  if (!parts.length) return '';
  return `<text x="${w / 2}" y="${h - 8}" text-anchor="middle" fill="${t.muted}" font-size="12" font-family="Source Sans 3, sans-serif">${esc(parts.join(' · '))}</text>`;
}

function frame(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, body: string) {
  const title = m.title ? `<text x="16" y="28" fill="${t.fg}" font-size="18" font-weight="700" font-family="Source Sans 3, sans-serif">${esc(m.title)}</text>` : '';
  const sub = m.subtitle ? `<text x="16" y="${m.title ? 48 : 28}" fill="${t.muted}" font-size="13" font-family="Source Sans 3, sans-serif">${esc(m.subtitle)}</text>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img">` +
    `<rect width="${w}" height="${h}" fill="${t.bg}"/>${title}${sub}${body}${footer(m, t, w, h)}</svg>`;
}

function legend(series: ChartSeries[], t: ReturnType<typeof themeOf>, x: number, y: number, brand: string) {
  return series.map((s, i) => `<g transform="translate(${x + (i % 4) * 180},${y + Math.floor(i / 4) * 18})"><rect width="10" height="10" rx="2" fill="${color(i, brand)}"/><text x="16" y="10" fill="${t.fg}" font-size="12" font-family="Source Sans 3, sans-serif">${esc(s.name)}</text></g>`).join('');
}

/** Draw one chart. Width 400-2400 (default 1200), height 300-1600 (default 675). */
export function renderChart(model: ChartModel, options: { width?: number; height?: number; theme?: 'light' | 'dark' } = {}): string {
  const m = { ...model, ...options };
  const w = Math.max(400, Math.min(2400, Math.round(m.width ?? 1200)));
  const h = Math.max(300, Math.min(1600, Math.round(m.height ?? 675)));
  const t = themeOf(m);
  const format = m.yFormat ?? 'number';
  const top = m.title ? (m.subtitle ? 64 : 48) : 24;
  const type = m.type;
  model = m;
  if (type === 'table') return frame(model, t, w, h, tableBody(model, t, w, h, top));
  if (type === 'number') return frame(model, t, w, h, numberBody(model, t, w, h, format));
  if (type === 'funnel') return frame(model, t, w, h, funnelBody(model, t, w, h, top, format));
  if (type === 'retention') return frame(model, t, w, h, retentionBody(model, t, w, h, top));
  if (type === 'hbar') return frame(model, t, w, h, hbarBody(model, t, w, h, top, format));
  return frame(model, t, w, h, xyBody(model, t, w, h, top, format));
}

function numberBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, format: YFormat) {
  const s = limitSeries(m.series ?? []);
  const v = s[0]?.data.reduce((a, b) => a + b, 0) ?? 0;
  return `<text x="${w / 2}" y="${h / 2}" text-anchor="middle" fill="${t.brand}" font-size="72" font-weight="700" font-family="Source Sans 3, sans-serif">${esc(fmtValue(v, format))}</text>` +
    `<text x="${w / 2}" y="${h / 2 + 36}" text-anchor="middle" fill="${t.muted}" font-size="16" font-family="Source Sans 3, sans-serif">${esc(s[0]?.name ?? m.subtitle ?? '')}</text>`;
}

function tableBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, top: number) {
  const cols = m.columns ?? [];
  const rows = (m.rows ?? []).slice(0, 18);
  if (!cols.length) return `<text x="16" y="${top + 20}" fill="${t.muted}" font-size="14" font-family="Source Sans 3, sans-serif">No rows</text>`;
  const cw = (w - 32) / cols.length;
  let y = top + 8;
  const head = cols.map((c, i) => `<text x="${16 + i * cw}" y="${y + 16}" fill="${t.muted}" font-size="12" font-weight="700" font-family="Source Sans 3, sans-serif">${esc(String(c).slice(0, 24))}</text>`).join('');
  y += 28;
  const body = rows.map((r, ri) => {
    const yy = y + ri * 22;
    return `<rect x="12" y="${yy - 14}" width="${w - 24}" height="22" fill="${ri % 2 ? t.grid : 'transparent'}" opacity="0.35"/>` +
      cols.map((_, i) => `<text x="${16 + i * cw}" y="${yy}" fill="${t.fg}" font-size="12" font-family="Source Sans 3, sans-serif">${esc(String((r as unknown[])[i] ?? '').slice(0, 32))}</text>`).join('');
  }).join('');
  return head + body;
}

function funnelBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, top: number, format: YFormat) {
  const steps = m.steps ?? [];
  if (!steps.length) return `<text x="16" y="${top + 20}" fill="${t.muted}" font-family="Source Sans 3, sans-serif" font-size="14">No data</text>`;
  const first = steps[0].count || 0;
  const gap = 8; const bh = Math.max(18, Math.min(48, (h - top - 48) / steps.length - gap));
  return steps.map((st, i) => {
    const pct = first ? st.count / first : 0;
    const y = top + i * (bh + gap);
    const bw = Math.max(4, (w - 220) * pct);
    return `<text x="16" y="${y + bh * 0.7}" fill="${t.fg}" font-size="13" font-family="Source Sans 3, sans-serif">${esc(`${i + 1}. ${st.name}`.slice(0, 28))}</text>` +
      `<rect x="180" y="${y}" width="${bw}" height="${bh}" rx="3" fill="${color(0, t.brand)}"/>` +
      `<text x="${188 + bw}" y="${y + bh * 0.7}" fill="${t.fg}" font-size="13" font-family="Source Sans 3, sans-serif">${esc(fmtValue(st.count, format))} · ${(pct * 100).toFixed(1)}%</text>`;
  }).join('');
}

function retentionBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, top: number) {
  const rows = m.cohorts ?? [];
  if (!rows.length) return `<text x="16" y="${top + 20}" fill="${t.muted}" font-family="Source Sans 3, sans-serif" font-size="14">No data</text>`;
  const cols = Math.max(...rows.map(r => r.values.length));
  const cw = Math.max(28, Math.min(64, (w - 140) / Math.max(cols, 1)));
  const rh = Math.max(16, Math.min(28, (h - top - 40) / (rows.length + 1)));
  let out = `<text x="16" y="${top + 14}" fill="${t.muted}" font-size="11" font-family="Source Sans 3, sans-serif">Cohort</text>`;
  for (let c = 0; c < cols; c++) out += `<text x="${140 + c * cw}" y="${top + 14}" fill="${t.muted}" font-size="11" font-family="Source Sans 3, sans-serif">${c}</text>`;
  rows.forEach((r, i) => {
    const y = top + 24 + i * rh;
    const base = r.values[0] || 0;
    out += `<text x="16" y="${y + 12}" fill="${t.fg}" font-size="11" font-family="Source Sans 3, sans-serif">${esc(r.label.slice(0, 16))}</text>`;
    r.values.forEach((v, c) => {
      const p = base ? v / base : 0;
      const mix = Math.round(p * 80);
      out += `<rect x="${136 + c * cw}" y="${y}" width="${cw - 4}" height="${rh - 4}" fill="${t.brand}" opacity="${(0.08 + mix / 100).toFixed(2)}"/>` +
        `<text x="${138 + c * cw}" y="${y + 12}" fill="${p > 0.55 ? '#fff' : t.fg}" font-size="10" font-family="Source Sans 3, sans-serif">${(p * 100).toFixed(0)}%</text>`;
    });
  });
  return out;
}

function hbarBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, top: number, format: YFormat) {
  const series = limitSeries(m.series ?? []);
  if (!series.length) return `<text x="16" y="${top + 20}" fill="${t.muted}" font-family="Source Sans 3, sans-serif" font-size="14">No data</text>`;
  const vals = series.map(s => s.data.reduce((a, b) => a + b, 0));
  const max = Math.max(1, ...vals);
  const bh = Math.max(14, Math.min(36, (h - top - 40) / series.length - 6));
  return series.map((s, i) => {
    const y = top + i * (bh + 6);
    const bw = Math.max(2, (w - 280) * (vals[i] / max));
    return `<text x="16" y="${y + bh * 0.72}" fill="${t.fg}" font-size="13" font-family="Source Sans 3, sans-serif">${esc(s.name.slice(0, 24))}</text>` +
      `<rect x="180" y="${y}" width="${bw}" height="${bh}" rx="3" fill="${color(i, t.brand)}"/>` +
      `<text x="${188 + bw}" y="${y + bh * 0.72}" fill="${t.fg}" font-size="13" font-family="Source Sans 3, sans-serif">${esc(fmtValue(vals[i], format))}</text>`;
  }).join('');
}

function xyBody(m: ChartModel, t: ReturnType<typeof themeOf>, w: number, h: number, top: number, format: YFormat) {
  let series = limitSeries(m.series ?? []);
  if (!series.length) return `<text x="16" y="${top + 20}" fill="${t.muted}" font-family="Source Sans 3, sans-serif" font-size="14">No data</text>`;
  const L = 64, R = 16, B = 56;
  const plotW = w - L - R; const plotH = h - top - B;
  const labels = series[0].labels ?? series[0].data.map((_, i) => String(i + 1));
  const n = Math.max(labels.length, series[0].data.length, 1);
  if (m.stack === 'percent') {
    series = series.map((s, i) => ({ ...s, data: s.data.map((_, k) => { const tot = series.reduce((a, sr) => a + (sr.data[k] ?? 0), 0); return tot ? 100 * (s.data[k] ?? 0) / tot : 0; }) }));
  }
  const stacked = m.type === 'stacked_bar' || m.stack === 'normal' || m.stack === 'percent';
  let max = 1;
  if (stacked && (m.type === 'stacked_bar' || m.type === 'area' || m.type === 'bar')) {
    const len = Math.max(...series.map(s => s.data.length));
    for (let i = 0; i < len; i++) max = Math.max(max, series.reduce((a, s) => a + Math.max(0, s.data[i] ?? 0), 0));
  } else max = Math.max(1, ...series.flatMap(s => s.data));
  if (m.yLog) max = Math.max(max, 10);
  const nice = m.yLog || m.stack === 'percent' ? max : niceMax(max);
  const xAt = (i: number) => L + (n === 1 ? plotW / 2 : (i * plotW) / (m.type === 'bar' || m.type === 'stacked_bar' ? n : n - 1));
  let out = '';
  for (let k = 0; k <= 4; k++) {
    const v = nice * k / 4; const y = yOf(v, nice, top, plotH, !!m.yLog);
    out += `<line x1="${L}" x2="${w - R}" y1="${y}" y2="${y}" stroke="${t.grid}"/>` +
      `<text x="${L - 8}" y="${y + 4}" text-anchor="end" fill="${t.muted}" font-size="11" font-family="Source Sans 3, sans-serif">${esc(fmtValue(v, m.stack === 'percent' ? 'percent' : format))}</text>`;
  }
  const step = Math.ceil(n / 8);
  labels.forEach((lab, i) => { if (i % step === 0) out += `<text x="${xAt(m.type === 'bar' || m.type === 'stacked_bar' ? i + 0.5 : i)}" y="${h - B + 16}" text-anchor="middle" fill="${t.muted}" font-size="11" font-family="Source Sans 3, sans-serif">${esc(String(lab).slice(0, 12))}</text>`; });
  if (m.type === 'scatter') {
    series.forEach((s, si) => s.data.forEach((v, i) => { out += `<circle cx="${xAt(i)}" cy="${yOf(v, nice, top, plotH, !!m.yLog)}" r="4" fill="${color(si, t.brand)}"/>`; }));
  } else if (m.type === 'bar' && !stacked) {
    const bw = Math.max(2, plotW / n / (series.length + 0.5));
    series.forEach((s, si) => s.data.forEach((v, i) => {
      const x = xAt(i + 0.5) - (bw * series.length) / 2 + si * bw;
      const y = yOf(Math.max(0, v), nice, top, plotH, !!m.yLog);
      out += `<rect x="${x}" y="${y}" width="${bw - 1}" height="${Math.max(0, yOf(0, nice, top, plotH, false) - y)}" fill="${color(si, t.brand)}"/>`;
    }));
  } else if (m.type === 'stacked_bar' || (m.type === 'bar' && stacked)) {
    const bw = Math.max(4, plotW / n * 0.7);
    const len = n;
    for (let i = 0; i < len; i++) {
      let acc = 0;
      series.forEach((s, si) => {
        const v = Math.max(0, s.data[i] ?? 0); const y0 = yOf(acc, nice, top, plotH, false); acc += v; const y1 = yOf(acc, nice, top, plotH, false);
        out += `<rect x="${xAt(i + 0.5) - bw / 2}" y="${y1}" width="${bw}" height="${Math.max(0, y0 - y1)}" fill="${color(si, t.brand)}"/>`;
      });
    }
  } else {
    // line or area. Stacked area accumulates.
    const acc = series[0].data.map(() => 0);
    const base = acc.map(() => 0);
    series.forEach((s, si) => {
      const pts = s.data.map((v, i) => {
        const val = stacked && m.type === 'area' ? (acc[i] += Math.max(0, v)) : v;
        return [xAt(i), yOf(Math.max(0, val), nice, top, plotH, !!m.yLog && !stacked)] as const;
      });
      const line = pts.map(p => p.join(',')).join(' ');
      if (m.type === 'area') {
        const floor = stacked ? pts.map((p, i) => `${p[0]},${yOf(base[i], nice, top, plotH, false)}`).reverse() : [[pts[pts.length - 1][0], yOf(0, nice, top, plotH, false)], [pts[0][0], yOf(0, nice, top, plotH, false)]];
        out += `<polygon points="${line} ${Array.isArray(floor[0]) ? (floor as number[][]).map(p => p.join(',')).join(' ') : ''}" fill="${color(si, t.brand)}" opacity="0.25"/>`;
        if (stacked) pts.forEach((_, i) => { base[i] = acc[i]; });
      }
      out += `<polyline points="${line}" fill="none" stroke="${color(si, t.brand)}" stroke-width="2"/>`;
    });
  }
  for (const a of m.annotations ?? []) {
    const i = labels.findIndex(l => String(l) === String(a.x));
    if (i < 0) continue;
    const x = xAt(m.type === 'bar' || m.type === 'stacked_bar' ? i + 0.5 : i);
    out += `<line x1="${x}" x2="${x}" y1="${top}" y2="${top + plotH}" stroke="${t.brand}" stroke-dasharray="4 3"/>` +
      `<text x="${x + 4}" y="${top + 12}" fill="${t.brand}" font-size="11" font-family="Source Sans 3, sans-serif">${esc(a.label)}</text>`;
  }
  out += legend(series, t, L, h - 36, t.brand);
  return out;
}

const TIME_COL = /date|time|day|timestamp|hour|week|month/i;
const isTime = (name: string, values: unknown[]) => TIME_COL.test(name) || values.slice(0, 5).every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v));
const isNum = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

/** SQL and inline data pick a type from their columns when the caller does not. */
export function inferChartType(columns: string[], rows: unknown[][]): ChartType {
  if (!rows.length) return 'table';
  const nums = numericColumns(columns, rows);
  if (rows.length === 1 && nums.length >= 1 && columns.length <= 2) return 'number';
  const time = columns.findIndex((c, i) => isTime(c, rows.map(r => (r as unknown[])[i])));
  const text = columns.findIndex((c, i) => i !== time && !nums.includes(i));
  if (time >= 0 && nums.length) return 'line';
  if (text >= 0 && nums.length) return 'hbar';
  if (rows.length === 1 && nums.length) return 'number';
  return 'table';
}
function numericColumns(columns: string[], rows: unknown[][]) {
  return columns.map((_, i) => i).filter(i => rows.slice(0, 20).every(r => (r as unknown[])[i] == null || (r as unknown[])[i] === '' || isNum((r as unknown[])[i])));
}

/** Build a chart model from columns and rows plus optional chart settings. */
export function modelFromTable(columns: string[], rows: unknown[][], chart: Partial<ChartModel> = {}): ChartModel {
  const type = chart.type ?? inferChartType(columns, rows);
  const nums = numericColumns(columns, rows);
  const xi = chart.x ? columns.indexOf(chart.x) : columns.findIndex((c, i) => isTime(c, rows.map(r => (r as unknown[])[i])));
  const yCols: string[] = chart.y?.length ? chart.y : nums.map(i => columns[i]);
  const loose = chart as unknown as { series?: unknown };
  const seriesKey = chart.seriesBy ?? (typeof loose.series === 'string' ? loose.series : undefined);
  if (type === 'table' || type === 'number' && rows.length === 1 && yCols.length <= 1) {
    if (type === 'number') {
      const col = columns.indexOf(yCols[0] ?? columns[nums[0] ?? 0]);
      const v = Number((rows[0] as unknown[])[col] ?? 0);
      return { ...chart, type: 'number', series: [{ name: columns[col] ?? 'Value', data: [v] }] };
    }
    return { ...chart, type: 'table', columns, rows };
  }
  if (typeof seriesKey === 'string' && columns.includes(seriesKey)) {
    const si = columns.indexOf(seriesKey);
    const xCol = xi >= 0 ? xi : 0;
    const yCol = columns.indexOf(yCols[0] ?? columns[nums[0]]);
    const groups = new Map<string, Map<string, number>>();
    const order: string[] = [];
    for (const r of rows as unknown[][]) {
      const x = String(r[xCol] ?? ''); const g = String(r[si] ?? '');
      if (!order.includes(x)) order.push(x);
      const m = groups.get(g) ?? new Map(); m.set(x, Number(r[yCol] ?? 0)); groups.set(g, m);
    }
    const series = [...groups].map(([name, m]) => ({ name, data: order.map(x => m.get(x) ?? 0), labels: order }));
    return { ...chart, type, series };
  }
  if (type === 'hbar') {
    const labelCol = columns.findIndex((c, i) => !nums.includes(i));
    const yCol = columns.indexOf(yCols[0] ?? columns[nums[0]]);
    return { ...chart, type, series: (rows as unknown[][]).map(r => ({ name: String(r[labelCol] ?? ''), data: [Number(r[yCol] ?? 0)] })) };
  }
  const xCol = xi >= 0 ? xi : 0;
  const labels = (rows as unknown[][]).map(r => String(r[xCol] ?? ''));
  const series = (yCols.length ? yCols : nums.map(i => columns[i])).filter(c => columns.includes(c)).map(name => {
    const i = columns.indexOf(name);
    return { name, data: (rows as unknown[][]).map(r => Number(r[i] ?? 0)), labels };
  });
  return { ...chart, type, series };
}

const DISPLAY: Record<string, ChartType> = {
  ActionsLineGraph: 'line', ActionsAreaGraph: 'area', ActionsBar: 'bar', ActionsBarValue: 'hbar', ActionsPie: 'hbar', BoldNumber: 'number', ActionsTable: 'table',
};
/** An insight or query result, using its own display when no chart type is given. */
export function modelFromQuery(query: any, result: any, chart: Partial<ChartModel> = {}): ChartModel {
  const kind = query?.kind;
  if (kind === 'FunnelsQuery') {
    const groups: any[][] = Array.isArray(result?.results?.[0]) ? result.results : [result?.results ?? []];
    const steps = (groups[0] ?? []).map((s: any) => ({ name: s.custom_name || s.name || 'Step', count: Number(s.count ?? 0) }));
    const first = steps[0]?.count || 0; const last = steps.at(-1)?.count || 0;
    return { ...chart, type: 'funnel', steps, subtitle: chart.subtitle ?? (first ? `${((100 * last) / first).toFixed(1)}% converted` : undefined) };
  }
  if (kind === 'RetentionQuery') {
    const cohorts = (result?.results ?? []).map((r: any) => ({ label: String(r.cohort_label ?? r.label ?? r.date ?? '').slice(0, 16), values: (r.values ?? []).map((v: any) => Number(v.count ?? 0)) }));
    return { ...chart, type: 'retention', cohorts };
  }
  if (kind === 'SQLChart') return modelFromTable(result?.columns ?? [], result?.results ?? result?.rows ?? [], { ...query.chart, ...chart });
  if (kind === 'StaticChart') return modelFromTable(query.columns ?? [], query.rows ?? [], { ...query.chart, ...chart, type: chart.type ?? query.chart?.type });
  const display = chart.type ? null : (query?.trendsFilter?.display ?? 'ActionsLineGraph');
  const type = chart.type ?? DISPLAY[display as string] ?? 'line';
  const results: any[] = result?.results ?? [];
  const series = results.map(r => ({ name: String(r.breakdown_label ?? r.label ?? 'Series'), data: (r.data ?? [r.aggregated_value ?? r.count ?? 0]).map(Number), labels: r.labels ?? [] }));
  if (type === 'number') return { ...chart, type, series: series.map(s => ({ name: s.name, data: [s.data.reduce((a: number, b: number) => a + b, 0)] })) };
  if (type === 'hbar') return { ...chart, type, series: series.map(s => ({ name: s.name, data: [s.data.reduce((a: number, b: number) => a + b, 0)] })) };
  if (type === 'table') return { ...chart, type: 'table', columns: ['Series', 'Value'], rows: series.map(s => [s.name, s.data.reduce((a: number, b: number) => a + b, 0)]) };
  return { ...chart, type, series };
}

export type SummaryStat = { name: string; total: number; min: number; max: number; last: number };
export function summarizeChart(model: ChartModel): { text: string; stats: SummaryStat[] } {
  const format = model.yFormat ?? 'number';
  if (model.type === 'funnel' && model.steps?.length) {
    const steps = model.steps; const first = steps[0].count || 0;
    const bits = steps.map((s, i) => { const prev = i ? steps[i - 1].count : s.count; const from = i && prev ? `${((100 * s.count) / prev).toFixed(1)}% from previous` : 'start'; return `${i + 1}. ${s.name}: ${fmtValue(s.count, format)} (${from})`; });
    const conv = first ? `${((100 * (steps.at(-1)?.count ?? 0)) / first).toFixed(1)}% converted` : 'no data';
    return { text: `Funnel: ${conv}. ${bits.join('; ')}`, stats: steps.map(s => ({ name: s.name, total: s.count, min: s.count, max: s.count, last: s.count })) };
  }
  if (model.type === 'retention' && model.cohorts?.length) {
    return { text: `Retention: ${model.cohorts.length} cohorts.`, stats: [] };
  }
  const series = limitSeries(model.series ?? []);
  const stats = series.map(s => { const d = s.data.length ? s.data : [0]; return { name: s.name, total: d.reduce((a, b) => a + b, 0), min: Math.min(...d), max: Math.max(...d), last: d[d.length - 1] }; });
  const text = stats.map(s => `${s.name}: total ${fmtValue(s.total, format)}, min ${fmtValue(s.min, format)}, max ${fmtValue(s.max, format)}, last ${fmtValue(s.last, format)}`).join('; ') || 'No data';
  return { text, stats };
}
