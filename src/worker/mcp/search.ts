// search and fetch over saved items, in OpenAI's shape (R33). Ids are kind:project:key.
import { Env, HttpError, origin, ProjectRow, storeFor } from '../env';
import { summarizeRecording } from './analysis';

const KINDS = ['insight', 'dashboard', 'person', 'recording', 'issue', 'flag', 'experiment', 'survey', 'cohort', 'action'] as const;
type Kind = typeof KINDS[number];
const LABEL: Record<Kind, string> = { insight: 'Insight', dashboard: 'Dashboard', person: 'Person', recording: 'Recording', issue: 'Issue', flag: 'Flag', experiment: 'Experiment', survey: 'Survey', cohort: 'Cohort', action: 'Action' };

function page(env: Env, kind: Kind, pid: number, key: string) {
  const path: Record<Kind, string> = {
    insight: `/project/${pid}/insights/${key}`, dashboard: `/project/${pid}/dashboards/${key}`, person: `/project/${pid}/persons/${encodeURIComponent(key)}`,
    recording: `/project/${pid}/replay/${encodeURIComponent(key)}`, issue: `/project/${pid}/errors/${key}`, flag: `/project/${pid}/feature_flags/${key}`,
    experiment: `/project/${pid}/experiments/${key}`, survey: `/project/${pid}/surveys/${key}`, cohort: `/project/${pid}/cohorts/${key}`, action: `/project/${pid}/actions/${key}`,
  };
  return origin(env) + path[kind];
}
const idOf = (kind: Kind, pid: number, key: string) => `${kind}:${pid}:${key}`;
function title(kind: Kind, project: string, name: string) { return `${LABEL[kind]} · ${project} · ${name}`; }

type Hit = { score: number; updated: number; id: string; title: string; url: string };
const rank = (q: string, fields: string[]) => {
  const query = q.trim().toLowerCase(); if (!query) return 0;
  const vals = fields.map(f => f.toLowerCase());
  if (vals.some(v => v === query)) return 3;
  if (vals.some(v => v.startsWith(query))) return 2;
  const words = query.split(/\s+/).filter(Boolean);
  if (words.every(w => vals.some(v => v.includes(w)))) return 1;
  return 0;
};

export async function searchItems(env: Env, projects: ProjectRow[], query: string): Promise<{ results: { id: string; title: string; url: string }[] }> {
  const q = String(query ?? '').trim();
  const hits: Hit[] = [];
  for (const p of projects) {
    const store = storeFor(env, p.id);
    const add = (kind: Kind, key: string, name: string, fields: string[], updated: number, person = false) => {
      const score = person ? personRank(q, fields) : rank(q, fields);
      if (score) hits.push({ score, updated, id: idOf(kind, p.id, key), title: title(kind, p.name, name), url: page(env, kind, p.id, key) });
    };
    const [insights, dashes, flags, experiments, surveys, cohorts, actions, issues, persons, recordings] = await Promise.all([
      store.listInsights(), store.listDashboards(), store.listFlags(false), store.listExperiments(), store.listSurveys(), store.listCohorts(), store.listActions(),
      store.listIssues({ limit: 100 }), store.listPersons(q, null, 50), store.listRecordings({ limit: 50 }),
    ]);
    for (const i of insights as any[]) add('insight', i.short_id, i.name, [i.name, i.description ?? ''], i.updated_at ?? 0);
    for (const d of dashes as any[]) add('dashboard', String(d.id), d.name, [d.name, d.description ?? ''], d.updated_at ?? 0);
    for (const f of flags as any[]) add('flag', String(f.id), f.key, [f.key, f.name ?? ''], f.updated_at ?? 0);
    for (const e of experiments as any[]) add('experiment', String(e.id), e.name, [e.name], e.updated_at ?? 0);
    for (const s of surveys as any[]) add('survey', String(s.id), s.name, [s.name], s.updated_at ?? 0);
    for (const c of cohorts as any[]) add('cohort', String(c.id), c.name, [c.name, c.description ?? ''], c.updated_at ?? 0);
    for (const a of actions as any[]) add('action', String(a.id), a.name, [a.name, a.description ?? ''], a.updated_at ?? 0);
    for (const i of (issues.results ?? issues) as any[]) add('issue', i.id, i.title || i.message || i.type || 'Issue', [i.type, i.message, i.title].filter(Boolean).map(String), Date.parse(i.last_seen ?? i.updated_at ?? 0) || 0);
    for (const person of (persons.results ?? []) as any[]) add('person', person.id, person.name || person.distinct_ids?.[0] || 'Person', [person.name, person.properties?.email, ...(person.distinct_ids ?? [])].filter(Boolean).map(String), person.last_seen_at ?? 0, true);
    for (const r of (recordings.results ?? []) as any[]) {
      const fields = [r.id, r.person?.email, r.person?.name, r.distinct_id].filter(Boolean).map(String);
      const score = personRank(q, fields) || (String(r.id).toLowerCase() === q.toLowerCase() ? 3 : String(r.id).toLowerCase().startsWith(q.toLowerCase()) ? 2 : 0);
      if (score) hits.push({ score, updated: Date.parse(r.start_time ?? 0) || 0, id: idOf('recording', p.id, r.id), title: title('recording', p.name, r.person?.name || r.distinct_id || r.id), url: page(env, 'recording', p.id, r.id) });
    }
  }
  hits.sort((a, b) => b.score - a.score || b.updated - a.updated);
  return { results: hits.slice(0, 20).map(({ id, title, url }) => ({ id, title, url })) };
}
function personRank(q: string, fields: string[]) {
  const query = q.trim().toLowerCase(); if (!query) return 0;
  const vals = fields.map(f => f.toLowerCase());
  if (vals.some(v => v === query)) return 3;
  if (vals.some(v => v.startsWith(query))) return 2;
  return 0;
}

export function parseItemId(id: string): { kind: Kind; projectId: number; key: string } | null {
  const m = /^(insight|dashboard|person|recording|issue|flag|experiment|survey|cohort|action):(\d+):([\s\S]+)$/.exec(id);
  if (!m) return null;
  return { kind: m[1] as Kind, projectId: +m[2], key: m[3] };
}

export async function fetchItem(env: Env, projects: ProjectRow[], id: string) {
  const parsed = parseItemId(id);
  if (!parsed) throw new HttpError(400, 'bad_request', 'id must be kind:project:key from search.');
  const project = projects.find(p => p.id === parsed.projectId);
  if (!project) throw new HttpError(404, 'not_found', 'No such item.');
  const store = storeFor(env, project.id);
  const meta = (kind: Kind, created: unknown, updated: unknown) => ({ kind, project_id: project.id, created_at: created ?? null, updated_at: updated ?? null });
  const head = (kind: Kind, name: string) => title(kind, project.name, name);
  if (parsed.kind === 'insight') {
    const i = await store.getInsight(parsed.key); if (!i) throw new HttpError(404, 'not_found', 'No such insight.');
    const res: any = await store.query(i.query, { timezone: project.timezone }).catch(() => null);
    const table = res?.results ? tableOf(res) : res?.columns ? sqlTable(res) : '';
    return pack(env, parsed, head('insight', i.name), `Query: ${words(i.query)}\n${table}`, page(env, 'insight', project.id, i.short_id), meta('insight', i.created_at, i.updated_at));
  }
  if (parsed.kind === 'dashboard') {
    const d = await store.getDashboard(+parsed.key); if (!d) throw new HttpError(404, 'not_found', 'No such dashboard.');
    const lines: string[] = [];
    for (const ins of d.insights ?? []) {
      const q = d.date_from && ins.query?.kind !== 'SQLChart' && ins.query?.kind !== 'StaticChart' ? { ...ins.query, dateRange: { date_from: d.date_from } } : ins.query;
      const res: any = await store.query(q, { timezone: project.timezone }).catch(() => null);
      const headline = res?.results?.[0]?.aggregated_value ?? res?.results?.[0]?.count ?? res?.results?.[0]?.data?.reduce?.((a: number, b: number) => a + b, 0);
      lines.push(`- ${ins.name}: ${headline ?? 'n/a'}`);
    }
    return pack(env, parsed, head('dashboard', d.name), lines.join('\n') || 'Empty dashboard.', page(env, 'dashboard', project.id, String(d.id)), meta('dashboard', d.created_at, d.updated_at));
  }
  if (parsed.kind === 'person') {
    const person = await store.getPerson(parsed.key); if (!person) throw new HttpError(404, 'not_found', 'No such person.');
    const ev: any = await store.query({ kind: 'EventsQuery', personId: person.id, limit: 20 }, { timezone: project.timezone });
    const lines = (ev.results ?? []).map((e: any) => `${e.timestamp} ${e.event}`).join('\n');
    const text = `Properties: ${JSON.stringify(person.properties)}\nFirst seen: ${person.created_at}\nLast seen: ${person.last_seen_at}\nLast 20 events:\n${lines}`;
    return pack(env, parsed, head('person', person.name || person.distinct_ids?.[0] || 'Person'), text, page(env, 'person', project.id, person.id), meta('person', person.created_at, person.last_seen_at));
  }
  if (parsed.kind === 'recording') {
    const sum = await summarizeRecording(env, project, parsed.key, 80);
    const text = `${sum.summary}\n` + sum.timeline.map(t => `${t.at_s}s ${t.kind}: ${t.text}`).join('\n');
    return pack(env, parsed, head('recording', sum.recording.person?.name || sum.recording.distinct_id || parsed.key), text, page(env, 'recording', project.id, parsed.key), meta('recording', sum.recording.start_time, sum.recording.start_time));
  }
  if (parsed.kind === 'issue') {
    const issue = await store.getIssue(parsed.key); if (!issue) throw new HttpError(404, 'not_found', 'No such issue.');
    const text = `${issue.message || ''}\nFirst seen: ${issue.first_seen}\nLast seen: ${issue.last_seen}\nCount: ${issue.occurrences}\n${issue.top_frame ?? ''}`;
    return pack(env, parsed, head('issue', issue.message || 'Issue'), text, page(env, 'issue', project.id, parsed.key), meta('issue', issue.first_seen, issue.last_seen));
  }
  if (parsed.kind === 'flag') {
    const f = await store.getFlag(+parsed.key); if (!f) throw new HttpError(404, 'not_found', 'No such flag.');
    return pack(env, parsed, head('flag', f.key), `Key: ${f.key}\nName: ${f.name}\nActive: ${f.active}\n${JSON.stringify(f.filters ?? {})}`, page(env, 'flag', project.id, String(f.id)), meta('flag', f.created_at, f.updated_at));
  }
  if (parsed.kind === 'experiment') {
    const e = await store.getExperiment(+parsed.key); if (!e) throw new HttpError(404, 'not_found', 'No such experiment.');
    const results = await store.experimentResults(+parsed.key);
    return pack(env, parsed, head('experiment', e.name), `Status: ${e.status}\nFlag: ${e.feature_flag_key}\n${JSON.stringify(results)}`, page(env, 'experiment', project.id, String(e.id)), meta('experiment', e.created_at, e.updated_at));
  }
  if (parsed.kind === 'survey') {
    const s = await store.getSurvey(parsed.key); if (!s) throw new HttpError(404, 'not_found', 'No such survey.');
    return pack(env, parsed, head('survey', s.name), `Status: ${s.status}\n${JSON.stringify(s.questions ?? s)}`, page(env, 'survey', project.id, String(s.id)), meta('survey', s.created_at, s.updated_at));
  }
  if (parsed.kind === 'cohort') {
    const c = await store.getCohort(+parsed.key); if (!c) throw new HttpError(404, 'not_found', 'No such cohort.');
    return pack(env, parsed, head('cohort', c.name), `${c.is_static ? 'Static' : 'Dynamic'} cohort. ${c.count ?? ''} persons.\n${JSON.stringify(c.filters ?? {})}`, page(env, 'cohort', project.id, String(c.id)), meta('cohort', c.created_at, c.updated_at));
  }
  const a = await store.getAction(+parsed.key); if (!a) throw new HttpError(404, 'not_found', 'No such action.');
  return pack(env, parsed, head('action', a.name), JSON.stringify(a.steps ?? a), page(env, 'action', project.id, String(a.id)), meta('action', a.created_at, a.updated_at));
}
function pack(env: Env, parsed: { kind: Kind; projectId: number; key: string }, titleText: string, text: string, url: string, metadata: unknown) {
  return { id: idOf(parsed.kind, parsed.projectId, parsed.key), title: titleText, text: text.slice(0, 8000), url, metadata };
}
function words(q: any): string {
  if (!q) return '';
  if (q.kind === 'TrendsQuery') return `Trend of ${(q.series ?? []).map((s: any) => `${s.math || 'total'} ${s.event || s.name || 'events'}`).join(', ')} by ${q.interval || 'day'}`;
  if (q.kind === 'FunnelsQuery') return `Funnel: ${(q.series ?? []).map((s: any) => s.event || s.name).join(' → ')}`;
  if (q.kind === 'RetentionQuery') return `Retention of ${q.retentionFilter?.targetEntity?.id ?? 'event'}`;
  if (q.kind === 'SQLChart' || q.kind === 'SQLQuery') return String(q.query ?? '').slice(0, 500);
  return q.kind || 'query';
}
function tableOf(res: any): string {
  const rows = (res.results ?? []).slice(0, 50);
  if (!rows.length) return 'No rows.';
  if (rows[0]?.data) return rows.map((r: any) => `${r.label}: ${(r.data ?? []).slice(-14).join(', ')}`).join('\n');
  return rows.slice(0, 50).map((r: any) => JSON.stringify(r)).join('\n');
}
function sqlTable(res: any): string {
  const cols: string[] = res.columns ?? [];
  const rows: unknown[][] = (res.results ?? res.rows ?? []).slice(0, 50);
  return [cols.join(' | '), ...rows.map(r => r.map(c => String(c ?? '')).join(' | '))].join('\n');
}
