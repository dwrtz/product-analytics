// Shared HTTP and official-MCP-client helpers for the 0.7 tests.
import { exports } from 'cloudflare:workers';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const SITE = 'http://app.test';
export const W = (exports as any).default;

export const call = (path: string, init: RequestInit & { cookie?: string } = {}) => {
  const h = new Headers(init.headers);
  if (init.cookie) h.set('cookie', init.cookie);
  if (init.body && !h.has('content-type')) h.set('content-type', 'application/json');
  if (init.method && init.method !== 'GET' && init.method !== 'HEAD' && !h.has('origin') && path.startsWith('/api/')) h.set('origin', SITE);
  const url = path.startsWith('http') ? path : SITE + path;
  return W.fetch(new Request(url, { ...init, headers: h })) as Promise<Response>;
};

export async function owner(name = 'Test') {
  const body = JSON.stringify({ email: 'owner@example.com', password: 'correct horse battery' });
  let r = await call('/api/signup', { method: 'POST', body });
  if (r.status !== 201) r = await call('/api/login', { method: 'POST', body });
  if (!r.ok) throw new Error('sign-in failed ' + r.status);
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  const p = await (await call('/api/projects', { method: 'POST', body: JSON.stringify({ name, timezone: 'UTC' }), cookie })).json() as any;
  return { cookie, p };
}

export async function personalKey(cookie: string, label = 'mcp') {
  const { key } = await (await call('/api/personal_api_keys', { method: 'POST', body: JSON.stringify({ label }), cookie })).json() as any;
  return key as string;
}

export async function rpc(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await call(path, { method: 'POST', body: JSON.stringify(body), headers: { accept: 'application/json, text/event-stream', ...headers } });
  const text = await r.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: r.status, headers: r.headers, json, text };
}

export async function mcpClient(token?: string, path = '/mcp') {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const transport = new StreamableHTTPClientTransport(new URL(SITE + path), {
    fetch: (input: any, init?: any) => W.fetch(new Request(input, init)),
    requestInit: { headers },
  });
  const client = new Client({ name: 'vitest', version: '0.7.1' });
  await client.connect(transport);
  return client;
}

export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}
