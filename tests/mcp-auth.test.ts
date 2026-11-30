// OAuth for the MCP server (task 46): metadata, registration, CIMD, consent, tokens, revoke.
import { describe, it, expect, afterEach } from 'vitest';
import { call, mcpClient, owner, pkce, rpc, SITE } from './mcp-helpers';

const origFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = origFetch; });

function stubPublic(doc: Record<string, unknown>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('cloudflare-dns.com')) return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] }), { headers: { 'content-type': 'application/dns-json' } });
    if (url.startsWith('https://example.com/')) return new Response(JSON.stringify({ ...doc, client_id: url.split('?')[0] }), { status: 200, headers: { 'content-type': 'application/json' } });
    return origFetch(input, init);
  }) as typeof fetch;
}

describe('metadata and registration', () => {
  it('publishes the protected resource and the authorization server', async () => {
    const pr = await (await call('/.well-known/oauth-protected-resource/mcp')).json() as any;
    expect(pr.resource).toBe(SITE + '/mcp');
    expect(pr.authorization_servers).toEqual([SITE]);
    expect(pr.scopes_supported).toEqual(['read', 'write', 'destructive']);
    const root = await (await call('/.well-known/oauth-protected-resource')).json() as any;
    expect(root.resource).toBe(SITE);
    const as = await (await call('/.well-known/oauth-authorization-server')).json() as any;
    expect(as).toMatchObject({ issuer: SITE, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true });
    expect(as.scopes_supported).toEqual(['read', 'write', 'destructive']);
    expect(JSON.stringify(as)).not.toContain('openid');
  });

  it('registers a public client and refuses a bad redirect', async () => {
    expect((await call('/oauth/register', { method: 'GET' })).status).toBe(405);
    const ok = await call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://example.com/cb'], client_name: 'Example', token_endpoint_auth_method: 'client_secret_basic' }) });
    expect(ok.status).toBe(201);
    const body = await ok.json() as any;
    expect(body.token_endpoint_auth_method).toBe('none');
    expect(body.client_secret).toBeUndefined();
    const bad = await call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['javascript:alert(1)'] }) });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe('invalid_redirect_uri');
    const loop = await call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:9/cb', 'cursor://anysphere.cursor-mcp/oauth/callback'] }) });
    expect(loop.status).toBe(201);
  });

  it('omits null client metadata when Grok Bot registers without a name or URIs', async () => {
    const res = await call('/oauth/register', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.50' }, body: JSON.stringify({ redirect_uris: ['https://example.com/cb'] }) });
    expect(res.status).toBe(201);
    const body = await res.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('client_name');
    expect(body).not.toHaveProperty('client_uri');
    expect(body).not.toHaveProperty('logo_uri');
    expect(Object.values(body)).not.toContain(null);
    const empty = await call('/oauth/register', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.50' }, body: JSON.stringify({ redirect_uris: ['https://example.com/cb-empty'], client_uri: '', logo_uri: '' }) });
    expect(empty.status).toBe(201);
    const emptyBody = await empty.json() as Record<string, unknown>;
    expect(emptyBody).not.toHaveProperty('client_name');
    expect(emptyBody).not.toHaveProperty('client_uri');
    expect(emptyBody).not.toHaveProperty('logo_uri');
    const named = await call('/oauth/register', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.50' }, body: JSON.stringify({ redirect_uris: ['https://example.com/cb-named'], client_name: 'Grok', client_uri: 'https://example.com', logo_uri: 'https://example.com/logo.png' }) });
    expect(named.status).toBe(201);
    expect(await named.json()).toMatchObject({ client_name: 'Grok', client_uri: 'https://example.com', logo_uri: 'https://example.com/logo.png' });
  });

  it('stops an address after 10 registrations in an hour', async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) {
      const r = await call('/oauth/register', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' }, body: JSON.stringify({ redirect_uris: [`https://example.com/cb/${i}`], client_name: 'Burst' }) });
      last = r.status;
    }
    expect(last).toBe(429);
  });
});

describe('consent, tokens and connected apps', () => {
  it('issues a project-bound token, rotates refresh, and revokes', async () => {
    const { cookie, p } = await owner('OAuth');
    const reg = await (await call('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://example.com/cb'], client_name: 'Connector' }) })).json() as any;
    const { verifier, challenge } = await pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://example.com/cb', code_challenge: challenge, code_challenge_method: 'S256', scope: 'read write destructive', state: 'st', resource: SITE + '/mcp' });
    const screen = await (await call('/api/oauth/request?' + q, { cookie })).json() as any;
    expect(screen.ok).toBe(true);
    expect(screen.client.unverified).toBe(true);
    expect(screen.initial).toBe('read write');
    const denied = await (await call('/api/oauth/decide', { method: 'POST', cookie, body: JSON.stringify({ request: q.toString(), allow: false }) })).json() as any;
    const denyUrl = new URL(denied.redirect);
    expect(denyUrl.searchParams.get('error')).toBe('access_denied');
    expect(denyUrl.searchParams.get('state')).toBe('st');
    expect(denyUrl.searchParams.get('iss')).toBe(SITE);
    const allowed = await (await call('/api/oauth/decide', { method: 'POST', cookie, body: JSON.stringify({ request: q.toString(), allow: true, scope: 'read', project_id: p.id }) })).json() as any;
    const code = new URL(allowed.redirect).searchParams.get('code')!;
    expect(new URL(allowed.redirect).searchParams.get('iss')).toBe(SITE);
    const token = await (await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: 'https://example.com/cb', client_id: reg.client_id, code_verifier: verifier, resource: SITE + '/mcp' }) })).json() as any;
    expect(token.token_type).toBe('Bearer');
    expect(token.expires_in).toBe(3600);
    expect(token.scope).toBe('read');
    expect(token.access_token).toMatch(/^pho_/);
    expect((await call('/api/projects', { headers: { authorization: `Bearer ${token.access_token}` } })).status).toBe(401);
    const grants = await (await call('/api/oauth/grants', { cookie })).json() as any[];
    expect(grants.some(g => g.name === 'Connector' && g.project_id === p.id)).toBe(true);
    const id = grants.find(g => g.name === 'Connector' && g.project_id === p.id).id;
    const client = await mcpClient(token.access_token);
    try {
      const projects = await client.callTool({ name: 'list_projects', arguments: {} }) as any;
      expect(projects.structuredContent.results.map((r: any) => r.id)).toEqual([p.id]);
      const other = await client.callTool({ name: 'get_schema', arguments: { project_id: p.id + 99999 } }) as any;
      expect(other.isError).toBe(true);
      expect(other.structuredContent.error).toBe('not_found');
    } finally { await client.close(); }
    const rotated = await (await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: reg.client_id }) })).json() as any;
    expect(rotated.access_token).toMatch(/^pho_/);
    expect(rotated.refresh_token).not.toBe(token.refresh_token);
    expect((await call(`/api/oauth/grants/${id}`, { method: 'DELETE', cookie })).status).toBe(200);
    const reused = await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: reg.client_id }) });
    expect(reused.status).toBe(400);
    const dead = await rpc('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, { authorization: `Bearer ${rotated.access_token}` });
    expect(dead.status).toBe(401);
    const revoke = await call('/oauth/revoke', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: 'pho_missing' }) });
    expect(revoke.status).toBe(200);
    expect(await revoke.text()).toBe('');
  });

  it('accepts a Client ID Metadata Document and refuses a private address', async () => {
    const clientId = 'https://example.com/oauth/client.json';
    stubPublic({ client_name: 'Example', redirect_uris: ['https://example.com/cb'], token_endpoint_auth_method: 'none' });
    const { cookie } = await owner();
    const { challenge } = await pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://example.com/cb', code_challenge: challenge, code_challenge_method: 'S256' });
    const screen = await (await call('/api/oauth/request?' + q, { cookie })).json() as any;
    expect(screen.ok).toBe(true);
    expect(screen.client.name).toBe('Example');
    expect(screen.client.unverified).toBeFalsy();
    const privateId = 'https://example.com/private.json';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('cloudflare-dns.com')) return new Response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] }));
      if (url.startsWith('https://example.com/')) return new Response(JSON.stringify({ client_id: privateId, client_name: 'Loop', redirect_uris: ['https://example.com/cb'], token_endpoint_auth_method: 'none' }));
      return origFetch(input, init);
    }) as typeof fetch;
    const q2 = new URLSearchParams(q); q2.set('client_id', privateId);
    const hidden = await (await call('/api/oauth/request?' + q2, { cookie })).json() as any;
    expect(hidden.ok).toBe(false);
    expect(hidden.unsafe).toBe(true);
  });
});
