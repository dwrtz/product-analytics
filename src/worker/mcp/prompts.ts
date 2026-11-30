// Docs resources and the four prompts (design.md "MCP resources and prompts"). One user message each, naming the tools.
export const INSTRUCTIONS = 'get_schema, then run_query or run_sql. Use search_operations for anything else, then call_read, call_write or call_destructive. Show a destructive call\'s preview to the person and wait for their yes before sending confirm_token. For a playbook, use playbooks.get.';

const TRENDS = { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' }, trendsFilter: { display: 'ActionsLineGraph' }, properties: [] };
const FUNNEL = { kind: 'FunnelsQuery', series: [{ kind: 'EventsNode', event: '$pageview' }, { kind: 'EventsNode', event: '$pageview' }], funnelsFilter: { funnelWindowInterval: 14, funnelWindowIntervalUnit: 'day', funnelOrderType: 'ordered' }, dateRange: { date_from: '-7d' }, properties: [] };
const RETENTION = { kind: 'RetentionQuery', retentionFilter: { targetEntity: { id: '$pageview', type: 'events' }, returningEntity: { id: '$pageview', type: 'events' }, period: 'Day', totalIntervals: 8, retentionType: 'retention_recurring' }, dateRange: { date_from: '-7d' }, properties: [] };

export const QUERY_DOCS = `# Query guide

This instance runs four query kinds. Pass one as \`query\` to \`run_query\`. Full field notes are this page; the tool schema stays short on purpose.

## TrendsQuery

Counts an event over time. \`series[].math\` is \`total\` (count), \`dau\` (unique persons), \`unique_session\`, or \`sum\`, \`avg\`, \`min\`, \`max\`, \`median\`, \`p90\` of \`math_property\`. \`interval\` is \`hour\`, \`day\`, \`week\` or \`month\`. \`dateRange.date_from\` is a relative range such as \`-7d\`. \`breakdownFilter\` is \`{breakdown, breakdown_type}\` with type \`event\` or \`person\`. \`compareFilter.compare\` adds the previous period. \`trendsFilter.display\` is \`ActionsLineGraph\`, \`ActionsBar\`, \`ActionsBarValue\`, \`BoldNumber\` or \`ActionsTable\`. \`source: "cold"\` reads the Iceberg cold tier when this instance has one.

Example:

\`\`\`json
${JSON.stringify(TRENDS)}
\`\`\`

## FunnelsQuery

Ordered steps in \`series\`. \`funnelsFilter.funnelWindowInterval\` and \`funnelWindowIntervalUnit\` (\`minute\`, \`hour\`, \`day\`, \`week\`, \`month\`) set the window. \`funnelOrderType\` is \`ordered\` or \`unordered\`.

Example:

\`\`\`json
${JSON.stringify(FUNNEL)}
\`\`\`

## RetentionQuery

\`retentionFilter.targetEntity\` and \`returningEntity\` are \`{id, type: "events"}\`. \`period\` is \`Day\`, \`Week\` or \`Month\`. \`totalIntervals\` is how many periods. \`retentionType\` is \`retention_recurring\` or \`retention_first_time\`.

Example:

\`\`\`json
${JSON.stringify(RETENTION)}
\`\`\`

## EventsQuery

\`{kind: "EventsQuery", event?, personId?, limit?, properties?}\` lists events. \`properties\` is a list of \`{key, value, operator, type}\`.
`;

export const SQL_DOCS = `# SQL guide

\`run_sql\` runs one read-only SELECT over \`events\` or \`persons\`.

\`events\` columns: \`uuid\`, \`event\`, \`distinct_id\`, \`timestamp\`, \`properties\` (JSON). Read a property with \`properties.$browser\` or the documented JSON field syntax for this instance.

\`persons\` columns: \`id\`, \`properties\` (JSON), \`created_at\`, \`is_identified\`.

\`SELECT\`, \`DISTINCT\`, \`WHERE\`, \`GROUP BY\`, \`HAVING\`, \`ORDER BY\`, \`LIMIT\` and \`OFFSET\` are supported. Writes, joins and subqueries are not. At most 10,000 rows are returned and at most 200,000 rows are scanned. \`source: "cold"\` runs the statement on the Iceberg cold tier when this instance has one.

Example:

\`\`\`sql
SELECT properties.$browser AS browser, count() AS n FROM events WHERE event = '$pageview' AND timestamp > now() - interval 7 day GROUP BY browser ORDER BY n DESC LIMIT 20
\`\`\`
`;

export type PromptArg = { name: string; description: string; required?: boolean };
export type PromptDef = { name: string; title: string; description: string; args: PromptArg[]; text: (a: Record<string, string>) => string };

export const PROMPTS: PromptDef[] = [
  { name: 'weekly_report', title: 'Weekly report', description: 'Key trends against the previous week, with plots and the largest change explained.', args: [{ name: 'project_id', description: 'Project id', required: true }, { name: 'week', description: 'Week ending date (YYYY-MM-DD); default last 7 days' }],
    text: a => `Write a weekly report for project ${a.project_id}${a.week ? ` for the week ending ${a.week}` : ''}. Use get_schema, then run_query for the main events against the previous week (compareFilter). Use plot for the two or three charts that matter, explain_change on the largest move, and call_read errors.list for new issues and experiments.list for experiment status. End with a short report and offer save_plot for any chart worth keeping.` },
  { name: 'investigate_change', title: 'Investigate a change', description: 'Explain a move in an insight or event.', args: [{ name: 'project_id', description: 'Project id', required: true }, { name: 'insight', description: 'Insight short id' }, { name: 'event', description: 'Event name, if there is no insight' }, { name: 'date', description: 'Day of the change (YYYY-MM-DD)' }],
    text: a => `Investigate a change in project ${a.project_id}${a.insight ? ` for insight ${a.insight}` : ''}${a.event ? ` for event ${a.event}` : ''}${a.date ? ` on ${a.date}` : ''}. Use explain_change, then run the next_queries it returns. Say what moved, which breakdowns explain it, and any data problems. Do not change anything.` },
  { name: 'triage_errors', title: 'Triage errors', description: 'New and rising issues, with a recording summary where one exists.', args: [{ name: 'project_id', description: 'Project id', required: true }, { name: 'since', description: 'ISO date to start from' }],
    text: a => `Triage errors in project ${a.project_id}${a.since ? ` since ${a.since}` : ''}. Use call_read errors.list. For the issues that are new or rising, call_read errors.get and summarize_recording when a session exists. Suggest a status and an assignee for each as a list the person can approve. Do not call call_write or call_destructive until they say yes.` },
  { name: 'experiment_readout', title: 'Experiment readout', description: 'Results and a plain-language readout of one experiment.', args: [{ name: 'project_id', description: 'Project id', required: true }, { name: 'experiment_id', description: 'Experiment id', required: true }],
    text: a => `Read out experiment ${a.experiment_id} in project ${a.project_id}. Use call_read experiments.get and experiments.results. State the status, each metric's variant comparison, and whether the result is ready to act on. Do not launch, stop or delete it.` },
];

export function promptText(name: string, args: Record<string, string>): string | null {
  const p = PROMPTS.find(x => x.name === name); if (!p) return null;
  return p.text(args);
}
