// explain_change, recording summaries, install check and flag evaluation (R36).
import { Env, HttpError, ProjectRow, origin, storeFor } from '../env';
import { installSnippet } from '../../shared/snippet';
import { collectPanels, ConsoleRow, NetworkRow } from '../../shared/replay-panels';
import { readSnapshotsPage } from '../replay';

const MEAN = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
function stdev(xs: number[]) { const m = MEAN(xs); const v = MEAN(xs.map(x => (x - m) ** 2)); return Math.sqrt(v); }

function extendFrom(from: string | undefined, interval: string): string {
  const extraDays = interval === 'hour' ? 8 / 24 : interval === 'week' ? 56 : interval === 'month' ? 240 : 28;
  const f = from || '-7d';
  const m = /^-(\d+)([hdwm])$/.exec(f);
  if (!m) return f;
  const n = +m[1]; const u = m[2];
  const days = u === 'h' ? n / 24 : u === 'd' ? n : u === 'w' ? n * 7 : n * 30;
  return `-${Math.ceil(days + extraDays)}d`;
}

const VALUE_ONLY = new Set(['sum', 'avg', 'min', 'max', 'median', 'p90', 'p95', 'p99']);

export async function explainChange(env: Env, project: ProjectRow, body: any) {
  const store = storeFor(env, project.id);
  let query = body.query;
  if (!query && body.insight) {
    const ins = await store.getInsight(String(body.insight));
    if (!ins) throw new HttpError(404, 'not_found', 'No such insight.');
    query = ins.query;
  }
  if (!query || query.kind !== 'TrendsQuery') throw new HttpError(400, 'bad_request', 'explain_change takes a TrendsQuery (or an insight that is one). Funnels are not explained in this version.');
  const interval = query.interval || 'day';
  const seriesIdx = body.series != null ? Number(body.series) : 0;
  const math = query.series?.[seriesIdx]?.math ?? 'total';
  const extended = { ...query, dateRange: { ...(query.dateRange ?? {}), date_from: extendFrom(query.dateRange?.date_from, interval) }, breakdownFilter: undefined };
  const qc = { timezone: project.timezone };
  const res: any = await store.query(extended, qc);
  const series = res.results?.[seriesIdx];
  if (!series) throw new HttpError(400, 'bad_request', 'That series has no result.');
  const labels: string[] = series.labels ?? [];
  const data: number[] = (series.data ?? []).map(Number);
  const step = interval === 'day' ? 7 : 1;
  const baselineN = interval === 'day' ? 4 : 8;
  const points = labels.map((label, i) => {
    const baseIdx = Array.from({ length: baselineN }, (_, k) => i - step * (k + 1)).filter(j => j >= 0);
    const base = baseIdx.map(j => data[j]);
    const ready = base.length === baselineN;
    const mean = ready ? MEAN(base) : 0;
    const sd = ready ? stdev(base) : 0;
    const value = data[i] ?? 0;
    const z = !ready ? 0 : sd === 0 ? (value === mean ? 0 : value > mean ? 99 : -99) : (value - mean) / sd;
    return { label, i, value, baseline: ready ? mean : null, change: ready ? value - mean : null, z, ready };
  }).filter(p => p.ready);
  if (!points.length) throw new HttpError(400, 'bad_request', 'Not enough history for a baseline. Widen the date range.');
  const chosen = body.at ? points.find(p => p.label === body.at || p.label.startsWith(String(body.at))) ?? points[points.length - 1] : points.reduce((a, b) => Math.abs(b.z) > Math.abs(a.z) ? b : a);
  const totalChange = chosen.change ?? 0;
  const dims: string[] = Array.isArray(body.dimensions) && body.dimensions.length ? body.dimensions.map(String).slice(0, 12) : await defaultDims(store, query);
  const valueOnly = VALUE_ONLY.has(math);
  const contributors: any[] = [];
  if (!valueOnly) {
    const runs = await Promise.all(dims.map(async dim => {
      const selected = Array.isArray(extended.series) ? extended.series[seriesIdx] : undefined;
      const q = { ...extended, series: selected ? [selected] : extended.series, breakdownFilter: { breakdown: dim, breakdown_type: dim.startsWith('$') && !['$browser', '$os', '$device_type', '$pathname', '$referring_domain', '$lib', '$lib_version'].includes(dim) ? 'event' : 'event', breakdown_limit: 25 } };
      // Person properties are the ones the definitions list as person. Default the known event ones to event.
      const defs = await store.definitions();
      const person = (defs.properties as any[]).some(p => p.kind === 'person' && p.name === dim) && !(defs.properties as any[]).some(p => p.kind === 'event' && p.name === dim);
      q.breakdownFilter.breakdown_type = person ? 'person' : 'event';
      const r: any = await store.query(q, qc);
      const rows = (r.results ?? []).map((row: any) => {
        const labelsR: string[] = row.labels ?? labels;
        const dataR: number[] = (row.data ?? []).map(Number);
        const at = labelsR.indexOf(chosen.label);
        if (at < 0) return null;
        const base = Array.from({ length: baselineN }, (_, k) => dataR[at - step * (k + 1)]).filter(x => x !== undefined);
        if (base.length < baselineN) return null;
        const mean = MEAN(base);
        const change = dataR[at] - mean;
        const share = totalChange ? change / totalChange : 0;
        return { dimension: dim, value: String(row.breakdown_value ?? row.label ?? ''), change, share };
      }).filter(Boolean);
      return { dim, rows };
    }));
    const ranked = runs.map(r => ({ ...r, explained: r.rows.map((x: any) => Math.abs(x.share)).sort((a: number, b: number) => b - a).slice(0, 3).reduce((a: number, b: number) => a + b, 0) })).sort((a, b) => b.explained - a.explained);
    for (const r of ranked) {
      const top = r.rows.sort((a: any, b: any) => Math.abs(b.share) - Math.abs(a.share)).slice(0, 5);
      for (const row of top) if (contributors.length < 20) contributors.push({ dimension: row.dimension, value: row.value, change: round(row.change), share: round(row.share) });
    }
  }
  contributors.sort((a, b) => Math.abs(b.share) - Math.abs(a.share));
  const problems = await dataProblems(env, project, store, chosen.label, interval);
  if (valueOnly) problems.push({ kind: 'math', detail: `Math "${math}" is explained by the value only; breakdowns are not split.` });
  const topDims = [...new Set(contributors.map(c => c.dimension))].slice(0, 3);
  const next = topDims.map(dim => ({ project_id: project.id, query: { ...query, breakdownFilter: { breakdown: dim, breakdown_type: 'event' } }, at: chosen.label }));
  return {
    at: chosen.label, value: round(chosen.value), baseline: round(chosen.baseline ?? 0), change: round(totalChange),
    change_pct: chosen.baseline ? round(100 * totalChange / chosen.baseline) : null, z: round(chosen.z),
    contributors: contributors.slice(0, 20), data_problems: problems.slice(0, 8), next_queries: next,
  };
}
const round = (n: number) => Math.round(n * 1000) / 1000;

async function defaultDims(store: any, query: any): Promise<string[]> {
  const base = ['$browser', '$os', '$device_type', '$pathname', '$referring_domain', 'utm_source', '$lib', '$lib_version'];
  const defs = await store.definitions();
  const eventProps = (defs.properties as any[]).filter(p => p.kind === 'event' && !p.name.startsWith('$')).slice(0, 4).map((p: any) => p.name);
  const seriesProp = query.series?.[0]?.math_property;
  return [...new Set([...base, ...eventProps, ...(seriesProp ? [seriesProp] : [])])].slice(0, 12);
}
async function dataProblems(env: Env, project: ProjectRow, store: any, at: string, interval: string) {
  const out: { kind: string; detail: string }[] = [];
  const usage = await store.usage(project.id, 40);
  const cap = usage?.caps?.cap_state;
  if (cap && (cap.events || cap.replay)) out.push({ kind: 'cap', detail: `A usage cap was on in ${usage.month}. Counts on capped days are short.` });
  const limits = usage?.caps?.limits;
  if (limits && limits.over_cap === 'sample') out.push({ kind: 'sampling', detail: `Over-cap sampling is ${Math.round((limits.over_cap_sample_rate ?? 0) * 100)}% of people.` });
  if (limits && limits.autocapture_sample_rate != null && limits.autocapture_sample_rate < 1) out.push({ kind: 'sampling', detail: `Autocapture is sampled at ${Math.round(limits.autocapture_sample_rate * 100)}% of sessions.` });
  const first = await store.firstEventAt();
  if (first && at && new Date(first).toISOString().slice(0, 10) > at) out.push({ kind: 'first_seen', detail: 'The project has no events before the first seen day, so the baseline is short.' });
  const defs = await store.definitions();
  const ev = (defs.events as any[])[0];
  if (ev?.first_seen_at && String(ev.first_seen_at).slice(0, 10) >= at) out.push({ kind: 'first_seen', detail: `${ev.name} was first seen on ${String(ev.first_seen_at).slice(0, 10)}.` });
  const needDays = interval === 'day' ? 28 : interval === 'week' ? 56 : 28;
  if (project.retention_days > 0 && project.retention_days < needDays) out.push({ kind: 'retention', detail: `Retention is ${project.retention_days} days, which cuts off part of the baseline.` });
  return out;
}

const CAP = 100 * 1024 * 1024;
export async function recordingPanels(env: Env, project: ProjectRow, session: string) {
  const store = storeFor(env, project.id);
  const rec = await store.getRecording(session);
  if (!rec) throw new HttpError(404, 'not_found', 'No such recording.');
  const logs: ConsoleRow[] = []; const reqs: NetworkRow[] = []; const snaps: any[] = [];
  let cursor: string | null = null; let bytes = 0; let truncated = false;
  do {
    const page = await readSnapshotsPage(env, project.id, session, cursor);
    const kept: any[] = [];
    for (const e of page.snapshots) {
      const n = JSON.stringify(e).length;
      if (bytes + n > CAP) { truncated = true; break; }
      bytes += n; snaps.push(e); kept.push(e);
    }
    collectPanels(kept, logs, reqs);
    cursor = truncated ? null : page.next;
  } while (cursor);
  return { rec, logs, reqs, snaps, truncated, bytes };
}

export async function summarizeRecording(env: Env, project: ProjectRow, session: string, maxItems = 300) {
  const { rec, logs, reqs, snaps, truncated } = await recordingPanels(env, project, session);
  const store = storeFor(env, project.id);
  const inputs: number[] = [];
  const navs: { t: number; href: string }[] = [];
  for (const e of snaps) {
    if (e.type === 3 && [2, 3, 5].includes(e.data?.source)) inputs.push(e.timestamp);
    if (e.type === 4 && e.data?.href) navs.push({ t: e.timestamp, href: e.data.href });
  }
  inputs.sort((a, b) => a - b);
  let active = 0;
  for (let i = 1; i < inputs.length; i++) { const gap = inputs[i] - inputs[i - 1]; if (gap <= 5000) active += gap; }
  const props = JSON.stringify([{ key: '$session_id', value: [session], operator: 'exact', type: 'event' }]);
  const ev: any = await store.query({ kind: 'EventsQuery', limit: 200, properties: JSON.parse(props) }, { timezone: project.timezone });
  const events: any[] = ev.results ?? [];
  const t0 = snaps[0]?.timestamp ?? (rec.start_time ? Date.parse(rec.start_time) : 0);
  const at = (t: number) => Math.max(0, Math.round((t - t0) / 1000));
  type Item = { t: number; kind: string; text: string; error?: boolean };
  const items: Item[] = [];
  for (const n of navs) items.push({ t: n.t, kind: 'navigation', text: n.href });
  for (const e of events) {
    const ts = Date.parse(e.timestamp);
    const p = e.properties ?? {};
    if (e.event === '$pageview') items.push({ t: ts, kind: 'pageview', text: p.$pathname || p.$current_url || '' });
    else if (e.event === '$autocapture') items.push({ t: ts, kind: 'click', text: String(p.$el_text || p.$el_selector || 'element') });
    else if (e.event === '$rageclick') items.push({ t: ts, kind: 'rageclick', text: String(p.$el_text || 'element'), error: true });
    else if (e.event === '$exception') items.push({ t: ts, kind: 'exception', text: `${p.$exception_type || 'Error'}: ${p.$exception_message || ''}`.trim(), error: true });
    else if (!String(e.event).startsWith('$')) items.push({ t: ts, kind: 'event', text: e.event });
  }
  for (const l of logs) if (l.level === 'error' || l.level === 'warn') items.push({ t: l.t, kind: 'console', text: `${l.level}: ${l.text}`, error: l.level === 'error' });
  for (const r of reqs) if (Number(r.status) >= 400) items.push({ t: r.t, kind: 'request', text: `${r.method} ${r.url} failed (${r.status})`, error: true });
  items.sort((a, b) => Number(b.error) - Number(a.error) || a.t - b.t);
  const timeline = items.slice(0, Math.min(300, maxItems)).map(i => ({ at_s: at(i.t), kind: i.kind, text: i.text.slice(0, 500) }));
  const errors = logs.filter(l => l.level === 'error');
  const failed = reqs.filter(r => Number(r.status) >= 400);
  const exceptions = events.filter(e => e.event === '$exception');
  const pages = new Set(events.filter(e => e.event === '$pageview').map(e => e.properties?.$pathname || e.properties?.$current_url)).size || navs.length;
  const dur = Number(rec.recording_duration ?? 0);
  const activeS = Math.round(active / 1000);
  const bits = [`${fmtDur(dur)} long, ${fmtDur(activeS)} active, ${pages} pages.`];
  if (errors.length) bits.push(`${errors.length} console errors.`);
  if (failed[0]) bits.push(`${failed[0].method} ${failed[0].url} failed (${failed[0].status}) at ${fmtDur(at(failed[0].t))}.`);
  const rage = events.find(e => e.event === '$rageclick');
  if (rage) bits.push(`Rage click on "${rage.properties?.$el_text || 'an element'}" at ${fmtDur(at(Date.parse(rage.timestamp)))}.`);
  if (truncated) bits.push('Snapshot pages stopped at 100 MB.');
  const base = origin(env);
  return {
    recording: { id: rec.id ?? session, start_time: rec.start_time, duration_s: dur, person: rec.person ?? null, distinct_id: rec.distinct_id },
    active_s: activeS, pages, timeline, console_errors: errors.slice(0, 20).map(l => ({ at_s: at(l.t), text: l.text.slice(0, 500) })),
    failed_requests: failed.slice(0, 20).map(r => ({ at_s: at(r.t), method: r.method, status: r.status, url: String(r.url).slice(0, 300) })),
    exceptions: exceptions.slice(0, 20).map(e => ({ message: e.properties?.$exception_message, type: e.properties?.$exception_type, issue_id: e.properties?.$exception_issue_id ?? null })),
    links: { recording: `${base}/project/${project.id}/replay/${encodeURIComponent(session)}` },
    summary: bits.join(' '), truncated,
  };
}
const fmtDur = (s: number) => s < 60 ? `${s}s` : `${Math.floor(s / 60)} min ${s % 60} s`;

export async function verifyInstallation(env: Env, project: ProjectRow) {
  const store = storeFor(env, project.id);
  const [stats, defs] = await Promise.all([store.stats(), store.definitions()]);
  const page = (defs.events as any[]).find(e => e.name === '$pageview');
  let pageviews = 0;
  if (page) {
    const r: any = await store.query({ kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'month', dateRange: { date_from: '-30d' }, trendsFilter: { display: 'BoldNumber' } }, { timezone: project.timezone });
    pageviews = Number(r.results?.[0]?.count ?? r.results?.[0]?.aggregated_value ?? 0);
  }
  const warnings: string[] = [];
  if (!stats.last_event_at) warnings.push('No events have arrived yet. Paste the snippet and load a page.');
  if (!page) warnings.push('No $pageview has been seen.');
  return { last_event: stats.last_event_at ? new Date(stats.last_event_at).toISOString() : null, events: stats.events, pageviews_seen: pageviews, warnings };
}

export async function evaluateFlagsFor(project: ProjectRow, env: Env, body: any) {
  const distinct = String(body?.distinct_id ?? '').trim();
  if (!distinct) throw new HttpError(400, 'bad_request', 'distinct_id is required.');
  const overrides = { ...(body.person_properties ?? {}), ...(body.groups ?? {}) };
  // No anonymous distinct id, so this does not write a hash-key override, and nothing records $feature_flag_called.
  const results = await storeFor(env, project.id).evaluateFlags(distinct, overrides);
  return { distinct_id: distinct, flags: results };
}

export function projectSnippet(env: Env, project: ProjectRow) {
  return { snippet: installSnippet(project.api_token, origin(env)), api_host: origin(env) };
}
