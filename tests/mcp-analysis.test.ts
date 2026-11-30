// explain_change, recording summary, install check and flag evaluation (task 50).
import { describe, it, expect, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { normalize } from '../src/worker/capture';
import { collectPanels } from '../src/shared/replay-panels';
import { storeFor } from '../src/worker/env';
import F from './fixtures/snapshot-requests.json';
import { call, mcpClient, owner, personalKey } from './mcp-helpers';

const E = env as any;
function ingest(pid: number, raw: any, ts: string) {
  const r = normalize({ ...raw, timestamp: ts }, { now: Date.parse(ts), sentAt: null, ip: null, geo: {} }, { v1: false, anonymizeIps: false });
  if ('drop' in r) throw new Error(r.drop);
  return storeFor(E, pid).ingest([r]);
}

describe('explain_change', () => {
  it('attributes a Chrome drop and warns when retention cuts the baseline', async () => {
    const { cookie, p } = await owner('Explain');
    const mondays = ['2026-10-19', '2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'];
    for (const day of mondays) {
      const chrome = day === '2026-11-16' ? 10 : 100;
      const events = [
        ...Array.from({ length: chrome }, (_, i) => ({ event: '$pageview', distinct_id: `c${day}-${i}`, properties: { $browser: 'Chrome' } })),
        ...Array.from({ length: 10 }, (_, i) => ({ event: '$pageview', distinct_id: `f${day}-${i}`, properties: { $browser: 'Firefox' } })),
      ];
      const ts = `${day}T12:00:00.000Z`;
      const rows = events.map(raw => { const r = normalize({ ...raw, timestamp: ts }, { now: Date.parse(ts), sentAt: null, ip: null, geo: {} }, { v1: false, anonymizeIps: false }); if ('drop' in r) throw new Error(r.drop); return r; });
      await storeFor(E, p.id).ingest(rows);
    }
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const query = { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '2026-10-01', date_to: '2026-11-30' } };
      const explained = await client.callTool({ name: 'explain_change', arguments: { project_id: p.id, query, at: '2026-11-16', dimensions: ['$browser'] } }) as any;
      expect(explained.isError).toBeUndefined();
      const chrome = explained.structuredContent.contributors.find((c: any) => c.dimension === '$browser' && c.value === 'Chrome');
      expect(chrome).toBeTruthy();
      expect(chrome.change).toBeLessThan(0);
      await call(`/api/projects/${p.id}`, { method: 'PATCH', cookie, body: JSON.stringify({ retention_days: 7 }) });
      const short = await client.callTool({ name: 'explain_change', arguments: { project_id: p.id, query, at: '2026-11-16', dimensions: ['$browser'] } }) as any;
      expect(short.structuredContent.data_problems.some((d: any) => d.kind === 'retention')).toBe(true);
      const funnel = await client.callTool({ name: 'explain_change', arguments: { project_id: p.id, query: { kind: 'FunnelsQuery', series: [] } } }) as any;
      expect(funnel.isError).toBe(true);
      for (const day of mondays) {
        const ts = `${day}T13:00:00.000Z`;
        const rows = Array.from({ length: 20 }, (_, i) => { const r = normalize({ event: 'purchased', distinct_id: `p${day}-${i}`, timestamp: ts, properties: { $browser: 'Chrome' } }, { now: Date.parse(ts), sentAt: null, ip: null, geo: {} }, { v1: false, anonymizeIps: false }); if ('drop' in r) throw new Error(r.drop); return r; });
        await storeFor(E, p.id).ingest(rows);
      }
      const both = { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }, { kind: 'EventsNode', event: 'purchased', math: 'total' }], interval: 'day', dateRange: { date_from: '2026-10-01', date_to: '2026-11-30' } };
      const purchases = await client.callTool({ name: 'explain_change', arguments: { project_id: p.id, query: both, series: 1, at: '2026-11-16', dimensions: ['$browser'] } }) as any;
      const purchaseChrome = purchases.structuredContent.contributors.find((c: any) => c.dimension === '$browser' && c.value === 'Chrome');
      expect(Math.abs(purchaseChrome?.change ?? 0)).toBeLessThan(1);
      expect(Math.abs(purchases.structuredContent.change)).toBeLessThan(1);
    } finally { await client.close(); }
  });
});

describe('recordings, install and flags', () => {
  it('summarizes a recording and matches the console panel', async () => {
    const { cookie, p } = await owner('Replay MCP');
    await call(`/api/projects/${p.id}`, { method: 'PATCH', cookie, body: JSON.stringify({ session_recording: true }) });
    const gzip = async (s: string) => new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
    const withToken = (req: any[], token: string) => req.map(e => ({ ...e, properties: { ...e.properties, token } }));
    for (const req of F.requests as any[]) {
      const r = await call('/s/?compression=gzip-js', { method: 'POST', body: await gzip(JSON.stringify(withToken(req, p.api_token))), headers: { 'content-type': 'text/plain' } });
      expect(r.status).toBe(200);
    }
    const sid = (F.requests[0] as any)[0].properties.$session_id;
    await vi.waitFor(async () => {
      const list = await (await call(`/api/projects/${p.id}/session_recordings`, { cookie })).json() as any;
      expect(list.results[0]?.id).toBe(sid);
    }, { timeout: 8000, interval: 200 });
    const snaps = (await (await call(`/api/projects/${p.id}/session_recordings/${sid}/snapshots`, { cookie })).json() as any).snapshots;
    const panels = collectPanels(snaps);
    const consoleRows = await (await call(`/api/projects/${p.id}/session_recordings/${sid}/console`, { cookie })).json() as any[];
    expect(consoleRows).toEqual(panels.logs);
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const sum = await client.callTool({ name: 'summarize_recording', arguments: { project_id: p.id, session_id: sid } }) as any;
      expect(sum.structuredContent.summary.length).toBeGreaterThan(0);
      expect(sum.structuredContent.links.recording).toContain(`/project/${p.id}/replay/`);
      if (panels.logs.some(l => l.level === 'error' || l.level === 'warn')) expect(sum.structuredContent.timeline.some((t: any) => t.kind === 'console')).toBe(true);
    } finally { await client.close(); }
  });

  it('checks the snippet before and after a pageview, and evaluates a flag without recording it', async () => {
    const { cookie, p } = await owner('Install');
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const before = await client.callTool({ name: 'call_read', arguments: { operation: 'projects.verify_installation', project_id: p.id, args: {} } }) as any;
      expect(before.structuredContent.last_event).toBeNull();
      expect(before.structuredContent.warnings.length).toBeGreaterThan(0);
      const snippet = await client.callTool({ name: 'call_read', arguments: { operation: 'projects.snippet', project_id: p.id, args: {} } }) as any;
      expect(snippet.structuredContent.snippet).toContain(p.api_token);
      expect(snippet.structuredContent.snippet).toContain('http://app.test');
      await ingest(p.id, { event: '$pageview', distinct_id: 'ada' }, '2026-11-30T12:00:00.000Z');
      const after = await client.callTool({ name: 'call_read', arguments: { operation: 'projects.verify_installation', project_id: p.id, args: {} } }) as any;
      expect(after.structuredContent.pageviews_seen).toBeGreaterThan(0);
      expect(after.structuredContent.last_event).toBeTruthy();
      const flag = await (await call(`/api/projects/${p.id}/feature_flags`, { method: 'POST', cookie, body: JSON.stringify({ key: 'banner', active: true, filters: { groups: [{ properties: [], rollout_percentage: 100 }] } }) })).json() as any;
      const ev = await client.callTool({ name: 'call_read', arguments: { operation: 'flags.evaluate', project_id: p.id, args: { distinct_id: 'ada' } } }) as any;
      const flags = ev.structuredContent.flags;
      const hit = Array.isArray(flags) ? flags.find((f: any) => f.key === flag.key) : flags[flag.key];
      expect(hit).toBeTruthy();
      const called = await client.callTool({ name: 'run_query', arguments: { project_id: p.id, query: { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$feature_flag_called', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' }, trendsFilter: { display: 'BoldNumber' } } } }) as any;
      const n = called.structuredContent.results?.[0]?.count ?? called.structuredContent.results?.[0]?.aggregated_value ?? 0;
      expect(n).toBe(0);
      const drawn = await client.callTool({ name: 'run_query', arguments: { project_id: p.id, render: true, query: { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' } } } }) as any;
      expect(drawn.content[0].type).toBe('text');
      expect(drawn.content.some((c: any) => c.type === 'image' && c.mimeType === 'image/png')).toBe(true);
      const sql = await client.callTool({ name: 'run_sql', arguments: { project_id: p.id, render: true, query: "SELECT event, count() AS n FROM events GROUP BY event" } }) as any;
      expect(sql.structuredContent.columns).toContain('event');
      expect(sql.structuredContent.rows).toBeTruthy();
      expect(sql.structuredContent.results).toBeUndefined();
      expect(sql.content.some((c: any) => c.type === 'image')).toBe(true);
    } finally { await client.close(); }
  });
});
