// Resources, prompts, search/fetch fixture and the public demo (task 51).
import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import shape from './fixtures/search-fetch.json';
import { QUERY_DOCS } from '../src/worker/mcp/prompts';
import { call, mcpClient, owner, personalKey, rpc, SITE } from './mcp-helpers';

describe('resources and prompts', () => {
  it('serves the docs, a plot template and the four prompts', async () => {
    const { cookie, p } = await owner('Docs');
    const key = await personalKey(cookie, 'docs');
    const client = await mcpClient(key);
    try {
      const resources = await client.listResources();
      expect(resources.resources.map(r => r.uri).sort()).toEqual(['analytics://docs/query', 'analytics://docs/sql']);
      const doc = await client.readResource({ uri: 'analytics://docs/query' });
      expect(doc.contents[0].text).toBe(QUERY_DOCS);
      const schema = await client.callTool({ name: 'get_schema', arguments: { project_id: p.id, docs: 'query' } }) as any;
      expect(schema.structuredContent.docs).toBe(QUERY_DOCS);
      const prompts = await client.listPrompts();
      expect(prompts.prompts.map(x => x.name).sort()).toEqual(['experiment_readout', 'investigate_change', 'triage_errors', 'weekly_report']);
      const weekly = await client.getPrompt({ name: 'weekly_report', arguments: { project_id: String(p.id) } });
      expect(weekly.messages[0].content.text).toContain(`project ${p.id}`);
      expect(weekly.messages[0].content.text).toContain('get_schema');
      const book = await client.callTool({ name: 'call_read', arguments: { operation: 'playbooks.get', args: { name: 'weekly_report', args: { project_id: String(p.id) } } } }) as any;
      expect(book.structuredContent.text).toBe(weekly.messages[0].content.text);
    } finally { await client.close(); }
  });
});

describe('search and fetch fixture', () => {
  it('matches the stored title and field lists', async () => {
    const { cookie, p } = await owner('Shop');
    const key = await personalKey(cookie, 'search');
    await call(`/api/projects/${p.id}/insights`, { method: 'POST', cookie, body: JSON.stringify({ name: 'Weekly signups', query: { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' } } }) });
    const client = await mcpClient(key);
    try {
      const search = await client.callTool({ name: 'search', arguments: { query: 'Weekly signups' } }) as any;
      const hit = search.structuredContent.results.find((r: any) => r.title === shape.search_title);
      expect(hit).toBeTruthy();
      expect(hit.url.startsWith(SITE + '/project/')).toBe(true);
      const fetched = await client.callTool({ name: 'fetch', arguments: { id: hit.id } }) as any;
      expect(Object.keys(fetched.structuredContent).sort()).toEqual(shape.fetch_keys);
      expect(Object.keys(fetched.structuredContent.metadata).sort()).toEqual(shape.metadata_keys);
      expect(fetched.content[0].text).toBe(JSON.stringify(fetched.structuredContent));
    } finally { await client.close(); }
  });
});

describe('plot resources', () => {
  it('hides a private plot from the public demo', async () => {
    const { cookie, p } = await owner('Private plot');
    const plot = await (await call(`/api/projects/${p.id}/plots`, { method: 'POST', cookie, body: JSON.stringify({ source: 'data', columns: ['day', 'n'], rows: [['Mon', 1]], chart: { type: 'number', title: 'Secret' } }) })).json() as any;
    const uri = `analytics://projects/${p.id}/plots/${plot.plot_id}`;
    const prev = (env as any).PUBLIC_DEMO;
    (env as any).PUBLIC_DEMO = '1';
    try {
      const hidden = await rpc('/mcp/demo', { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } });
      expect(hidden.json.result.isError).toBe(true);
      expect(hidden.json.result.contents[0].text).toBe('No such plot.');
      await call(`/api/projects/${p.id}`, { method: 'PATCH', cookie, body: JSON.stringify({ public_demo: true }) });
      const shown = await rpc('/mcp/demo', { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri } });
      expect(shown.json.result.isError).toBeUndefined();
      expect(shown.json.result.contents[0].mimeType).toBe('image/png');
    } finally { (env as any).PUBLIC_DEMO = prev; }
  });
});

describe('public demo', () => {
  it('is absent until PUBLIC_DEMO is on, then serves read tools only', async () => {
    expect((await rpc('/mcp/demo', { jsonrpc: '2.0', id: 1, method: 'ping', params: {} })).status).toBe(404);
    const { cookie, p } = await owner('Public');
    await call(`/api/projects/${p.id}`, { method: 'PATCH', cookie, body: JSON.stringify({ public_demo: true }) });
    const prev = (env as any).PUBLIC_DEMO;
    (env as any).PUBLIC_DEMO = '1';
    try {
      expect((await rpc('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping', params: {} })).status).toBe(401);
      const client = await mcpClient(undefined, '/mcp/demo');
      try {
        const tools = await client.listTools();
        expect(tools.tools.some(t => t.name === 'save_plot' || t.name === 'call_write' || t.name === 'call_destructive')).toBe(false);
        expect(tools.tools).toHaveLength(12);
        expect(tools.tools[0]._meta?.securitySchemes).toEqual([{ type: 'noauth' }]);
        const listed = await client.callTool({ name: 'list_projects', arguments: {} }) as any;
        expect(listed.structuredContent.results.map((r: any) => r.id)).toContain(p.id);
        const hidden = await client.callTool({ name: 'get_schema', arguments: { project_id: p.id + 99999 } }) as any;
        expect(hidden.isError).toBe(true);
      } finally { await client.close(); }
    } finally { (env as any).PUBLIC_DEMO = prev; }
  });
});
