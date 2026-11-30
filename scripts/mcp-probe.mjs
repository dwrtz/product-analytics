// Reads MCP_TRACE lines (console: `mcp_trace` plus JSON) and prints the task 44 checklist.
// Usage: node scripts/mcp-probe.mjs trace.log
import fs from 'node:fs';

const file = process.argv[2];
const text = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
const rows = [];
for (const line of text.split('\n')) {
  const i = line.indexOf('mcp_trace');
  if (i < 0) continue;
  const json = line.slice(i + 'mcp_trace'.length).trim();
  try { rows.push(JSON.parse(json)); } catch { /* not a trace line */ }
}
const want = ['protocol', 'capabilities', 'clientInfo', 'redirect_uri', 'scope', 'resource', 'registration'];
const seen = new Set(rows.flatMap(r => Object.keys(r)));
console.log(JSON.stringify({ traces: rows.length, fields: [...seen], missing: want.filter(k => !seen.has(k) && !rows.some(r => r[k] != null)), sample: rows.slice(0, 5) }, null, 2));
if (!rows.length) process.exitCode = 1;
