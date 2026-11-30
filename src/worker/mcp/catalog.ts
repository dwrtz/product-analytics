// The one list of MCP operations (R33). scripts/gen-catalog-doc.mjs writes the catalog table in design.md from ROW_DATA.
import type { OpClass } from './classify';
export type { OpClass } from './classify';
import { classifyOf } from './classify';

export type Operation = {
  name: string; title: string; cls: OpClass | 'dynamic'; method: string; path: string;
  screen: string; action: string; heavy?: boolean; constBody?: Record<string, unknown>;
  description: string;
};
type Row = [name: string, cls: OpClass | 'dynamic', method: string, path: string, screen: string, action: string, heavy?: 1];

// 101 parity operations, including plots.create. Ten further agent-only operations follow. 111 distinct names.
const ROWS: Row[] = [
  ['instance.config', 'read', 'GET', '/api/config', 'Startup', 'Load instance settings'],
  ['instance.me', 'read', 'GET', '/api/me', 'Account', 'Who am I'],
  ['instance.users', 'read', 'GET', '/api/users', 'Errors', 'Assignee pickers'],
  ['projects.list', 'read', 'GET', '/api/projects', 'Sidebar', 'List projects'],
  ['projects.create', 'write', 'POST', '/api/projects', 'Onboarding', 'Create project'],
  ['projects.get', 'read', 'GET', '/api/projects/:project_id', 'Settings', 'Open project'],
  ['projects.stats', 'read', 'GET', '/api/projects/:project_id/stats', 'Settings', 'Event and person counts'],
  ['projects.snippet', 'read', 'GET', '/api/projects/:project_id/snippet', 'Settings', 'Install snippet'],
  ['projects.update', 'dynamic', 'PATCH', '/api/projects/:project_id', 'Settings', 'Change project settings'],
  ['projects.reset_token', 'destructive', 'POST', '/api/projects/:project_id/reset_token', 'Settings', 'Reset project API key'],
  ['projects.delete', 'destructive', 'DELETE', '/api/projects/:project_id', 'Settings', 'Delete project'],
  ['insights.run', 'read', 'POST', '/api/projects/:project_id/query', 'Insight editor', 'Run a query', 1],
  ['plots.create', 'read', 'POST', '/api/projects/:project_id/plots', 'Insight editor', 'Draw a chart', 1],
  ['insights.list', 'read', 'GET', '/api/projects/:project_id/insights', 'Insights', 'List insights'],
  ['insights.get', 'read', 'GET', '/api/projects/:project_id/insights/:short_id', 'Insight', 'Open insight'],
  ['insights.create', 'write', 'POST', '/api/projects/:project_id/insights', 'Insight', 'Save insight'],
  ['insights.update', 'write', 'PATCH', '/api/projects/:project_id/insights/:short_id', 'Insight', 'Update insight'],
  ['insights.delete', 'destructive', 'DELETE', '/api/projects/:project_id/insights/:short_id', 'Insight', 'Delete insight'],
  ['dashboards.add_tile', 'write', 'POST', '/api/projects/:project_id/dashboards/:id/tiles', 'Dashboard', 'Add insight to dashboard'],
  ['dashboards.list', 'read', 'GET', '/api/projects/:project_id/dashboards', 'Dashboards', 'List dashboards'],
  ['dashboards.create', 'write', 'POST', '/api/projects/:project_id/dashboards', 'Dashboards', 'New dashboard'],
  ['dashboards.get', 'read', 'GET', '/api/projects/:project_id/dashboards/:id', 'Dashboard', 'Open dashboard'],
  ['dashboards.update', 'write', 'PATCH', '/api/projects/:project_id/dashboards/:id', 'Dashboard', 'Change dashboard'],
  ['dashboards.remove_tile', 'write', 'DELETE', '/api/projects/:project_id/dashboards/:id/tiles/:insight_id', 'Dashboard', 'Remove tile'],
  ['dashboards.delete', 'destructive', 'DELETE', '/api/projects/:project_id/dashboards/:id', 'Dashboard', 'Delete dashboard'],
  ['events.list', 'read', 'GET', '/api/projects/:project_id/events', 'Events', 'List events'],
  ['definitions.get', 'read', 'GET', '/api/projects/:project_id/definitions', 'Pickers', 'Event and property names'],
  ['properties.values', 'read', 'GET', '/api/projects/:project_id/property_values', 'Filter editor', 'Value suggestions'],
  ['persons.list', 'read', 'GET', '/api/projects/:project_id/persons', 'Persons', 'Search persons'],
  ['persons.get', 'read', 'GET', '/api/projects/:project_id/persons/:uuid', 'Person', 'Open person'],
  ['persons.delete', 'destructive', 'DELETE', '/api/projects/:project_id/persons/:uuid', 'Person', 'Delete person'],
  ['sql.run', 'read', 'POST', '/api/projects/:project_id/sql', 'SQL', 'Run SQL', 1],
  ['flags.list', 'read', 'GET', '/api/projects/:project_id/feature_flags', 'Feature flags', 'List flags'],
  ['flags.get', 'read', 'GET', '/api/projects/:project_id/feature_flags/:id', 'Flag editor', 'Open flag'],
  ['flags.create', 'dynamic', 'POST', '/api/projects/:project_id/feature_flags', 'Flag editor', 'Create flag'],
  ['flags.update', 'dynamic', 'PATCH', '/api/projects/:project_id/feature_flags/:id', 'Flag editor', 'Update flag'],
  ['flags.delete', 'destructive', 'DELETE', '/api/projects/:project_id/feature_flags/:id', 'Flag editor', 'Delete flag'],
  ['experiments.list', 'read', 'GET', '/api/projects/:project_id/experiments', 'Experiments', 'List experiments'],
  ['experiments.get', 'read', 'GET', '/api/projects/:project_id/experiments/:id', 'Experiment', 'Open experiment'],
  ['experiments.results', 'read', 'GET', '/api/projects/:project_id/experiments/:id/results', 'Experiment', 'Experiment results'],
  ['experiments.create', 'dynamic', 'POST', '/api/projects/:project_id/experiments', 'New experiment', 'Save experiment as draft'],
  ['experiments.update', 'dynamic', 'PATCH', '/api/projects/:project_id/experiments/:id', 'Experiment', 'Edit experiment fields'],
  ['experiments.launch', 'destructive', 'PATCH', '/api/projects/:project_id/experiments/:id', 'Experiment', 'Launch experiment'],
  ['experiments.stop', 'destructive', 'PATCH', '/api/projects/:project_id/experiments/:id', 'Experiment', 'Stop experiment'],
  ['experiments.delete', 'destructive', 'DELETE', '/api/projects/:project_id/experiments/:id', 'Experiment', 'Delete experiment'],
  ['surveys.list', 'read', 'GET', '/api/projects/:project_id/surveys', 'Surveys', 'List surveys'],
  ['surveys.get', 'read', 'GET', '/api/projects/:project_id/surveys/:id', 'Survey', 'Open survey'],
  ['surveys.results', 'read', 'GET', '/api/projects/:project_id/surveys/:id/results', 'Survey', 'Survey results'],
  ['surveys.create', 'dynamic', 'POST', '/api/projects/:project_id/surveys', 'Survey editor', 'Create survey'],
  ['surveys.update', 'dynamic', 'PATCH', '/api/projects/:project_id/surveys/:id', 'Survey editor', 'Update survey'],
  ['surveys.launch', 'destructive', 'PATCH', '/api/projects/:project_id/surveys/:id', 'Survey', 'Launch survey'],
  ['surveys.stop', 'destructive', 'PATCH', '/api/projects/:project_id/surveys/:id', 'Survey', 'Stop survey'],
  ['surveys.resume', 'destructive', 'PATCH', '/api/projects/:project_id/surveys/:id', 'Survey', 'Resume survey'],
  ['surveys.delete', 'destructive', 'DELETE', '/api/projects/:project_id/surveys/:id', 'Survey', 'Delete survey'],
  ['actions.list', 'read', 'GET', '/api/projects/:project_id/actions', 'Actions', 'List actions'],
  ['actions.get', 'read', 'GET', '/api/projects/:project_id/actions/:id', 'Action editor', 'Open action'],
  ['actions.create', 'write', 'POST', '/api/projects/:project_id/actions', 'Action editor', 'Create action'],
  ['actions.update', 'write', 'PATCH', '/api/projects/:project_id/actions/:id', 'Action editor', 'Update action'],
  ['actions.delete', 'destructive', 'DELETE', '/api/projects/:project_id/actions/:id', 'Action editor', 'Delete action'],
  ['cohorts.list', 'read', 'GET', '/api/projects/:project_id/cohorts', 'Cohorts', 'List cohorts'],
  ['cohorts.get', 'read', 'GET', '/api/projects/:project_id/cohorts/:id', 'Cohort', 'Open cohort'],
  ['cohorts.members', 'read', 'GET', '/api/projects/:project_id/cohorts/:id/persons', 'Cohort', 'List members'],
  ['cohorts.create', 'write', 'POST', '/api/projects/:project_id/cohorts', 'Cohort editor', 'Create cohort'],
  ['cohorts.update', 'write', 'PATCH', '/api/projects/:project_id/cohorts/:id', 'Cohort editor', 'Update cohort'],
  ['cohorts.add_members', 'write', 'POST', '/api/projects/:project_id/cohorts/:id/persons', 'Cohort', 'Add members'],
  ['cohorts.remove_member', 'write', 'DELETE', '/api/projects/:project_id/cohorts/:id/persons/:uuid', 'Cohort', 'Remove member'],
  ['cohorts.calculate', 'write', 'POST', '/api/projects/:project_id/cohorts/:id/calculate', 'Cohort', 'Recalculate cohort'],
  ['cohorts.delete', 'destructive', 'DELETE', '/api/projects/:project_id/cohorts/:id', 'Cohort', 'Delete cohort'],
  ['recordings.list', 'read', 'GET', '/api/projects/:project_id/session_recordings', 'Session replay', 'List recordings'],
  ['recordings.get', 'read', 'GET', '/api/projects/:project_id/session_recordings/:session', 'Recording', 'Open recording'],
  ['recordings.snapshots', 'read', 'GET', '/api/projects/:project_id/session_recordings/:session/snapshots', 'Recording', 'Recording snapshots'],
  ['recordings.console', 'read', 'GET', '/api/projects/:project_id/session_recordings/:session/console', 'Recording', 'Console panel'],
  ['recordings.network', 'read', 'GET', '/api/projects/:project_id/session_recordings/:session/network', 'Recording', 'Network panel'],
  ['recordings.delete', 'destructive', 'DELETE', '/api/projects/:project_id/session_recordings/:session', 'Recording', 'Delete recording'],
  ['heatmaps.urls', 'read', 'GET', '/api/projects/:project_id/heatmaps/urls', 'Heatmaps', 'Pages with heatmap data'],
  ['heatmaps.get', 'read', 'GET', '/api/projects/:project_id/heatmaps', 'Heatmaps', 'Heatmap points'],
  ['heatmaps.scroll_depth', 'read', 'GET', '/api/projects/:project_id/scroll_depth', 'Heatmaps', 'Scroll depth'],
  ['usage.get', 'read', 'GET', '/api/projects/:project_id/usage', 'Usage', 'Usage, cost and event totals'],
  ['alerts.list', 'read', 'GET', '/api/projects/:project_id/alerts', 'Usage', 'List alerts'],
  ['alerts.mark_read', 'write', 'POST', '/api/projects/:project_id/alerts/read', 'Usage', 'Mark alerts read'],
  ['alerts.test', 'destructive', 'POST', '/api/projects/:project_id/alerts/test', 'Usage', 'Send test alert', 1],
  ['errors.list', 'read', 'GET', '/api/projects/:project_id/error_issues', 'Error tracking', 'List issues'],
  ['errors.releases', 'read', 'GET', '/api/projects/:project_id/error_issues/releases', 'Error tracking', 'List releases'],
  ['errors.get', 'read', 'GET', '/api/projects/:project_id/error_issues/:id', 'Issue', 'Open issue'],
  ['errors.update', 'write', 'PATCH', '/api/projects/:project_id/error_issues/:id', 'Issue', 'Update issue'],
  ['errors.merge', 'destructive', 'POST', '/api/projects/:project_id/error_issues/:id/merge', 'Error tracking', 'Merge issues'],
  ['errors.split', 'destructive', 'POST', '/api/projects/:project_id/error_issues/:id/split', 'Issue', 'Split issue'],
  ['errors.grouping_rules.list', 'read', 'GET', '/api/projects/:project_id/error_grouping_rules', 'Settings', 'List grouping rules'],
  ['errors.grouping_rules.create', 'write', 'POST', '/api/projects/:project_id/error_grouping_rules', 'Settings', 'Add grouping rule'],
  ['errors.grouping_rules.update', 'write', 'PATCH', '/api/projects/:project_id/error_grouping_rules/:id', 'Settings', 'Update grouping rule'],
  ['errors.grouping_rules.delete', 'destructive', 'DELETE', '/api/projects/:project_id/error_grouping_rules/:id', 'Settings', 'Delete grouping rule'],
  ['errors.suppression_rules.list', 'read', 'GET', '/api/projects/:project_id/error_suppression_rules', 'Settings', 'List suppression rules'],
  ['errors.suppression_rules.create', 'destructive', 'POST', '/api/projects/:project_id/error_suppression_rules', 'Settings', 'Add suppression rule'],
  ['errors.suppression_rules.update', 'dynamic', 'PATCH', '/api/projects/:project_id/error_suppression_rules/:id', 'Settings', 'Update suppression rule'],
  ['errors.suppression_rules.delete', 'destructive', 'DELETE', '/api/projects/:project_id/error_suppression_rules/:id', 'Settings', 'Delete suppression rule'],
  ['sourcemaps.list', 'read', 'GET', '/api/projects/:project_id/symbol_sets', 'Settings', 'List source maps'],
  ['sourcemaps.upload', 'write', 'PUT', '/api/projects/:project_id/symbol_sets', 'CLI', 'Upload a source map'],
  ['sourcemaps.delete', 'destructive', 'DELETE', '/api/projects/:project_id/symbol_sets/:id', 'Settings', 'Delete source map'],
  ['llm.overview', 'read', 'GET', '/api/projects/:project_id/llm/overview', 'LLM analytics', 'LLM overview'],
  ['llm.traces', 'read', 'GET', '/api/projects/:project_id/llm/traces', 'LLM analytics', 'List traces'],
  ['llm.trace', 'read', 'GET', '/api/projects/:project_id/llm/traces/:trace_id', 'Trace', 'Open trace'],
  ['plots.get', 'read', 'GET', '/api/projects/:project_id/plots/:plot_id', 'Plot', 'Open a stored plot'],
  ['plots.list', 'read', 'GET', '/api/projects/:project_id/plots', 'Plot', 'List stored plots'],
  ['plots.save', 'write', 'POST', '/api/projects/:project_id/plots/:plot_id/save', 'Plot', 'Save plot to a dashboard'],
  ['insights.explain_change', 'read', 'POST', '/api/projects/:project_id/explain', 'Insight', 'Explain a change', 1],
  ['recordings.summary', 'read', 'GET', '/api/projects/:project_id/session_recordings/:session/summary', 'Recording', 'Summarize a recording', 1],
  ['projects.verify_installation', 'read', 'GET', '/api/projects/:project_id/verify', 'Settings', 'Check the snippet is sending events'],
  ['flags.evaluate', 'read', 'POST', '/api/projects/:project_id/feature_flags/evaluate', 'Feature flags', 'Evaluate flags for a distinct id'],
  ['items.search', 'read', 'POST', '/api/search', 'Search', 'Search saved items'],
  ['items.fetch', 'read', 'POST', '/api/fetch', 'Search', 'Fetch one saved item'],
  ['playbooks.get', 'read', 'GET', '/api/playbooks/:name', 'Playbooks', 'Playbook text'],
];

const CONST_BODY: Record<string, Record<string, unknown>> = {
  'experiments.launch': { action: 'launch' }, 'experiments.stop': { action: 'stop' },
  'surveys.launch': { action: 'launch' }, 'surveys.stop': { action: 'stop' }, 'surveys.resume': { action: 'resume' },
};

export const OPERATIONS: Operation[] = ROWS.map(([name, cls, method, path, screen, action, heavy]) => ({
  name, title: action, cls, method, path, screen, action, heavy: heavy === 1,
  constBody: CONST_BODY[name],
  description: `${action}. ${screen}. Class ${cls === 'dynamic' ? 'depends on the arguments' : cls}.`,
}));

/** Routes the catalog deliberately leaves out (design.md "Things deliberately left out of MCP"). */
export const EXCLUSIONS = [
  { path: '/api/signup', reason: 'browser session' },
  { path: '/api/login', reason: 'browser session' },
  { path: '/api/logout', reason: 'browser session' },
  { path: '/api/personal_api_keys', reason: 'credentials' },
  { path: '/api/personal_api_keys/:id', reason: 'credentials' },
  { path: '/api/oauth/request', reason: 'credentials' },
  { path: '/api/oauth/decide', reason: 'credentials' },
  { path: '/api/oauth/grants', reason: 'credentials' },
  { path: '/api/oauth/grants/:id', reason: 'credentials' },
  { path: '/api/oauth/grants/:id/audit', reason: 'credentials' },
  { path: '/api/projects/:id/feature_flags/local_evaluation', reason: 'SDK route; flags.evaluate replaces it for agents' },
  { path: '/api/projects/:id/plots/:plot_id/chart.png', reason: 'file bytes of plots.get; the plot tool returns the image' },
  { path: '/api/projects/:id/plots/:plot_id/chart.svg', reason: 'file bytes of plots.get; the plot tool returns the image' },
  { path: '/api/projects/:id/plots/:plot_id/data.csv', reason: 'file bytes of plots.get; the plot tool returns the rows' },
];

export const operation = (name: string) => OPERATIONS.find(o => o.name === name) ?? null;

export function effectiveClass(op: Operation, args: Record<string, unknown>, current: unknown): OpClass {
  if (op.cls !== 'dynamic') return op.cls;
  return classifyOf(op.name, args, current);
}

export function searchOperations(query: string, cls?: string): Operation[] {
  const q = query.trim();
  let re: RegExp | null = null;
  if (q.startsWith('/') && q.lastIndexOf('/') > 0) { try { re = new RegExp(q.slice(1, q.lastIndexOf('/')), q.slice(q.lastIndexOf('/') + 1) || 'i'); } catch { re = null; } }
  const words = q.toLowerCase().split(/[^a-z0-9_.]+/).filter(Boolean);
  const scored = OPERATIONS.map(o => {
    if (cls && effectiveClass(o, {}, null) !== cls && o.cls !== cls) return { o, score: -1 };
    const hay = `${o.name} ${o.title} ${o.description} ${o.screen}`.toLowerCase();
    let score = 0;
    if (!q) score = 1;
    if (re && (re.test(o.name) || re.test(hay))) score += 5;
    if (q && (o.name === q || o.name.endsWith('.' + q))) score += 8;
    if (q && hay.includes(q.toLowerCase())) score += 4;
    for (const w of words) if (hay.includes(w)) score += 1;
    return { o, score };
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.o.name.localeCompare(b.o.name));
  return scored.slice(0, 20).map(x => x.o);
}

export function describeOperation(name: string) {
  const op = operation(name); if (!op) return null;
  const prefix = op.name.split('.')[0];
  const related = OPERATIONS.filter(o => o.name !== op.name && o.name.startsWith(prefix + '.')).slice(0, 8).map(o => o.name);
  const example = exampleOf(op);
  return { name: op.name, title: op.title, description: op.description, class: op.cls, method: op.method, path: op.path, input_schema: inputSchema(op), example, related };
}

export function inputSchema(op: Operation): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  if (op.path.includes(':project_id')) props.project_id = { type: 'number', description: 'Project id. Optional when the connection is limited to one project.' };
  for (const p of op.path.match(/:[a-z_]+/g) ?? []) {
    const key = p.slice(1); if (key === 'project_id') continue;
    props[key] = { type: key === 'id' || key === 'insight_id' ? 'number' : 'string' };
    required.push(key);
  }
  if (op.method !== 'GET' && op.method !== 'DELETE') props.args_note = { description: 'Other fields are the JSON body of ' + op.method + ' ' + op.path };
  return { type: 'object', properties: props, required, additionalProperties: true };
}

function exampleOf(op: Operation): unknown {
  const ex: Record<string, unknown> = {};
  if (op.path.includes(':project_id')) ex.project_id = 1;
  if (op.path.includes(':id')) ex.id = 1;
  if (op.path.includes(':short_id')) ex.short_id = 'ab12cd34';
  if (op.path.includes(':session')) ex.session = 'session-id';
  if (op.constBody) Object.assign(ex, op.constBody);
  if (op.name === 'insights.run') ex.query = { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' } };
  if (op.name === 'sql.run') ex.query = "SELECT event, count() AS n FROM events GROUP BY event ORDER BY n DESC LIMIT 20";
  if (op.name === 'projects.create') ex.name = 'Shop';
  if (op.name === 'flags.evaluate') ex.distinct_id = 'user-42';
  return ex;
}

export const HEAVY = new Set(['insights.run', 'sql.run', 'plots.create', 'insights.explain_change', 'recordings.summary', 'alerts.test']);
