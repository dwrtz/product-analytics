// Stored plots: SVG, PNG and CSV in R2, plus save_plot (R35).
import { Env, HttpError, json, nowIso, origin, ProjectRow, storeFor, UserRow } from './env';
import { uuidv7 } from '../shared/ids';
import { modelFromQuery, modelFromTable, renderChart, summarizeChart, ChartModel, ChartType } from '../shared/chart';
import { svgToPng } from './png';
import { deletePrefix } from './replay';

const DISPLAY: Record<string, string> = { line: 'ActionsLineGraph', area: 'ActionsLineGraph', bar: 'ActionsBar', stacked_bar: 'ActionsBar', hbar: 'ActionsBarValue', number: 'BoldNumber', table: 'ActionsTable' };
const key = (pid: number, id: string, file: string) => `plots/${pid}/${id}/${file}`;

export type PlotRecord = {
  id: string; project_id: number; created_at: string; client: string | null; saved: boolean; timezone: string;
  source: any; chart: ChartModel; columns: string[]; rows: unknown[][]; summary: string; range: string;
};

function csvOf(columns: string[], rows: unknown[][]) {
  const cell = (v: unknown) => { const s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [columns.map(cell).join(','), ...rows.map(r => columns.map((_, i) => cell((r as unknown[])[i])).join(','))].join('\n') + '\n';
}

async function putPlot(env: Env, rec: PlotRecord, svg: string, png: Uint8Array) {
  const pid = rec.project_id; const id = rec.id;
  await env.REPLAY.put(key(pid, id, 'plot.json'), JSON.stringify(rec), { httpMetadata: { contentType: 'application/json' } });
  await env.REPLAY.put(key(pid, id, 'chart.svg'), svg, { httpMetadata: { contentType: 'image/svg+xml' } });
  await env.REPLAY.put(key(pid, id, 'chart.png'), png, { httpMetadata: { contentType: 'image/png' } });
  await env.REPLAY.put(key(pid, id, 'data.csv'), csvOf(rec.columns, rec.rows), { httpMetadata: { contentType: 'text/csv; charset=utf-8' } });
}

export async function readPlot(env: Env, pid: number, id: string): Promise<PlotRecord | null> {
  const o = await env.REPLAY.get(key(pid, id, 'plot.json'));
  if (!o) return null;
  return await o.json() as PlotRecord;
}

function urls(env: Env, pid: number, id: string) {
  const base = `${origin(env)}/project/${pid}/plots/${id}`;
  const api = `${origin(env)}/api/projects/${pid}/plots/${id}`;
  return { url: base, png_url: api + '/chart.png', svg_url: api + '/chart.svg', csv_url: api + '/data.csv' };
}

function tableOf(model: ChartModel): { columns: string[]; rows: unknown[][] } {
  if (model.columns && model.rows) return { columns: model.columns, rows: model.rows };
  if (model.steps) return { columns: ['step', 'count'], rows: model.steps.map(s => [s.name, s.count]) };
  if (model.cohorts) {
    const n = Math.max(0, ...model.cohorts.map(c => c.values.length));
    return { columns: ['cohort', ...Array.from({ length: n }, (_, i) => String(i))], rows: model.cohorts.map(c => [c.label, ...c.values]) };
  }
  const series = model.series ?? [];
  const labels = series[0]?.labels ?? series[0]?.data.map((_, i) => String(i + 1)) ?? [];
  if (model.type === 'hbar' || model.type === 'number') return { columns: ['series', 'value'], rows: series.map(s => [s.name, s.data.reduce((a, b) => a + b, 0)]) };
  return { columns: ['x', ...series.map(s => s.name)], rows: labels.map((lab, i) => [lab, ...series.map(s => s.data[i] ?? null)]) };
}

async function modelFor(env: Env, project: ProjectRow, body: any, drawn: string): Promise<{ model: ChartModel; source: any; range: string }> {
  const store = storeFor(env, project.id);
  const chart = body.chart ?? {};
  const src = body.source;
  const one = typeof src === 'string' ? src : src?.insight ? 'insight' : src?.query ? 'query' : src?.sql ? 'sql' : src?.dashboard ? 'dashboard' : src?.data || body.columns ? 'data' : '';
  const footer = (range: string) => ({ project: project.name, range, drawn });
  if (one === 'insight' || (src && src.insight)) {
    const id = String(body.insight ?? src?.insight ?? '');
    const ins = await store.getInsight(id); if (!ins) throw new HttpError(404, 'not_found', 'No such insight.');
    const res = await store.query(ins.query, { timezone: project.timezone });
    const range = ins.query?.dateRange?.date_from ?? '';
    return { model: modelFromQuery(ins.query, res, { ...chart, title: chart.title || ins.name, footer: footer(range) }), source: { insight: ins.short_id, query: ins.query }, range };
  }
  if (one === 'query') {
    const query = body.query ?? src?.query;
    if (!query?.kind) throw new HttpError(400, 'bad_request', 'query is required.');
    const res = await store.query(query, { timezone: project.timezone });
    const range = query.dateRange?.date_from ?? '';
    return { model: modelFromQuery(query, res, { ...chart, footer: footer(range) }), source: { query }, range };
  }
  if (one === 'sql') {
    const sql = String(body.sql ?? body.query ?? src?.sql ?? '');
    if (!sql.trim()) throw new HttpError(400, 'bad_request', 'sql is required.');
    const res: any = await store.sqlQuery(sql, { timezone: project.timezone });
    const model = modelFromTable(res.columns ?? [], res.results ?? [], { ...chart, footer: footer('SQL') });
    return { model, source: { sql, sqlSource: body.sql_source ?? body.source_tier ?? null }, range: 'SQL' };
  }
  if (one === 'dashboard') {
    const id = Number(body.dashboard ?? body.dashboard_id ?? src?.dashboard);
    const d = await store.getDashboard(id); if (!d) throw new HttpError(404, 'not_found', 'No such dashboard.');
    const tiles = d.insights ?? [];
    const svgs: string[] = [];
    const columns = ['tile', 'value']; const rows: unknown[][] = [];
    for (const ins of tiles) {
      if (svgs.length >= 12) break;
      const q = d.date_from && ins.query?.kind !== 'SQLChart' && ins.query?.kind !== 'StaticChart' ? { ...ins.query, dateRange: { date_from: d.date_from } } : ins.query;
      const res = await store.query(q, { timezone: project.timezone }).catch(() => null);
      const m = modelFromQuery(q, res, { title: ins.name, width: 1100, height: 600, footer: footer(d.date_from || ins.query?.dateRange?.date_from || '') });
      svgs.push(renderChart(m));
      const v = (res as any)?.results?.[0]?.aggregated_value ?? (res as any)?.results?.[0]?.count ?? null;
      rows.push([ins.name, v]);
    }
    const width = 2400; const cellH = 640; const height = Math.min(4000, 40 + Math.ceil(svgs.length / 2) * cellH);
    const cells = svgs.map((svg, i) => `<g transform="translate(${(i % 2) * 1180 + 20},${Math.floor(i / 2) * cellH + 20})">${svg.replace(/<\?xml[^>]*>/, '')}</g>`).join('');
    const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="${chart.theme === 'dark' ? '#0f172a' : '#fff'}"/>${cells}</svg>`;
    const model: ChartModel = { type: 'table', title: d.name, columns, rows, footer: footer(d.date_from || ''), width, height, theme: chart.theme };
    (model as any).svg = svg;
    return { model, source: { dashboard: d.id }, range: d.date_from || 'dashboard' };
  }
  if (one === 'data') {
    const columns: string[] = body.columns ?? src?.data?.columns ?? [];
    const rows: unknown[][] = body.rows ?? src?.data?.rows ?? [];
    if (!columns.length) throw new HttpError(400, 'bad_request', 'columns and rows are required.');
    const model = modelFromTable(columns, rows, { ...chart, footer: footer('data') });
    return { model, source: { data: true }, range: 'data' };
  }
  throw new HttpError(400, 'bad_request', 'source must be one of insight, query, sql, dashboard or data.');
}

export async function createPlot(env: Env, project: ProjectRow, body: any, client: string | null, drawn = nowIso().slice(0, 16).replace('T', ' ') + ' UTC') {
  const built = await modelFor(env, project, body, drawn);
  const model = built.model;
  const svg = (model as any).svg ?? renderChart(model);
  delete (model as any).svg;
  const png = await svgToPng(svg, model.width ?? 1200);
  const table = tableOf(model);
  const rows = table.rows.slice(0, 5000);
  const truncated = table.rows.length > 500;
  const summary = summarizeChart(model).text;
  const id = uuidv7();
  const rec: PlotRecord = { id, project_id: project.id, created_at: nowIso(), client, saved: false, timezone: project.timezone, source: built.source, chart: { ...model, footer: model.footer }, columns: table.columns, rows, summary, range: built.range };
  await putPlot(env, rec, svg, png);
  const u = urls(env, project.id, id);
  return { ...u, plot_id: id, chart: { type: model.type, title: model.title ?? null }, data: { columns: table.columns, rows: table.rows.slice(0, 500) }, truncated, summary, svg, png, record: rec };
}

export async function savePlot(env: Env, project: ProjectRow, user: UserRow, plotId: string, body: any) {
  const rec = await readPlot(env, project.id, plotId);
  if (!rec) throw new HttpError(404, 'not_found', 'No such plot.');
  const name = String(body.name ?? rec.chart.title ?? 'Plot').slice(0, 200) || 'Plot';
  const store = storeFor(env, project.id);
  const type = rec.chart.type as ChartType;
  let query: any;
  if (rec.source?.insight || rec.source?.query) {
    query = structuredClone(rec.source.query ?? (await store.getInsight(rec.source.insight))?.query ?? {});
    if (query.kind === 'TrendsQuery' && DISPLAY[type]) { query.trendsFilter = { ...(query.trendsFilter ?? {}), display: DISPLAY[type] }; }
  } else if (rec.source?.sql) {
    query = { kind: 'SQLChart', query: rec.source.sql, source: rec.source.sqlSource ?? null, chart: { type, ...(body.chart ?? {}) } };
  } else {
    const payload = { kind: 'StaticChart', columns: rec.columns, rows: rec.rows, chart: { type }, captured_at: rec.created_at };
    if (JSON.stringify(payload).length > 1_000_000) throw new HttpError(400, 'bad_request', 'Snapshot is over 1 MB.');
    query = payload;
  }
  const insight = await store.saveInsight(null, { name, query }, user.email);
  if (!insight) throw new HttpError(500, 'internal_error', 'The insight was not saved.');
  let dashboard = null;
  if (body.new_dashboard) dashboard = await store.saveDashboard(null, { name: String(body.new_dashboard).slice(0, 200) || 'New dashboard' });
  else if (body.dashboard_id) dashboard = await store.getDashboard(Number(body.dashboard_id));
  if (body.dashboard_id && !dashboard) throw new HttpError(404, 'not_found', 'No such dashboard.');
  if (dashboard && insight) await store.addTile(dashboard.id, insight.id);
  rec.saved = true;
  const svgO = await env.REPLAY.get(key(project.id, plotId, 'chart.svg'));
  const pngO = await env.REPLAY.get(key(project.id, plotId, 'chart.png'));
  if (svgO && pngO) await putPlot(env, rec, await svgO.text(), new Uint8Array(await pngO.arrayBuffer()));
  const base = origin(env);
  return { insight, dashboard, url: `${base}/project/${project.id}/insights/${insight.short_id}`, dashboard_url: dashboard ? `${base}/project/${project.id}/dashboards/${dashboard.id}` : null };
}

export async function listPlots(env: Env, pid: number) {
  const listed = await env.REPLAY.list({ prefix: `plots/${pid}/` });
  const ids = [...new Set(listed.objects.map(o => o.key.split('/')[2]).filter(Boolean))];
  const rows: any[] = [];
  for (const id of ids) {
    const rec = await readPlot(env, pid, id);
    if (rec) rows.push({ id: rec.id, created_at: rec.created_at, title: rec.chart.title ?? rec.summary.slice(0, 80), saved: rec.saved, ...urls(env, pid, id) });
  }
  rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { results: rows.slice(0, 50) };
}

export async function expirePlots(env: Env) {
  const cutoff = Date.now() - 30 * 86400_000;
  let cursor: string | undefined;
  do {
    const page = await env.REPLAY.list({ prefix: 'plots/', cursor, limit: 200 });
    for (const obj of page.objects) {
      if (!obj.key.endsWith('/plot.json')) continue;
      const o = await env.REPLAY.get(obj.key); if (!o) continue;
      let rec: PlotRecord; try { rec = await o.json(); } catch { continue; }
      if (!rec.saved && Date.parse(rec.created_at) < cutoff) await deletePrefix(env, `plots/${rec.project_id}/${rec.id}/`);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function plotsResponse(env: Env, project: ProjectRow, user: UserRow, method: string, sub: string, url: URL, body: any, client: string | null): Promise<Response | null> {
  if (sub === '/plots' && method === 'GET') return json(await listPlots(env, project.id));
  if (sub === '/plots' && method === 'POST') {
    const made = await createPlot(env, project, body, client);
    const { svg, png, record, ...rest } = made;
    return json(rest, 201);
  }
  const m = /^\/plots\/([^/]+)(\/chart\.png|\/chart\.svg|\/data\.csv|\/save)?$/.exec(sub);
  if (!m) return null;
  const id = m[1]; const tail = m[2] ?? '';
  if (tail === '/save' && method === 'POST') return json(await savePlot(env, project, user, id, body));
  if (method !== 'GET') return null;
  if (!tail) { const rec = await readPlot(env, project.id, id); if (!rec) throw new HttpError(404, 'not_found'); return json({ ...rec, rows: rec.rows.slice(0, 500), ...urls(env, project.id, id) }); }
  const file = tail === '/chart.png' ? 'chart.png' : tail === '/chart.svg' ? 'chart.svg' : 'data.csv';
  const o = await env.REPLAY.get(key(project.id, id, file));
  if (!o) throw new HttpError(404, 'not_found');
  const type = file.endsWith('.png') ? 'image/png' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/csv; charset=utf-8';
  return new Response(o.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=3600' } });
}
