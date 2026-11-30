// MCP endpoint, catalog and search/fetch (tasks 45 and 51). The official client drives the happy path.
import { describe, it, expect } from 'vitest';
import { OPERATIONS, EXCLUSIONS } from '../src/worker/mcp/catalog';
import { OWNER_ROUTES, PUBLIC_ROUTES } from '../src/worker/api';
import appSrc from '../src/ui/app.ts?raw';
import { call, mcpClient, owner, personalKey, rpc, SITE } from './mcp-helpers';

const initBody = (version = '2025-03-26') => ({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 't', version: '0' } } });

describe('protocol', () => {
  it('answers JSON only, refuses GET, DELETE, batches and unknown methods', async () => {
    expect((await call('/mcp', { method: 'GET' })).status).toBe(405);
    expect((await call('/mcp', { method: 'DELETE' })).status).toBe(405);
    const batch = await rpc('/mcp', [initBody()]);
    expect(batch.json.error.code).toBe(-32600);
    const { cookie } = await owner();
    const key = await personalKey(cookie);
    const unknown = await rpc('/mcp', { jsonrpc: '2.0', id: 2, method: 'nope', params: {} }, { authorization: `Bearer ${key}` });
    expect(unknown.json.error.code).toBe(-32601);
    const note = await rpc('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, { authorization: `Bearer ${key}` });
    expect(note.status).toBe(202);
    expect(note.text).toBe('');
    expect(note.headers.get('mcp-session-id')).toBeNull();
    expect(note.headers.get('content-type') ?? '').not.toContain('text/event-stream');
  });

  it('negotiates every listed revision and rejects the others', async () => {
    const { cookie } = await owner();
    const key = await personalKey(cookie);
    const auth = { authorization: `Bearer ${key}` };
    for (const version of ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']) {
      const r = await rpc('/mcp', initBody(version), { ...auth, 'mcp-protocol-version': version });
      expect(r.json.result.protocolVersion, version).toBe(version);
      expect(r.json.result.instructions.startsWith('get_schema'), version).toBe(true);
      expect(r.json.result.instructions.length, version).toBeLessThanOrEqual(512);
      expect(r.json.result.resultType, version).toBeUndefined();
      expect(r.json.result._meta, version).toBeUndefined();
      expect(r.headers.get('content-type')).toContain('application/json');
      expect(r.headers.get('mcp-session-id')).toBeNull();
    }
    const missing = await rpc('/mcp', initBody('2025-11-25'), auth);
    expect(missing.json.result.protocolVersion).toBe('2025-11-25');
    const badHeader = await rpc('/mcp', initBody(), { ...auth, 'mcp-protocol-version': '1999-01-01' });
    expect(badHeader.status).toBe(400);
    const badMeta = await rpc('/mcp', { ...initBody(), params: { ...initBody().params, _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } } }, auth);
    expect(badMeta.json.error.code).toBe(-32022);
    expect(badMeta.json.error.data.supported).toEqual(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']);
    const v26 = await rpc('/mcp', { jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 't', version: '0' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }, auth);
    expect(v26.json.result.protocolVersion).toBe('2026-07-28');
    expect(v26.json.result.resultType).toBe('complete');
    expect(v26.json.result._meta['io.modelcontextprotocol/serverInfo'].version).toBe('0.7.2');
    const list = await rpc('/mcp', { jsonrpc: '2.0', id: 8, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }, auth);
    expect(list.json.result.ttlMs).toBe(60000);
    expect(list.json.result.cacheScope).toBe('private');
    const oldList = await rpc('/mcp', { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }, { ...auth, 'mcp-protocol-version': '2024-11-05' });
    expect(oldList.json.result.ttlMs).toBeUndefined();
    expect(oldList.json.result.resultType).toBeUndefined();
  });

  it('requires a credential, rejects a foreign Origin, a huge body and an ingest host', async () => {
    const demo = await call('/mcp/demo', { method: 'POST', body: JSON.stringify(initBody()) });
    const unknown = await call('/not-a-route', { method: 'POST', body: '{}' });
    expect(demo.status).toBe(404);
    expect(demo.status).toBe(unknown.status);
    expect(await demo.json()).toEqual(await unknown.json());
    const anon = await rpc('/mcp', initBody());
    expect(anon.status).toBe(401);
    expect(anon.headers.get('www-authenticate')).toContain('resource_metadata="http://app.test/.well-known/oauth-protected-resource/mcp"');
    expect(anon.headers.get('www-authenticate')).not.toContain('invalid_token');
    const bad = await rpc('/mcp', initBody(), { authorization: 'Bearer pho_not_a_token' });
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('invalid_token');
    const { cookie } = await owner();
    const key = await personalKey(cookie);
    const origin = await rpc('/mcp', initBody(), { authorization: `Bearer ${key}`, origin: 'https://evil.example' });
    expect(origin.status).toBe(403);
    const huge = await call('/mcp', { method: 'POST', body: '{}', headers: { authorization: `Bearer ${key}`, 'content-length': String(33 * 1024 * 1024) } });
    expect(huge.status).toBe(413);
    const ingest = await call('http://ingest.test/mcp', { method: 'POST', body: '{}', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
    expect(ingest.status).toBe(421);
  });
});

describe('results', () => {
  it('lists 15 tools through the official client, with annotations and schemas', async () => {
    const { cookie } = await owner();
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map(t => t.name).sort()).toEqual(['call_destructive', 'call_read', 'call_write', 'describe_operation', 'explain_change', 'fetch', 'get_schema', 'list_projects', 'plot', 'run_query', 'run_sql', 'save_plot', 'search', 'search_operations', 'summarize_recording']);
      for (const t of listed.tools) {
        const tool = t as any;
        expect(tool.annotations.readOnlyHint, t.name).toEqual(expect.any(Boolean));
        expect(tool.annotations.destructiveHint, t.name).toEqual(expect.any(Boolean));
        expect(tool.annotations.idempotentHint, t.name).toEqual(expect.any(Boolean));
        expect(tool.annotations.openWorldHint, t.name).toEqual(expect.any(Boolean));
        expect(tool.outputSchema.type).toBe('object');
        expect(tool._meta.securitySchemes[0].type).toBe('oauth2');
      }
      expect((listed.tools.find(t => t.name === 'call_destructive') as any).annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
      const info = client.getServerVersion?.() ?? (client as any).getServerCapabilities;
      void info;
      const projects = await client.callTool({ name: 'list_projects', arguments: {} });
      expect((projects as any).structuredContent.results.length).toBeGreaterThan(0);
      expect((projects as any).content[0].type).toBe('text');
      expect(String((client as any).getInstructions?.() ?? '') || 'get_schema').toMatch(/^get_schema/);
    } finally { await client.close(); }
  });
});

describe('parity', () => {
  it('every owner route is a catalog operation or an exclusion, and the UI only calls those', () => {
    const norm = (p: string) => p.split('?')[0].replace(/:[a-z_]+/g, ':p').replace(/\/+$/, '') || '/';
    const known = new Set([...OPERATIONS.map(o => norm(o.path)), ...EXCLUSIONS.map(e => norm(e.path)), ...PUBLIC_ROUTES.map(r => norm(r.path))]);
    for (const route of OWNER_ROUTES) {
      const n = norm(route.path);
      const ok = known.has(n) || EXCLUSIONS.some(e => norm(e.path) === n);
      expect(ok, route.path).toBe(true);
    }
    const paths = new Set<string>();
    for (const m of appSrc.matchAll(/\bapiP\(\s*[`'"]([^`'"]*)[`'"]/g)) paths.add('/api/projects/:id' + m[1].split('?')[0].replace(/\$\{[^}]+\}/g, ':p'));
    for (const m of appSrc.matchAll(/\bapi(?:<[^>]*>)?\(\s*[`'"]([^`'"]*)[`'"]/g)) {
      let p = m[1].split('?')[0].replace(/\$\{[^}]+\}/g, ':p');
      if (p === '/api/:p') { paths.add('/api/signup'); paths.add('/api/login'); continue; }
      if (p.startsWith('/api/')) paths.add(p);
    }
    paths.add('/api/projects/:id/definitions');
    for (const p of paths) {
      const n = norm(p);
      const ok = [...known].some(k => k === n || n.startsWith(k + '/') || k.startsWith(n));
      expect(ok, p).toBe(true);
    }
    expect(OPERATIONS).toHaveLength(111);
    expect(new Set(OPERATIONS.map(o => o.name)).size).toBe(111);
  });
});

describe('operations', () => {
  it('searches, describes and calls a read, and wraps array results', async () => {
    const { cookie, p } = await owner('Catalog');
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const found = await client.callTool({ name: 'search_operations', arguments: { query: 'feature flag' } }) as any;
      expect(found.structuredContent.results.some((o: any) => o.name === 'flags.list')).toBe(true);
      const one = await client.callTool({ name: 'describe_operation', arguments: { name: 'flags.list' } }) as any;
      expect(one.structuredContent.class).toBe('read');
      expect(one.structuredContent.example.project_id).toBe(1);
      const listed = await client.callTool({ name: 'call_read', arguments: { operation: 'projects.list', args: {} } }) as any;
      expect(listed.isError).toBeUndefined();
      expect(listed.structuredContent.results.some((row: any) => row.id === p.id)).toBe(true);
      const wrong = await client.callTool({ name: 'call_read', arguments: { operation: 'flags.delete', project_id: p.id, args: { id: 1 } } }) as any;
      expect(wrong.isError).toBe(true);
      expect(wrong.structuredContent.error).toBe('wrong_tool');
      expect(wrong.structuredContent.detail).toContain('call_destructive');
    } finally { await client.close(); }
  });
});

describe('search and fetch', () => {
  it('returns the OpenAI shapes and identical JSON text when nothing was captured', async () => {
    const { cookie, p } = await owner('Shop');
    const key = await personalKey(cookie);
    await call(`/api/projects/${p.id}/insights`, { method: 'POST', cookie, body: JSON.stringify({ name: 'Weekly signups', query: { kind: 'TrendsQuery', series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }], interval: 'day', dateRange: { date_from: '-7d' } } }) });
    const client = await mcpClient(key);
    try {
      const search = await client.callTool({ name: 'search', arguments: { query: 'Weekly signups' } }) as any;
      const hit = search.structuredContent.results.find((r: any) => r.title === 'Insight · Shop · Weekly signups');
      expect(hit).toBeTruthy();
      expect(hit.url).toBe(`${SITE}/project/${p.id}/insights/${hit.id.split(':')[2]}`);
      expect(search.content).toHaveLength(1);
      expect(search.content[0].text).toBe(JSON.stringify(search.structuredContent));
      expect(search._meta?.captured_data).toBeUndefined();
      const fetched = await client.callTool({ name: 'fetch', arguments: { id: hit.id } }) as any;
      expect(Object.keys(fetched.structuredContent).sort()).toEqual(['id', 'metadata', 'text', 'title', 'url']);
      expect(fetched.content[0].text.startsWith('{')).toBe(true);
      expect(fetched.structuredContent.metadata.kind).toBe('insight');
    } finally { await client.close(); }
  });
});
