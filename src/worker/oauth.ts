// OAuth 2.1 authorization server for the MCP endpoint (R34, protocol.md section 23).
// Public clients only: PKCE S256, no client secret. Access tokens are pho_, refresh tokens are phr_.
import { Env, HttpError, isoIn, json, nowIso, origin, UserRow } from './env';
import { trace } from './mcp/trace';
import { allowedEmail, sha256hex } from './auth';
import { randomToken } from '../shared/ids';

const te = new TextEncoder();
const b64url = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export async function s256(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(verifier))));
}

const BAD_SCHEME = new Set(['javascript', 'data', 'vbscript', 'file', 'blob', 'about']);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isLoopback(hostname: string) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** True when `uri` is a redirect this server will accept at all (R34). */
export function acceptableRedirect(uri: string): boolean {
  if (!uri || uri.length > 2000 || uri.includes('#')) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (BAD_SCHEME.has(u.protocol.replace(':', '').toLowerCase())) return false;
  if (u.username || u.password) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return isLoopback(u.hostname);
  // An app's own scheme, such as cursor://. http(s) is handled above.
  return /^[a-z][a-z0-9+.-]*:$/i.test(u.protocol);
}

/** Exact match, except a loopback http URI matches on any port (RFC 8252). */
export function checkRedirectUri(uri: string, listed: string[]): boolean {
  if (!acceptableRedirect(uri)) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  for (const item of listed) {
    if (item === uri) return true;
    if (!acceptableRedirect(item)) continue;
    let l: URL; try { l = new URL(item); } catch { continue; }
    if (u.protocol === 'http:' && l.protocol === 'http:' && isLoopback(u.hostname) && isLoopback(l.hostname) && u.hostname.replace(/^\[|\]$/g, '') === l.hostname.replace(/^\[|\]$/g, '') && u.pathname === l.pathname && u.search === l.search) return true;
  }
  return false;
}

function isIp(host: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}
function isPublicIp(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('::ffff:')) return false;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) return !v.includes(':');
  const [a, b] = [+m[1], +m[2]];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}
async function assertPublicHost(host: string) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.localhost')) throw new Error('private address');
  if (isIp(h)) { if (!isPublicIp(h)) throw new Error('private address'); return; }
  const ips: string[] = [];
  for (const type of ['A', 'AAAA']) {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(h)}&type=${type}`, { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('dns failed');
    const j = await r.json() as { Answer?: { data?: string }[] };
    for (const a of j.Answer ?? []) if (a.data && isIp(a.data)) ips.push(a.data);
  }
  if (!ips.length || ips.some(ip => !isPublicIp(ip))) throw new Error('private address');
}

export type ClientRow = { id: string; kind: string; name: string | null; uri: string | null; logo_uri: string | null; redirect_uris: string; created_at: string; fetched_at: string | null };
const listed = (c: ClientRow) => { try { return JSON.parse(c.redirect_uris) as string[]; } catch { return []; } };

/** A Client ID Metadata Document, or a client registered here. Cached 24 hours. */
export async function loadClient(env: Env, clientId: string): Promise<ClientRow | null> {
  if (!clientId || clientId.length > 2000) return null;
  if (clientId.startsWith('https://')) return loadCimd(env, clientId);
  return env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ? AND kind = ?').bind(clientId, 'dcr').first<ClientRow>();
}
async function loadCimd(env: Env, url: string): Promise<ClientRow | null> {
  const cached = await env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ? AND kind = ?').bind(url, 'cimd').first<ClientRow>();
  if (cached?.fetched_at && Date.now() - Date.parse(cached.fetched_at) < 86400_000) return cached;
  let cur = url;
  let doc: any = null;
  for (let hop = 0; hop < 4; hop++) {
    let u: URL; try { u = new URL(cur); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    try { await assertPublicHost(u.hostname); } catch { return null; }
    const r = await fetch(cur, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location'); if (!loc) return null;
      cur = new URL(loc, cur).href; continue;
    }
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > 65536) return null;
    try { doc = JSON.parse(new TextDecoder().decode(buf)); } catch { return null; }
    break;
  }
  if (!doc || doc.client_id !== url) return null;
  const uris: string[] = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10 || uris.some(u => !acceptableRedirect(u))) return null;
  const methods: string[] = Array.isArray(doc.token_endpoint_auth_methods_supported) ? doc.token_endpoint_auth_methods_supported.map(String) : doc.token_endpoint_auth_method ? [String(doc.token_endpoint_auth_method)] : ['none'];
  if (!methods.includes('none')) return null;
  const name = doc.client_name ? String(doc.client_name).slice(0, 200) : null;
  const uri = typeof doc.client_uri === 'string' ? doc.client_uri.slice(0, 2000) : null;
  const logo = typeof doc.logo_uri === 'string' ? doc.logo_uri.slice(0, 2000) : null;
  const now = nowIso();
  await env.DB.prepare('INSERT INTO oauth_clients (id, kind, name, uri, logo_uri, redirect_uris, created_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, uri = excluded.uri, logo_uri = excluded.logo_uri, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at')
    .bind(url, 'cimd', name, uri, logo, JSON.stringify(uris), cached?.created_at ?? now, now).run();
  return env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(url).first<ClientRow>();
}

function err(status: number, error: string, description: string) {
  return json({ error, error_description: description }, status, { 'cache-control': 'no-store' });
}

export async function handleRegister(req: Request, env: Env): Promise<Response> {
  if (req.method === 'GET') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const ip = req.headers.get('cf-connecting-ip') || '0.0.0.0';
  const since = new Date(Date.now() - 3600_000).toISOString();
  const n = await env.DB.prepare('SELECT COUNT(*) AS c FROM oauth_clients WHERE kind = ? AND register_ip = ? AND created_at > ?').bind('dcr', ip, since).first<{ c: number }>();
  if ((n?.c ?? 0) >= 10) return err(429, 'too_many_requests', 'At most 10 registrations an hour from this address.');
  let b: any; try { b = await req.json(); } catch { return err(400, 'invalid_client_metadata', 'Body must be JSON.'); }
  const uris: string[] = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
  if (!uris.length || uris.length > 10) return err(400, 'invalid_redirect_uri', 'redirect_uris must list 1 to 10 URIs.');
  if (uris.some(u => !acceptableRedirect(u))) return err(400, 'invalid_redirect_uri', 'A redirect URI is not allowed.');
  const name = b.client_name != null ? String(b.client_name).slice(0, 200) : null;
  if (b.client_name != null && !name) return err(400, 'invalid_client_metadata', 'client_name is empty.');
  const uri = b.client_uri != null ? String(b.client_uri).slice(0, 2000) : null;
  const logo = b.logo_uri != null ? String(b.logo_uri).slice(0, 2000) : null;
  const grants = Array.isArray(b.grant_types) ? b.grant_types.map(String) : ['authorization_code', 'refresh_token'];
  const responses = Array.isArray(b.response_types) ? b.response_types.map(String) : ['code'];
  if (grants.some((g: string) => g !== 'authorization_code' && g !== 'refresh_token')) return err(400, 'invalid_client_metadata', 'grant_types must be authorization_code and refresh_token.');
  if (responses.some((g: string) => g !== 'code')) return err(400, 'invalid_client_metadata', 'response_types must be code.');
  const scope = b.scope != null ? String(b.scope).slice(0, 200) : undefined;
  const id = randomToken('', 32);
  const now = nowIso();
  await env.DB.prepare('INSERT INTO oauth_clients (id, kind, name, uri, logo_uri, redirect_uris, created_at, fetched_at, register_ip) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
    .bind(id, 'dcr', name, uri, logo, JSON.stringify(uris), now, ip).run();
  const issued = Math.floor(Date.parse(now) / 1000);
  trace(env, { registration: 'dcr', redirect_uri: uris[0], scope: scope ?? 'read write' });
  // Omit null or empty optional strings. The MCP SDK's Zod schema rejects null (expected string, received null).
  return json({
    client_id: id, client_id_issued_at: issued,
    ...(name ? { client_name: name } : {}),
    ...(uri ? { client_uri: uri } : {}),
    ...(logo ? { logo_uri: logo } : {}),
    redirect_uris: uris, grant_types: grants, response_types: responses,
    ...(scope !== undefined ? { scope } : {}),
    token_endpoint_auth_method: 'none',
    application_type: b.application_type === 'native' ? 'native' : 'web',
  }, 201, { 'cache-control': 'no-store' });
}

const SCOPES = ['read', 'write', 'destructive'] as const;
export function normalizeScope(scope: string | null): { ok: true; scope: string } | { ok: false } {
  const parts = (scope ?? 'read write').split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return { ok: true, scope: 'read write' };
  if (parts.some(p => !SCOPES.includes(p as typeof SCOPES[number]))) return { ok: false };
  const set = new Set(parts);
  if (set.has('destructive')) { set.add('write'); set.add('read'); }
  if (set.has('write')) set.add('read');
  return { ok: true, scope: SCOPES.filter(s => set.has(s)).join(' ') };
}
export function resourceOk(env: Env, resource: string | null): boolean {
  if (!resource) return true;
  const base = origin(env);
  return resource === base || resource === base + '/mcp';
}

export type Authz =
  | { ok: true; client: ClientRow; redirectUri: string; challenge: string; scope: string; state: string; resource: string | null }
  | { ok: false; error: string; description: string; unsafe: boolean; redirect?: string };

/** Validates an authorization request. Unsafe errors must be shown, never redirected. */
export async function readAuthz(env: Env, q: URLSearchParams): Promise<Authz> {
  const clientId = q.get('client_id') ?? '';
  const redirectUri = q.get('redirect_uri') ?? '';
  const client = await loadClient(env, clientId);
  if (!client) return { ok: false, error: 'invalid_client', description: 'Unknown client.', unsafe: true };
  const uris = listed(client);
  if (!checkRedirectUri(redirectUri, uris)) return { ok: false, error: 'invalid_redirect_uri', description: 'This redirect URI is not registered for the client.', unsafe: true };
  const back = (error: string, description: string): Authz => ({ ok: false, error, description, unsafe: false, redirect: withParams(redirectUri, { error, error_description: description, state: q.get('state') ?? '', iss: origin(env) }) });
  if ((q.get('response_type') ?? 'code') !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported.');
  const method = q.get('code_challenge_method');
  const challenge = q.get('code_challenge') ?? '';
  if (method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back('invalid_request', 'code_challenge with S256 is required.');
  const scope = normalizeScope(q.get('scope'));
  if (!scope.ok) return back('invalid_scope', 'Scope must be read, write and destructive.');
  const resource = q.get('resource');
  if (!resourceOk(env, resource)) return back('invalid_target', 'resource must be this instance or its /mcp URL.');
  return { ok: true, client, redirectUri, challenge, scope: scope.scope, state: q.get('state') ?? '', resource };
}

function withParams(uri: string, params: Record<string, string>) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

export async function authorizeRequest(env: Env, user: UserRow, q: URLSearchParams) {
  const a = await readAuthz(env, q);
  if (!a.ok) return a;
  let host = ''; try { host = new URL(a.client.uri || (a.client.kind === 'cimd' ? a.client.id : 'https://invalid')).host; } catch { host = ''; }
  const projects = (await env.DB.prepare('SELECT id, name FROM projects ORDER BY id').all<{ id: number; name: string }>()).results;
  // The screen starts at Read and change, or Read only when the client asked only for read.
  const initial = a.scope === 'read' ? 'read' : 'read write';
  return { ok: true as const, client: { id: a.client.id, name: a.client.name || host || 'An app', host, uri: a.client.uri, unverified: a.client.kind === 'dcr' }, account: { email: user.email, name: user.name }, scope: a.scope, initial, projects, request: q.toString() };
}

export async function decide(env: Env, user: UserRow, body: { request?: string; allow?: boolean; scope?: string; project_id?: number | null }) {
  const q = new URLSearchParams(String(body.request ?? ''));
  const a = await readAuthz(env, q);
  if (!a.ok) throw new HttpError(400, a.error, a.description);
  const iss = origin(env);
  if (!body.allow) return { redirect: withParams(a.redirectUri, { error: 'access_denied', error_description: 'The request was denied.', state: a.state, iss }) };
  const scope = normalizeScope(body.scope ?? a.scope);
  if (!scope.ok) throw new HttpError(400, 'invalid_scope', 'Scope must be read, write and destructive.');
  let projectId: number | null = body.project_id == null || body.project_id === 0 ? null : Number(body.project_id);
  if (projectId != null) {
    const p = await env.DB.prepare('SELECT id FROM projects WHERE id = ?').bind(projectId).first();
    if (!p) throw new HttpError(400, 'invalid_request', 'Unknown project.');
  }
  const grant = await env.DB.prepare('INSERT INTO oauth_grants (user_id, client_id, scope, project_id, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .bind(user.id, a.client.id, scope.scope, projectId, nowIso()).first<{ id: number }>();
  const code = b64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.DB.prepare('INSERT INTO oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256hex(code), grant!.id, a.redirectUri, a.challenge, isoIn(600)).run();
  return { redirect: withParams(a.redirectUri, { code, state: a.state, iss }) };
}

async function form(req: Request) {
  const ct = req.headers.get('content-type') ?? '';
  const text = new TextDecoder().decode(await req.arrayBuffer());
  if (ct.includes('application/json')) { try { return JSON.parse(text); } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(text));
}

export async function handleToken(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const b = await form(req) as Record<string, string>;
  const client = await loadClient(env, b.client_id ?? '');
  if (!client) return err(400, 'invalid_client', 'Unknown client.');
  if (!resourceOk(env, b.resource || null)) return err(400, 'invalid_target', 'resource must be this instance or its /mcp URL.');
  if (b.grant_type === 'authorization_code') return codeGrant(env, client, b);
  if (b.grant_type === 'refresh_token') return refreshGrant(env, client, b);
  return err(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
}
async function codeGrant(env: Env, client: ClientRow, b: Record<string, string>) {
  if (!b.code || !b.redirect_uri || !b.code_verifier) return err(400, 'invalid_request', 'code, redirect_uri and code_verifier are required.');
  const row = await env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').bind(await sha256hex(b.code)).first<{ grant_id: number; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null }>();
  if (!row || row.used_at || row.expires_at < nowIso() || row.redirect_uri !== b.redirect_uri) return err(400, 'invalid_grant', 'This code is unknown, expired or already used.');
  if (await s256(b.code_verifier) !== row.code_challenge) return err(400, 'invalid_grant', 'code_verifier does not match.');
  const grant = await env.DB.prepare('SELECT * FROM oauth_grants WHERE id = ? AND revoked_at IS NULL').bind(row.grant_id).first<{ id: number; client_id: string; scope: string }>();
  if (!grant || grant.client_id !== client.id) return err(400, 'invalid_grant', 'This code is unknown, expired or already used.');
  const spent = await env.DB.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').bind(nowIso(), await sha256hex(b.code)).run();
  if (!spent.meta.changes) return err(400, 'invalid_grant', 'This code is unknown, expired or already used.');
  trace(env, { registration: client.kind, redirect_uri: b.redirect_uri, scope: grant.scope, resource: b.resource ?? '' });
  return issuePair(env, grant.id, grant.scope);
}
async function refreshGrant(env: Env, client: ClientRow, b: Record<string, string>) {
  if (!b.refresh_token) return err(400, 'invalid_request', 'refresh_token is required.');
  const row = await env.DB.prepare('SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = ?').bind(await sha256hex(b.refresh_token), 'refresh').first<{ grant_id: number; expires_at: string; used_at: string | null }>();
  if (!row) return err(400, 'invalid_grant', 'Unknown refresh token.');
  const grant = await env.DB.prepare('SELECT * FROM oauth_grants WHERE id = ?').bind(row.grant_id).first<{ id: number; client_id: string; scope: string; revoked_at: string | null }>();
  if (!grant || grant.client_id !== client.id) return err(400, 'invalid_grant', 'Unknown refresh token.');
  if (row.used_at || grant.revoked_at) {
    await env.DB.prepare('UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(nowIso(), grant.id).run();
    return err(400, 'invalid_grant', 'This refresh token was already used. The grant has been revoked.');
  }
  if (row.expires_at < nowIso()) return err(400, 'invalid_grant', 'This refresh token has expired.');
  let scope = grant.scope;
  if (b.scope) {
    const next = normalizeScope(b.scope);
    if (!next.ok) return err(400, 'invalid_scope', 'Scope must be read, write and destructive.');
    const have = new Set(grant.scope.split(' '));
    if (next.scope.split(' ').some(s => !have.has(s))) return err(400, 'invalid_scope', 'A refresh cannot add scopes.');
    scope = next.scope;
    await env.DB.prepare('UPDATE oauth_grants SET scope = ? WHERE id = ?').bind(scope, grant.id).run();
  }
  const spent = await env.DB.prepare('UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(nowIso(), await sha256hex(b.refresh_token)).run();
  if (!spent.meta.changes) {
    await env.DB.prepare('UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(nowIso(), grant.id).run();
    return err(400, 'invalid_grant', 'This refresh token was already used. The grant has been revoked.');
  }
  return issuePair(env, grant.id, scope);
}
async function issuePair(env: Env, grantId: number, scope: string) {
  const access = randomToken('pho_', 43);
  const refresh = randomToken('phr_', 43);
  await env.DB.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256hex(access), grantId, 'access', isoIn(3600)).run();
  await env.DB.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256hex(refresh), grantId, 'refresh', isoIn(30 * 86400)).run();
  await env.DB.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').bind(nowIso(), grantId).run();
  return json({ access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope }, 200, { 'cache-control': 'no-store' });
}

export async function handleRevoke(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const b = await form(req) as Record<string, string>;
  if (b.token) {
    const row = await env.DB.prepare('SELECT grant_id FROM oauth_tokens WHERE token_hash = ?').bind(await sha256hex(b.token)).first<{ grant_id: number }>();
    if (row) await env.DB.prepare('UPDATE oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?').bind(nowIso(), row.grant_id).run();
  }
  return new Response(null, { status: 200, headers: { 'cache-control': 'no-store' } });
}

export type McpPrincipal = { user: UserRow; via: 'key' | 'oauth'; principal: string; scope: Set<string>; projectId: number | null; clientName: string | null; keyId?: number; grantId?: number };

export async function authenticateMcp(env: Env, token: string): Promise<McpPrincipal | null> {
  if (token.startsWith('phx_')) {
    const k = await env.DB.prepare('SELECT id, user_id FROM personal_api_keys WHERE key_hash = ?').bind(await sha256hex(token)).first<{ id: number; user_id: number }>();
    if (!k) return null;
    await env.DB.prepare('UPDATE personal_api_keys SET last_used_at = ? WHERE id = ?').bind(nowIso(), k.id).run();
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(k.user_id).first<UserRow>();
    if (!user || !allowedEmail(env, user.email)) return null;
    return { user, via: 'key', principal: `key:${k.id}`, scope: new Set(['read', 'write', 'destructive']), projectId: null, clientName: 'personal key', keyId: k.id };
  }
  if (!token.startsWith('pho_')) return null;
  const row = await env.DB.prepare(`SELECT t.grant_id, t.expires_at, g.user_id, g.scope, g.project_id, g.revoked_at, c.name AS client_name
    FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN oauth_clients c ON c.id = g.client_id
    WHERE t.token_hash = ? AND t.kind = 'access'`).bind(await sha256hex(token)).first<{ grant_id: number; expires_at: string; user_id: number; scope: string; project_id: number | null; revoked_at: string | null; client_name: string | null }>();
  if (!row || row.revoked_at || row.expires_at < nowIso()) return null;
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(row.user_id).first<UserRow>();
  if (!user || !allowedEmail(env, user.email)) return null;
  await env.DB.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').bind(nowIso(), row.grant_id).run();
  return { user, via: 'oauth', principal: `grant:${row.grant_id}`, scope: new Set(row.scope.split(' ').filter(Boolean)), projectId: row.project_id, clientName: row.client_name, grantId: row.grant_id };
}

export async function listGrants(env: Env, userId: number) {
  return (await env.DB.prepare(`SELECT g.id, g.scope, g.project_id, g.created_at, g.last_used_at, c.name, c.kind, c.uri, p.name AS project_name
    FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id LEFT JOIN projects p ON p.id = g.project_id
    WHERE g.user_id = ? AND g.revoked_at IS NULL ORDER BY g.id DESC`).bind(userId).all()).results;
}
export async function revokeGrant(env: Env, userId: number, id: number) {
  const r = await env.DB.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').bind(nowIso(), id, userId).run();
  if (!r.meta.changes) throw new HttpError(404, 'not_found');
  return { ok: true };
}
export async function grantAudit(env: Env, userId: number, id: number) {
  const g = await env.DB.prepare('SELECT id FROM oauth_grants WHERE id = ? AND user_id = ?').bind(id, userId).first();
  if (!g) throw new HttpError(404, 'not_found');
  return (await env.DB.prepare('SELECT id, client, project_id, operation, target, class, ok, at FROM mcp_audit WHERE principal = ? ORDER BY id DESC LIMIT 50').bind(`grant:${id}`).all()).results;
}

export function protectedResource(env: Env, appName: string, resource: string) {
  return { resource, authorization_servers: [origin(env)], scopes_supported: ['read', 'write', 'destructive'], bearer_methods_supported: ['header'], resource_name: appName };
}
export function authorizationServer(env: Env) {
  const base = origin(env);
  return { issuer: base, authorization_endpoint: base + '/oauth/authorize', token_endpoint: base + '/oauth/token', revocation_endpoint: base + '/oauth/revoke', registration_endpoint: base + '/oauth/register', scopes_supported: ['read', 'write', 'destructive'], response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true };
}
export function wwwAuthenticate(env: Env, invalid = false) {
  const base = origin(env);
  return `Bearer ${invalid ? 'error="invalid_token", ' : ''}resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="read write destructive"`;
}
