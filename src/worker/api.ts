// Owner API under /api (spec R7-R12). Session cookie or personal API key.
import { Env, HttpError, json, nowIso, origin, ProjectRow, storeFor, publicDemo, UserRow } from './env';
import { authenticate, createPersonalKey, login, logout, signup, signupOpen } from './auth';
import { randomToken } from '../shared/ids';
import { forgetToken } from './projects';
import { QueryError } from './query';
import { chunkPrefix, deletePrefix, readSnapshots, readSnapshotsPage, cleanReplayConfig, ReplayConfigError } from './replay';
import { handleLocalEvaluation } from './sdk';
import { coldEnabled, runColdSql, runColdTrends } from './cold';
import { cleanLimits, limitsOf, capStateOf, LimitsError, NEW_PROJECT_LIMITS, NEW_PROJECT_REPLAY_SAMPLE_RATE } from './usage';
import { validateMap } from '../shared/sourcemap';
import { refOf } from './errors';
import { uuidv7 } from '../shared/ids';
import { authorizeRequest, decide, grantAudit, listGrants, revokeGrant } from './oauth';
import { plotsResponse } from './plots';
import { evaluateFlagsFor, projectSnippet, recordingPanels, summarizeRecording, verifyInstallation, explainChange } from './mcp/analysis';
import { fetchItem, searchItems } from './mcp/search';
import { promptText } from './mcp/prompts';

const readJson = async (req: Request) => { try { return await req.json() as any; } catch { throw new HttpError(400, 'bad_request', 'Body must be JSON.'); } };
export type RouteDef = { methods: string; path: string };
/** Every route ownerApi answers, plus the public routes handleApi answers before it. ownerApi dispatches on OWNER_ROUTES. */
export const PUBLIC_ROUTES: RouteDef[] = [
  { methods: 'GET', path: '/api/config' }, { methods: 'POST', path: '/api/signup' }, { methods: 'POST', path: '/api/login' }, { methods: 'POST', path: '/api/logout' },
  { methods: 'GET', path: '/api/me' }, { methods: 'GET', path: '/api/users' },
  { methods: 'GET', path: '/api/oauth/request' }, { methods: 'POST', path: '/api/oauth/decide' }, { methods: 'GET', path: '/api/oauth/grants' },
  { methods: 'DELETE', path: '/api/oauth/grants/:id' }, { methods: 'GET', path: '/api/oauth/grants/:id/audit' },
];
export const OWNER_ROUTES: RouteDef[] = [
  { methods: 'GET,POST', path: '/api/personal_api_keys' }, { methods: 'DELETE', path: '/api/personal_api_keys/:id' },
  { methods: 'GET,POST', path: '/api/projects' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id' },
  { methods: 'POST', path: '/api/projects/:id/reset_token' }, { methods: 'POST', path: '/api/projects/:id/query' }, { methods: 'POST', path: '/api/projects/:id/sql' },
  { methods: 'GET', path: '/api/projects/:id/heatmaps' }, { methods: 'GET', path: '/api/projects/:id/heatmaps/urls' }, { methods: 'GET', path: '/api/projects/:id/scroll_depth' },
  { methods: 'GET,POST', path: '/api/projects/:id/feature_flags/local_evaluation' },
  { methods: 'GET', path: '/api/projects/:id/events' }, { methods: 'GET', path: '/api/projects/:id/definitions' }, { methods: 'GET', path: '/api/projects/:id/property_values' }, { methods: 'GET', path: '/api/projects/:id/stats' },
  { methods: 'GET', path: '/api/projects/:id/persons' }, { methods: 'GET,DELETE', path: '/api/projects/:id/persons/:uuid' },
  { methods: 'GET,POST', path: '/api/projects/:id/insights' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/insights/:short_id' },
  { methods: 'GET,POST', path: '/api/projects/:id/dashboards' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/dashboards/:id' },
  { methods: 'POST', path: '/api/projects/:id/dashboards/:id/tiles' }, { methods: 'DELETE', path: '/api/projects/:id/dashboards/:id/tiles/:insight_id' },
  { methods: 'GET,POST', path: '/api/projects/:id/actions' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/actions/:id' },
  { methods: 'GET,POST', path: '/api/projects/:id/cohorts' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/cohorts/:id' },
  { methods: 'POST', path: '/api/projects/:id/cohorts/:id/calculate' }, { methods: 'GET,POST', path: '/api/projects/:id/cohorts/:id/persons' }, { methods: 'DELETE', path: '/api/projects/:id/cohorts/:id/persons/:uuid' },
  { methods: 'GET,POST', path: '/api/projects/:id/feature_flags' }, { methods: 'POST', path: '/api/projects/:id/feature_flags/evaluate' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/feature_flags/:id' },
  { methods: 'GET,POST', path: '/api/projects/:id/experiments' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/experiments/:id' }, { methods: 'GET', path: '/api/projects/:id/experiments/:id/results' },
  { methods: 'GET,POST', path: '/api/projects/:id/surveys' }, { methods: 'GET,PATCH,DELETE', path: '/api/projects/:id/surveys/:id' }, { methods: 'GET', path: '/api/projects/:id/surveys/:id/results' },
  { methods: 'GET', path: '/api/projects/:id/usage' }, { methods: 'GET', path: '/api/projects/:id/alerts' }, { methods: 'POST', path: '/api/projects/:id/alerts/read' }, { methods: 'POST', path: '/api/projects/:id/alerts/test' },
  { methods: 'GET', path: '/api/projects/:id/error_issues' }, { methods: 'GET', path: '/api/projects/:id/error_issues/releases' }, { methods: 'GET,PATCH', path: '/api/projects/:id/error_issues/:id' },
  { methods: 'POST', path: '/api/projects/:id/error_issues/:id/merge' }, { methods: 'POST', path: '/api/projects/:id/error_issues/:id/split' },
  { methods: 'GET,POST', path: '/api/projects/:id/error_grouping_rules' }, { methods: 'PATCH,DELETE', path: '/api/projects/:id/error_grouping_rules/:id' },
  { methods: 'GET,POST', path: '/api/projects/:id/error_suppression_rules' }, { methods: 'PATCH,DELETE', path: '/api/projects/:id/error_suppression_rules/:id' },
  { methods: 'GET', path: '/api/projects/:id/llm/overview' }, { methods: 'GET', path: '/api/projects/:id/llm/traces' }, { methods: 'GET', path: '/api/projects/:id/llm/traces/:trace_id' },
  { methods: 'GET,POST,PUT', path: '/api/projects/:id/symbol_sets' }, { methods: 'DELETE', path: '/api/projects/:id/symbol_sets/:id' },
  { methods: 'GET', path: '/api/projects/:id/session_recordings' }, { methods: 'GET,DELETE', path: '/api/projects/:id/session_recordings/:session' },
  { methods: 'GET', path: '/api/projects/:id/session_recordings/:session/snapshots' },
  { methods: 'GET', path: '/api/projects/:id/session_recordings/:session/console' }, { methods: 'GET', path: '/api/projects/:id/session_recordings/:session/network' },
  { methods: 'GET', path: '/api/projects/:id/session_recordings/:session/summary' },
  { methods: 'GET,POST', path: '/api/projects/:id/plots' }, { methods: 'GET', path: '/api/projects/:id/plots/:plot_id' },
  { methods: 'GET', path: '/api/projects/:id/plots/:plot_id/chart.png' }, { methods: 'GET', path: '/api/projects/:id/plots/:plot_id/chart.svg' },
  { methods: 'GET', path: '/api/projects/:id/plots/:plot_id/data.csv' }, { methods: 'POST', path: '/api/projects/:id/plots/:plot_id/save' },
  { methods: 'GET', path: '/api/projects/:id/snippet' }, { methods: 'GET', path: '/api/projects/:id/verify' }, { methods: 'POST', path: '/api/projects/:id/explain' },
  { methods: 'POST', path: '/api/search' }, { methods: 'POST', path: '/api/fetch' }, { methods: 'GET', path: '/api/playbooks/:name' },
];
export const ROUTES: RouteDef[] = [...PUBLIC_ROUTES, ...OWNER_ROUTES];
const routeRe = (p: string) => new RegExp('^' + p.replace(/:[a-z_]+/g, '[^/]+') + '$');
export const matchesRoute = (routes: RouteDef[], method: string, path: string) => routes.some(r => r.methods.split(',').includes(method) && routeRe(r.path).test(path));
const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };

export async function handleApi(req: Request, env: Env, url: URL, appName: string): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;
  if (path === '/api/config' && m === 'GET') return json({ app_name: appName, site_url: origin(env), signup_open: await signupOpen(env), cold_tier: coldEnabled(env), public_demo: publicDemo(env) });
  const cookieAuthWrite = m !== 'GET' && m !== 'HEAD' && !req.headers.get('authorization');
  if (cookieAuthWrite && req.headers.get('origin') !== origin(env)) throw new HttpError(403, 'bad_origin', 'Origin does not match SITE_URL.');
  if (path === '/api/signup' && m === 'POST') { const r = await signup(env, await readJson(req)); return json({ ok: true }, 201, { 'set-cookie': r.cookie }); }
  if (path === '/api/login' && m === 'POST') { const r = await login(env, await readJson(req)); return json({ ok: true }, 200, { 'set-cookie': r.cookie }); }
  if (path === '/api/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': await logout(env, req) });

  const auth = await authenticate(env, req);
  // Public demo (design.md "Public demo"): with PUBLIC_DEMO=1 a signed-out visitor browses projects marked public_demo,
  // read-only: GETs and the read-only query POSTs only, every other write is 403 demo_read_only, owner data redacted.
  if (!auth && !publicDemo(env)) throw new HttpError(401, 'unauthenticated', 'Sign in first.');
  if (!auth) return demoApi(req, env, url, path, m);
  const user = auth.user;
  if (path === '/api/me' && m === 'GET') return json({ id: user.id, email: user.email, name: user.name, demo: false });
  if (path === '/api/users' && m === 'GET') return json((await env.DB.prepare('SELECT id, email, name FROM users ORDER BY id').all()).results);
  if (path.startsWith('/api/oauth/')) return oauthApi(req, env, url, path, m, user);
  return ownerApi(req, env, url, path, m, user);
}

/** Owner API calls a public-demo visitor may make: reads and the read-only query endpoints. */
const DEMO_POSTS = [/^\/query$/, /^\/sql$/, /^\/explain$/, /^\/feature_flags\/evaluate$/, /^\/plots$/];
async function demoApi(req: Request, env: Env, url: URL, path: string, m: string): Promise<Response> {
  const deny = () => { throw new HttpError(403, 'demo_read_only', 'This is a read-only public demo. Sign in to make changes.'); };
  if (path === '/api/me' && m === 'GET') return json({ id: 0, email: null, name: 'Demo visitor', demo: true });
  if (path === '/api/personal_api_keys' && m === 'GET') return json([]);
  if (path === '/api/users' && m === 'GET') return json((await env.DB.prepare('SELECT id, name FROM users ORDER BY id').all<{ id: number; name: string }>()).results.map(u => ({ id: u.id, email: null, name: u.name || 'Owner' })));
  if (path === '/api/projects' && m === 'GET') {
    const rows = (await env.DB.prepare('SELECT * FROM projects WHERE public_demo = 1 ORDER BY id').all<ProjectRow>()).results;
    return json(await redact(env, rows.map(projectOut), rows));
  }
  const visitor = { id: 0, email: '', name: 'Demo visitor', pw_hash: '', pw_salt: '', created_at: '' } as UserRow;
  if ((path === '/api/search' || path === '/api/fetch') && m === 'POST') {
    const r = await ownerApi(req, env, url, path, m, visitor);
    return json(await redact(env, await r.json(), []), r.status);
  }
  if (/^\/api\/playbooks\/[^/]+$/.test(path) && m === 'GET') return ownerApi(req, env, url, path, m, visitor);
  const mm = /^\/api\/projects\/(\d+)(\/.*)?$/.exec(path);
  if (!mm) { if (m !== 'GET' && m !== 'HEAD') deny(); throw new HttpError(404, 'not_found'); }
  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ? AND public_demo = 1').bind(+mm![1]).first<ProjectRow>();
  if (!project) { if (m !== 'GET' && m !== 'HEAD') deny(); throw new HttpError(404, 'not_found', 'No such project.'); }
  const sub = mm![2] ?? '';
  if (m !== 'GET' && m !== 'HEAD' && !(m === 'POST' && DEMO_POSTS.some(r => r.test(sub)))) deny();
  if (sub === '/feature_flags/local_evaluation' || sub === '/alerts/test' || /\/plots\/[^/]+\/save$/.test(sub)) deny();
  const r = await ownerApi(req, env, url, path, m, visitor);
  if (!(r.headers.get('content-type') ?? '').includes('application/json')) return r;
  return json(await redact(env, await r.json(), [project]), r.status);
}
/**
 * Removes owner-only data from a demo response: every instance user's email and every alert recipient becomes
 * "owner@hidden", and the projects' write tokens become a placeholder so the demo cannot be scraped for a capture key.
 */
async function redact(env: Env, data: unknown, projects: ProjectRow[]): Promise<unknown> {
  const emails = new Set((await env.DB.prepare('SELECT email FROM users').all<{ email: string }>()).results.map(u => u.email.toLowerCase()));
  for (const p of projects) { try { for (const e of (JSON.parse(p.limits ?? '{}').alert_emails ?? [])) emails.add(String(e).toLowerCase()); } catch { /* none */ } }
  const tokens = new Set(projects.map(p => p.api_token));
  const walk = (v: unknown, key = ''): unknown => {
    if (typeof v === 'string') {
      if (tokens.has(v)) return DEMO_TOKEN;
      // Who made or owns something: hidden even when that account no longer exists in D1 (e.g. a removed seeding account).
      if ((key === 'created_by' || key === 'assignee_email' || key === 'owner_email') && v.includes('@')) return 'owner@hidden';
      let out = v; for (const e of emails) if (e && out.toLowerCase().includes(e)) out = out.replace(new RegExp(e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), 'owner@hidden');
      return out;
    }
    if (Array.isArray(v)) return key === 'alert_emails' ? [] : v.map(x => walk(x));
    if (v && typeof v === 'object') {
      if (key === 'assignee' && typeof (v as any).email === 'string') return { ...(v as object), email: 'owner@hidden' };
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return walk(data);
}
export const DEMO_TOKEN = 'phc_demo_token_hidden';

async function ownerApi(req: Request, env: Env, url: URL, path: string, m: string, user: UserRow): Promise<Response> {
  if (!matchesRoute(OWNER_ROUTES, m, path)) throw new HttpError(404, 'not_found');
  if (path === '/api/search' && m === 'POST') return json(await searchItems(env, await projectsFor(env, user, req), String((await readJson(req)).query ?? '')));
  if (path === '/api/fetch' && m === 'POST') return json(await fetchItem(env, await projectsFor(env, user, req), String((await readJson(req)).id ?? '')));
  const book = /^\/api\/playbooks\/([^/]+)$/.exec(path);
  if (book && m === 'GET') return json({ name: decodeURIComponent(book[1]), text: promptText(decodeURIComponent(book[1]), Object.fromEntries(url.searchParams)) });

  if (path === '/api/personal_api_keys') {
    if (m === 'GET') return json((await env.DB.prepare('SELECT id, label, mask, created_at, last_used_at FROM personal_api_keys WHERE user_id = ? ORDER BY id DESC').bind(user.id).all()).results);
    if (m === 'POST') { const b = await readJson(req); const key = await createPersonalKey(env, user.id, String(b.label ?? '')); return json({ key }, 201); }
  }
  let mm = /^\/api\/personal_api_keys\/(\d+)$/.exec(path);
  if (mm && m === 'DELETE') { await env.DB.prepare('DELETE FROM personal_api_keys WHERE id = ? AND user_id = ?').bind(+mm[1], user.id).run(); return json({ ok: true }); }

  if (path === '/api/projects') {
    if (m === 'GET') {
      const rows = (await env.DB.prepare('SELECT * FROM projects ORDER BY id').all<ProjectRow>()).results;
      // A project-bound OAuth grant sends x-pa-project. It can only narrow this list (R37).
      const only = req.headers.get('x-pa-project');
      const list = only ? rows.filter(p => p.id === Number(only)) : rows;
      if (only && !list.length) throw new HttpError(404, 'not_found', 'No such project.');
      return json(list.map(projectOut));
    }
    if (m === 'POST') {
      const b = await readJson(req);
      const name = String(b.name ?? '').trim().slice(0, 100) || 'Default project';
      const tz = String(b.timezone ?? 'UTC'); if (!validTz(tz)) throw new HttpError(400, 'bad_request', 'Unknown time zone.');
      const days = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
      const ret = b.retention_days !== undefined ? days(b.retention_days) : days(env.DEFAULT_RETENTION_DAYS);
      // 0.5 defaults (design.md "Usage limits"): monthly caps, autocapture and replay sampling, exception autocapture on.
      const r = await env.DB.prepare('INSERT INTO projects (name, api_token, timezone, retention_days, created_at, limits, replay_config, error_tracking) VALUES (?, ?, ?, ?, ?, ?, ?, 1) RETURNING *')
        .bind(name, randomToken('phc_', 43), tz, ret, nowIso(), JSON.stringify(NEW_PROJECT_LIMITS), JSON.stringify(cleanReplayConfig({ sample_rate: NEW_PROJECT_REPLAY_SAMPLE_RATE }))).first<ProjectRow>();
      return json(projectOut(r!), 201);
    }
  }
  mm = /^\/api\/projects\/(\d+)(\/.*)?$/.exec(path);
  if (!mm) throw new HttpError(404, 'not_found');
  const pid = +mm[1]; const sub = mm[2] ?? '';
  const project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(pid).first<ProjectRow>();
  if (!project) throw new HttpError(404, 'not_found', 'No such project.');
  const store = storeFor(env, pid);
  const qc = { timezone: project.timezone };

  if (sub === '') {
    if (m === 'GET') return json(projectOut(project));
    if (m === 'PATCH') {
      const b = await readJson(req);
      const name = b.name !== undefined ? String(b.name).trim().slice(0, 100) || project.name : project.name;
      const tz = b.timezone !== undefined ? String(b.timezone) : project.timezone; if (!validTz(tz)) throw new HttpError(400, 'bad_request', 'Unknown time zone.');
      const ret = b.retention_days !== undefined ? Math.max(0, Math.floor(Number(b.retention_days) || 0)) : project.retention_days;
      const anon = b.anonymize_ips !== undefined ? (b.anonymize_ips ? 1 : 0) : project.anonymize_ips;
      const ac = b.autocapture_opt_out !== undefined ? (b.autocapture_opt_out ? 1 : 0) : project.autocapture_opt_out;
      const rec = b.session_recording !== undefined ? (b.session_recording ? 1 : 0) : (project.session_recording ?? 0);
      const hm = b.heatmaps !== undefined ? (b.heatmaps ? 1 : 0) : (project.heatmaps ?? 0);
      let rc = project.replay_config ?? null;
      if (b.replay_config !== undefined) { try { rc = b.replay_config === null ? null : JSON.stringify(cleanReplayConfig(b.replay_config)); } catch (e) { if (e instanceof ReplayConfigError) throw new HttpError(400, 'bad_request', e.message); throw e; } }
      let lim = project.limits ?? null;
      if (b.limits !== undefined) { try { lim = b.limits === null ? null : JSON.stringify(cleanLimits(b.limits, limitsOf(project))); } catch (e) { if (e instanceof LimitsError) throw new HttpError(400, 'bad_request', e.message); throw e; } }
      const et = b.error_tracking !== undefined ? (b.error_tracking ? 1 : 0) : (project.error_tracking ?? 0);
      const pd = b.public_demo !== undefined ? (b.public_demo ? 1 : 0) : (project.public_demo ?? 0);
      let r = await env.DB.prepare('UPDATE projects SET name = ?, timezone = ?, retention_days = ?, anonymize_ips = ?, autocapture_opt_out = ?, session_recording = ?, heatmaps = ?, replay_config = ?, limits = ?, error_tracking = ?, public_demo = ? WHERE id = ? RETURNING *').bind(name, tz, ret, anon, ac, rec, hm, rc, lim, et, pd, pid).first<ProjectRow>();
      if (b.limits !== undefined) { await store.refreshCaps(pid); r = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(pid).first<ProjectRow>(); }
      forgetToken(project.api_token);
      return json(projectOut(r!));
    }
    if (m === 'DELETE') {
      await store.destroy(); await deletePrefix(env, chunkPrefix(pid)); await deletePrefix(env, `sourcemaps/${pid}/`); await deletePrefix(env, `plots/${pid}/`); await env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(pid).run(); forgetToken(project.api_token); return json({ ok: true });
    }
  }
  if (sub === '/reset_token' && m === 'POST') {
    const r = await env.DB.prepare('UPDATE projects SET api_token = ? WHERE id = ? RETURNING *').bind(randomToken('phc_', 43), pid).first<ProjectRow>();
    forgetToken(project.api_token); return json(projectOut(r!));
  }
  const asQueryError = (e: unknown): never => { const msg = e instanceof Error ? e.message : String(e); if (e instanceof QueryError || /unsupported|needs|must|at least|at most|unknown|bad |not supported|not allowed|expected|unexpected|timed out|too many|too long|cannot/.test(msg)) throw new HttpError(400, 'invalid_query', msg); throw e; };
  if (sub === '/query' && m === 'POST') {
    const b = await readJson(req);
    // Trends over the cold tier (design.md "Cold Trends"): { source: 'cold', query: TrendsQuery }.
    if (b.source === 'cold') { try { return json(await runColdTrends(env, b.query ?? b, { projectId: pid, retentionDays: project.retention_days, timezone: project.timezone })); } catch (e) { return asQueryError(e); } }
    try { return json(await store.query(b.query ?? b, qc)); } catch (e) { return asQueryError(e); }
  }
  // SQL editor (design.md "SQL"): read-only SELECT over events and persons.
  if (sub === '/sql' && m === 'POST') {
    const b = await readJson(req); if (typeof b.query !== 'string' || !b.query.trim()) throw new HttpError(400, 'bad_request', 'query (a SELECT statement) is required.');
    if (b.source === 'cold') { try { return json(await runColdSql(env, b.query, { projectId: pid, retentionDays: project.retention_days })); } catch (e) { return asQueryError(e); } }
    try { return json(await store.sqlQuery(b.query, qc)); } catch (e) { return asQueryError(e); }
  }
  if ((sub === '/heatmaps' || sub === '/heatmaps/urls' || sub === '/scroll_depth') && m === 'GET') {
    const q = Object.fromEntries(url.searchParams);
    try { return json(sub === '/heatmaps' ? await store.heatmap(q) : sub === '/heatmaps/urls' ? await store.heatmapUrls(q) : await store.scrollDepth(q)); } catch (e) { return asQueryError(e); }
  }
  if (sub === '/feature_flags/local_evaluation') return handleLocalEvaluation(req, env, url, project);
  if (sub === '/events' && m === 'GET') {
    const props = url.searchParams.get('properties');
    return json(await store.query({ kind: 'EventsQuery', event: url.searchParams.get('event') || undefined, personId: url.searchParams.get('person_id') || undefined, cursor: url.searchParams.get('cursor') || undefined, limit: Number(url.searchParams.get('limit')) || 100, properties: props ? JSON.parse(props) : [] }, qc));
  }
  if (sub === '/definitions' && m === 'GET') return json(await store.definitions());
  if (sub === '/property_values' && m === 'GET') return json(await store.propertyValues(url.searchParams.get('type') === 'person' ? 'person' : 'event', String(url.searchParams.get('key') ?? '')));
  if (sub === '/stats' && m === 'GET') return json(await store.stats());
  if (sub === '/persons' && m === 'GET') return json(await store.listPersons(url.searchParams.get('search') ?? '', url.searchParams.get('cursor') ? Number(url.searchParams.get('cursor')) : null));
  let s = /^\/persons\/([^/]+)$/.exec(sub);
  if (s) {
    if (m === 'GET') { const p = await store.getPerson(decodeURIComponent(s[1])); if (!p) throw new HttpError(404, 'not_found'); return json(p); }
    if (m === 'DELETE') {
      const ok = await store.deletePerson(decodeURIComponent(s[1]), url.searchParams.get('delete_events') === '1'); if (!ok) throw new HttpError(404, 'not_found');
      for (const sid of ok.recordings) await deletePrefix(env, chunkPrefix(pid, sid));
      return json({ ok: true });
    }
  }
  if (sub === '/insights') {
    if (m === 'GET') return json(await store.listInsights());
    if (m === 'POST') { const b = await readJson(req); assertInsight(b); return json(await store.saveInsight(null, b, user.email), 201); }
  }
  s = /^\/insights\/([^/]+)$/.exec(sub);
  if (s) {
    if (m === 'GET') { const i = await store.getInsight(s[1]); if (!i) throw new HttpError(404, 'not_found'); return json(i); }
    if (m === 'PATCH') { const b = await readJson(req); assertInsight(b); const i = await store.saveInsight(s[1], b, user.email); if (!i) throw new HttpError(404, 'not_found'); return json(i); }
    if (m === 'DELETE') { if (!await store.deleteInsight(s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  if (sub === '/dashboards') {
    if (m === 'GET') return json(await store.listDashboards());
    if (m === 'POST') return json(await store.saveDashboard(null, await readJson(req)), 201);
  }
  s = /^\/dashboards\/(\d+)$/.exec(sub);
  if (s) {
    if (m === 'GET') { const d = await store.getDashboard(+s[1]); if (!d) throw new HttpError(404, 'not_found'); return json(d); }
    if (m === 'PATCH') { const d = await store.saveDashboard(+s[1], await readJson(req)); if (!d) throw new HttpError(404, 'not_found'); return json(d); }
    if (m === 'DELETE') { if (!await store.deleteDashboard(+s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  s = /^\/dashboards\/(\d+)\/tiles$/.exec(sub);
  if (s && m === 'POST') { const b = await readJson(req); if (!await store.addTile(+s[1], Number(b.insight_id))) throw new HttpError(404, 'not_found'); return json({ ok: true }, 201); }
  s = /^\/dashboards\/(\d+)\/tiles\/(\d+)$/.exec(sub);
  if (s && m === 'DELETE') { if (!await store.removeTile(+s[1], +s[2])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  if (sub === '/actions') {
    if (m === 'GET') return json(await store.listActions());
    if (m === 'POST') { const r = await store.saveAction(null, await readJson(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error); return json(r, 201); }
  }
  s = /^\/actions\/(\d+)$/.exec(sub);
  if (s) {
    if (m === 'GET') { const a = await store.getAction(+s[1]); if (!a) throw new HttpError(404, 'not_found'); return json(a); }
    if (m === 'PATCH') { const r = await store.saveAction(+s[1], await readJson(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r); }
    if (m === 'DELETE') { if (!await store.deleteAction(+s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  if (sub === '/cohorts') {
    if (m === 'GET') return json(await store.listCohorts());
    if (m === 'POST') { const r = await store.saveCohort(null, await readCohortBody(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error); return json(r, 201); }
  }
  s = /^\/cohorts\/(\d+)(\/persons|\/calculate)?(?:\/([^/]+))?$/.exec(sub);
  if (s) {
    const id = +s[1];
    if (!s[2]) {
      if (m === 'GET') { const c = await store.getCohort(id); if (!c) throw new HttpError(404, 'not_found'); return json(c); }
      if (m === 'PATCH') { const r = await store.saveCohort(id, await readCohortBody(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r); }
      if (m === 'DELETE') { if (!await store.deleteCohort(id)) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
    }
    if (s[2] === '/calculate' && m === 'POST') { if (!await store.getCohort(id)) throw new HttpError(404, 'not_found'); try { await store.calculateCohort(id); } catch (e) { return asQueryError(e); } return json(await store.getCohort(id)); }
    if (s[2] === '/persons' && !s[3] && m === 'GET') { if (!await store.getCohort(id)) throw new HttpError(404, 'not_found'); return json(await store.cohortPersons(id, url.searchParams.get('cursor') ? Number(url.searchParams.get('cursor')) : null)); }
    if (s[2] === '/persons' && !s[3] && m === 'POST') { const r = await store.addCohortPersons(id, await readCohortBody(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error as string); return json(r); }
    if (s[2] === '/persons' && s[3] && m === 'DELETE') { if (!await store.removeCohortPerson(id, decodeURIComponent(s[3]))) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  if (sub === '/feature_flags') {
    if (m === 'GET') return json(await store.listFlags(url.searchParams.get('include_internal') === '1'));
    if (m === 'POST') { const r = await store.saveFlag(null, await readJson(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error); return json(r, 201); }
  }
  s = /^\/feature_flags\/(\d+)$/.exec(sub);
  if (s) {
    if (m === 'GET') { const f = await store.getFlag(+s[1]); if (!f) throw new HttpError(404, 'not_found'); return json(f); }
    if (m === 'PATCH') { const r = await store.saveFlag(+s[1], await readJson(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r); }
    if (m === 'DELETE') { if (!await store.deleteFlag(+s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  if (sub === '/experiments') {
    if (m === 'GET') return json(await store.listExperiments());
    if (m === 'POST') { const r = await store.saveExperiment(null, await readJson(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error); return json(r, 201); }
  }
  s = /^\/experiments\/(\d+)(\/results)?$/.exec(sub);
  if (s) {
    if (s[2] && m === 'GET') { const r = await store.experimentResults(+s[1]); if (!r) throw new HttpError(404, 'not_found'); return json(r); }
    if (!s[2] && m === 'GET') { const e = await store.getExperiment(+s[1]); if (!e) throw new HttpError(404, 'not_found'); return json(e); }
    if (!s[2] && m === 'PATCH') { const r = await store.saveExperiment(+s[1], await readJson(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r); }
    if (!s[2] && m === 'DELETE') { if (!await store.deleteExperiment(+s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  if (sub === '/surveys') {
    if (m === 'GET') return json(await store.listSurveys());
    if (m === 'POST') { const r = await store.saveSurvey(null, await readJson(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error); return json(r, 201); }
  }
  s = /^\/surveys\/([\w-]+)(\/results)?$/.exec(sub);
  if (s) {
    if (s[2] && m === 'GET') { const it = Number(url.searchParams.get('iteration')); const r = await store.surveyResults(s[1], Number.isInteger(it) && it > 0 ? it : null); if (!r) throw new HttpError(404, 'not_found'); return json(r); }
    if (!s[2] && m === 'GET') { const e = await store.getSurvey(s[1]); if (!e) throw new HttpError(404, 'not_found'); return json(e); }
    if (!s[2] && m === 'PATCH') { const r = await store.saveSurvey(s[1], await readJson(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r); }
    if (!s[2] && m === 'DELETE') { if (!await store.deleteSurvey(s[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
  }
  // ---------- 0.5: usage, alerts, error tracking ----------
  if (sub === '/usage' && m === 'GET') return json(await store.usage(pid, Number(url.searchParams.get('days')) || 30));
  if (sub === '/alerts' && m === 'GET') return json(await store.listAlerts(Number(url.searchParams.get('limit')) || 50));
  if (sub === '/alerts/read' && m === 'POST') return json(await store.markAlertsRead());
  if (sub === '/alerts/test' && m === 'POST') return json(await store.testAlert(pid));
  if (sub === '/error_issues' && m === 'GET') {
    // ?assignee= me | none | <user id> | <email>
    let asg: string | number | null = url.searchParams.get('assignee') || null;
    if (asg === 'me') asg = user.id; else if (asg && asg !== 'none' && !/^\d+$/.test(asg)) asg = (await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(asg.toLowerCase()).first<{ id: number }>())?.id ?? -2;
    return json(await store.listIssues({ status: url.searchParams.get('status'), search: url.searchParams.get('search'), order: url.searchParams.get('order'), limit: Number(url.searchParams.get('limit')) || 100, release: url.searchParams.get('release'), assignee: asg }));
  }
  if (sub === '/error_issues/releases' && m === 'GET') return json(await store.errorReleases());
  s = /^\/error_issues\/([0-9a-f-]{36})(\/merge|\/split)?$/.exec(sub);
  if (s) {
    if (!s[2] && m === 'GET') { const r = await store.getIssue(s[1]); if (!r) throw new HttpError(404, 'not_found'); return json(r); }
    if (!s[2] && m === 'PATCH') {
      const b = await readJson(req);
      // assignee: a user's email or id on this instance, or null to unassign (design.md "Assignment").
      if (b.assignee !== undefined && b.assignee !== null) {
        const v = String(b.assignee).trim().toLowerCase();
        const u = await env.DB.prepare(/^\d+$/.test(v) ? 'SELECT id, email FROM users WHERE id = ?' : 'SELECT id, email FROM users WHERE email = ?').bind(/^\d+$/.test(v) ? Number(v) : v).first<{ id: number; email: string }>();
        if (!u) throw new HttpError(400, 'bad_request', 'assignee must be a user of this instance (email or id).');
        b.assignee = { id: u.id, email: u.email };
      }
      const r = await store.updateIssue(s[1], b); if (!r) throw new HttpError(404, 'not_found'); if ('error' in r) throw new HttpError(400, 'bad_request', r.error as string); return json(r);
    }
    if (s[2] === '/merge' && m === 'POST') {
      const b = await readJson(req); if (!Array.isArray(b.ids) || b.ids.length > 50) throw new HttpError(400, 'bad_request', 'ids: a list of up to 50 issue ids to merge into this one.');
      const r = await store.mergeIssues(s[1], b.ids.map(String)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r);
    }
    if (s[2] === '/split' && m === 'POST') {
      const b = await readJson(req); if (typeof b.fingerprint !== 'string' || !b.fingerprint) throw new HttpError(400, 'bad_request', 'fingerprint is required.');
      const r = await store.splitIssue(s[1], b.fingerprint); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error); return json(r, 201);
    }
  }
  for (const [base, list, save, del] of [['/error_grouping_rules', 'listGroupingRules', 'saveGroupingRule', 'deleteGroupingRule'], ['/error_suppression_rules', 'listSuppressionRules', 'saveSuppressionRule', 'deleteSuppressionRule']] as const) {
    if (sub === base) {
      if (m === 'GET') return json(await store[list]());
      if (m === 'POST') { const r = await store[save](null, await readJson(req)); if ('error' in r) throw new HttpError(400, 'bad_request', r.error as string); return json(r, 201); }
    }
    const rr = new RegExp(`^${base}/(\\d+)$`).exec(sub);
    if (rr) {
      if (m === 'PATCH') { const r = await store[save](+rr[1], await readJson(req)); if ('error' in r) throw new HttpError(r.error === 'not_found' ? 404 : 400, r.error === 'not_found' ? 'not_found' : 'bad_request', r.error as string); return json(r); }
      if (m === 'DELETE') { if (!await store[del](+rr[1])) throw new HttpError(404, 'not_found'); return json({ ok: true }); }
    }
  }
  // LLM analytics (design.md "LLM analytics")
  if (sub === '/llm/overview' && m === 'GET') return json(await store.llmAnalytics('overview', Object.fromEntries(url.searchParams), project.timezone));
  if (sub === '/llm/traces' && m === 'GET') return json(await store.llmAnalytics('traces', Object.fromEntries(url.searchParams), project.timezone));
  s = /^\/llm\/traces\/([^/]{1,200})$/.exec(sub);
  if (s && m === 'GET') { const t = await store.llmAnalytics('trace', { ...Object.fromEntries(url.searchParams), id: decodeURIComponent(s[1]) }, project.timezone); if (!t) throw new HttpError(404, 'not_found'); return json(t); }
  // Source maps (design.md "Source maps"): PUT/POST ?url=<URL of the minified file> with the map JSON as the body.
  if (sub === '/symbol_sets') {
    if (m === 'GET') return json(await store.listSymbolSets());
    if (m === 'POST' || m === 'PUT') {
      const ref = refOf(url.searchParams.get('url') ?? '');
      if (!ref || ref.length > 2000) throw new HttpError(400, 'bad_request', 'url (the minified file URL or path the stack frames show) is required.');
      const release = (url.searchParams.get('release') ?? '').trim();
      if (release.length > 200) throw new HttpError(400, 'bad_request', 'release is at most 200 characters.');
      const text = await req.text();
      if (text.length > 25 * 1024 * 1024) throw new HttpError(413, 'payload_too_large', 'Source map over 25 MB.');
      let map: unknown; try { map = JSON.parse(text); } catch { throw new HttpError(400, 'bad_request', 'Body must be the source map JSON.'); }
      const bad = validateMap(map); if (bad) throw new HttpError(400, 'bad_request', bad);
      const key = `sourcemaps/${pid}/${uuidv7()}.map`;
      await env.REPLAY.put(key, text, { httpMetadata: { contentType: 'application/json' } });
      const r = await store.addSymbolSet(ref, key, text.length, release);
      if (r.replaced) await env.REPLAY.delete(r.replaced);
      // Retroactive symbolication of recent occurrences that arrived before this map (design.md "Source maps").
      const retro = await store.resymbolicate(ref, release);
      return json({ id: r.id, url: ref, release: release || null, size: text.length, replaced: !!r.replaced, resymbolicated: retro }, 201);
    }
  }
  s = /^\/symbol_sets\/([0-9a-f-]{36})$/.exec(sub);
  if (s && m === 'DELETE') { const key = await store.deleteSymbolSet(s[1]); if (!key) throw new HttpError(404, 'not_found'); await env.REPLAY.delete(key); return json({ ok: true }); }
  if (sub === '/session_recordings' && m === 'GET') {
    const before = url.searchParams.get('before');
    return json(await store.listRecordings({ personId: url.searchParams.get('person_id'), distinctId: url.searchParams.get('distinct_id'), before: before ? Number(before) : null, limit: Number(url.searchParams.get('limit')) || 50 }));
  }
  s = /^\/session_recordings\/([^/]+)(\/snapshots)?$/.exec(sub);
  if (s) {
    const sid = decodeURIComponent(s[1]);
    if (s[2] && m === 'GET') {
      const r = await store.getRecording(sid); if (!r) throw new HttpError(404, 'not_found');
      // Paged (?cursor= or ?paged=1): about 16 MB of events per page, with `next` for the following page.
      if (url.searchParams.has('cursor') || url.searchParams.get('paged') === '1') return json(await readSnapshotsPage(env, pid, sid, url.searchParams.get('cursor') || null));
      return json({ snapshots: await readSnapshots(env, pid, sid) });
    }
    if (!s[2] && m === 'GET') { const r = await store.getRecording(sid); if (!r) throw new HttpError(404, 'not_found'); return json(r); }
    if (!s[2] && m === 'DELETE') { if (!await store.deleteRecording(sid)) throw new HttpError(404, 'not_found'); await deletePrefix(env, chunkPrefix(pid, sid)); return json({ ok: true }); }
  }
  const extra = await v07Api(req, env, url, m, sub, pid, project, store, user);
  if (extra) return extra;
  throw new HttpError(404, 'not_found');
}
async function projectsFor(env: Env, user: UserRow, req: Request): Promise<ProjectRow[]> {
  const rows = (await env.DB.prepare('SELECT * FROM projects ORDER BY id').all<ProjectRow>()).results;
  let list = user.id === 0 ? rows.filter(p => p.public_demo) : rows;
  const only = req.headers.get('x-pa-project');
  if (only) { const hit = list.find(p => p.id === Number(only)); if (!hit) throw new HttpError(404, 'not_found', 'No such project.'); list = [hit]; }
  return list;
}
function assertInsight(b: any) {
  if (b?.query?.kind === 'StaticChart' && JSON.stringify(b.query).length > 1_000_000) throw new HttpError(413, 'payload_too_large', 'A snapshot chart is at most 1 MB.');
}
async function v07Api(req: Request, env: Env, url: URL, m: string, sub: string, pid: number, project: ProjectRow, store: ReturnType<typeof storeFor>, user: UserRow): Promise<Response | null> {
  const plotted = await plotsResponse(env, project, user, m, sub, url, m === 'POST' && sub.startsWith('/plots') ? await readJson(req) : null, req.headers.get('x-pa-client'));
  if (plotted) return plotted;
  if (sub === '/snippet' && m === 'GET') return json(projectSnippet(env, project));
  if (sub === '/verify' && m === 'GET') return json(await verifyInstallation(env, project));
  if (sub === '/explain' && m === 'POST') { try { return json(await explainChange(env, project, await readJson(req))); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, 'invalid_query', e instanceof Error ? e.message : String(e)); } }
  if (sub === '/feature_flags/evaluate' && m === 'POST') return json(await evaluateFlagsFor(project, env, await readJson(req)));
  const rec = /^\/session_recordings\/([^/]+)\/(console|network|summary)$/.exec(sub);
  if (rec && m === 'GET') {
    const sid = decodeURIComponent(rec[1]);
    if (rec[2] === 'summary') return json(await summarizeRecording(env, project, sid));
    const panels = await recordingPanels(env, project, sid);
    return json(rec[2] === 'console' ? panels.logs : panels.reqs);
  }
  void user;
  return null;
}
async function oauthApi(req: Request, env: Env, url: URL, path: string, m: string, user: UserRow): Promise<Response> {
  if (path === '/api/oauth/request' && m === 'GET') return json(await authorizeRequest(env, user, url.searchParams));
  if (path === '/api/oauth/decide' && m === 'POST') return json(await decide(env, user, await readJson(req)));
  if (path === '/api/oauth/grants' && m === 'GET') return json(await listGrants(env, user.id));
  const g = /^\/api\/oauth\/grants\/(\d+)$/.exec(path);
  if (g && m === 'DELETE') return json(await revokeGrant(env, user.id, +g[1]));
  const a = /^\/api\/oauth\/grants\/(\d+)\/audit$/.exec(path);
  if (a && m === 'GET') return json(await grantAudit(env, user.id, +a[1]));
  throw new HttpError(404, 'not_found');
}
/** The same handlers the browser calls, for the MCP tools (R35). A project-bound grant is sent as x-pa-project and can only narrow. */
export async function runApi(env: Env, auth: { user: UserRow; demo?: boolean; projectId?: number | null }, method: string, path: string, query: Record<string, string> = {}, body?: unknown, ctx?: { client?: string | null }): Promise<Response> {
  const u = new URL(path, origin(env));
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  const headers = new Headers();
  if (auth.projectId != null) headers.set('x-pa-project', String(auth.projectId));
  if (ctx?.client) headers.set('x-pa-client', ctx.client);
  let initBody: string | undefined;
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') { initBody = typeof body === 'string' ? body : JSON.stringify(body); headers.set('content-type', typeof body === 'string' ? 'text/plain' : 'application/json'); }
  const req = new Request(u, { method, headers, body: initBody });
  try {
    if (auth.demo) return await demoApi(req, env, u, u.pathname, method);
    return await ownerApi(req, env, u, u.pathname, method, auth.user);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, detail: e.message }, e.status);
    throw e;
  }
}
function projectOut(p: ProjectRow) {
  let rc: unknown = null; try { rc = p.replay_config ? JSON.parse(p.replay_config) : null; } catch { rc = null; }
  return { id: p.id, name: p.name, api_token: p.api_token, timezone: p.timezone, retention_days: p.retention_days, anonymize_ips: !!p.anonymize_ips, autocapture_opt_out: !!p.autocapture_opt_out,
    session_recording: !!p.session_recording, replay_config: rc, heatmaps: !!p.heatmaps, limits: p.limits ? limitsOf(p) : null, cap_state: capStateOf(p), error_tracking: !!p.error_tracking, public_demo: !!p.public_demo, created_at: p.created_at };
}
/** Cohort bodies are JSON, or a CSV upload (text/csv) of distinct ids or emails for a static cohort. */
async function readCohortBody(req: Request) {
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('text/csv') || ct.includes('text/plain')) { const t = await req.text(); if (t.length > 20_000_000) throw new HttpError(413, 'payload_too_large', 'CSV over 20 MB.'); return { csv: t }; }
  return readJson(req);
}
