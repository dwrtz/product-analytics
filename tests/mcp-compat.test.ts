// Replays the task 44 fixtures. These fixtures are synthetic (captured: false); see compat07.md.
import { describe, it, expect } from 'vitest';
import grok from './fixtures/clients/grok-bot.json';
import chatgpt from './fixtures/clients/chatgpt.json';
import { call, mcpClient, owner, personalKey, pkce, rpc, SITE } from './mcp-helpers';

const clients = [grok, chatgpt];

describe('recorded handshakes', () => {
  it('answers each fixture initialize with that client protocol and JSON', async () => {
    const { cookie } = await owner('Compat');
    const key = await personalKey(cookie, 'compat');
    for (const fx of clients) {
      expect(fx.captured, fx.client).toBe(false);
      const r = await rpc('/mcp', fx.initialize, { authorization: `Bearer ${key}`, 'mcp-protocol-version': fx.assumed.protocol });
      expect(r.status, fx.client).toBe(200);
      expect(r.headers.get('content-type'), fx.client).toContain('application/json');
      expect(r.headers.get('mcp-session-id'), fx.client).toBeNull();
      expect(r.json.result.protocolVersion, fx.client).toBe(fx.assumed.protocol);
      expect(r.json.result.serverInfo.version).toBe('0.7.1');
      expect(r.text.includes('event:'), fx.client).toBe(false);
    }
  });
});

describe('registration and tokens from the fixtures', () => {
  it('registers the assumed redirect and binds a token to /mcp', async () => {
    for (const fx of clients) {
      const reg = await (await call('/oauth/register', { method: 'POST', headers: { 'cf-connecting-ip': fx.client === 'grok-bot' ? '203.0.113.44' : '203.0.113.45' }, body: JSON.stringify({ redirect_uris: [fx.assumed.redirect_uri], client_name: fx.client, scope: fx.assumed.scope }) })).json() as any;
      expect(reg.token_endpoint_auth_method).toBe('none');
      expect(reg.redirect_uris).toEqual([fx.assumed.redirect_uri]);
      const { cookie, p } = await owner(fx.client);
      const { verifier, challenge } = await pkce();
      const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: fx.assumed.redirect_uri, code_challenge: challenge, code_challenge_method: 'S256', scope: fx.assumed.scope, resource: fx.assumed.resource });
      const allowed = await (await call('/api/oauth/decide', { method: 'POST', cookie, body: JSON.stringify({ request: q.toString(), allow: true, scope: 'read write', project_id: p.id }) })).json() as any;
      const code = new URL(allowed.redirect).searchParams.get('code')!;
      expect(new URL(allowed.redirect).searchParams.get('iss')).toBe(SITE);
      const token = await (await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: fx.assumed.redirect_uri, client_id: reg.client_id, code_verifier: verifier, resource: fx.assumed.resource }) })).json() as any;
      expect(token.access_token).toMatch(/^pho_/);
      expect(token.scope).toBe('read write');
      const client = await mcpClient(token.access_token);
      try {
        const tools = await client.listTools();
        expect(tools.tools.some(t => t.name === 'call_destructive')).toBe(true);
        const listed = await client.callTool({ name: 'list_projects', arguments: {} }) as any;
        expect(listed.structuredContent.results.map((r: any) => r.id)).toEqual([p.id]);
      } finally { await client.close(); }
    }
  });
});
