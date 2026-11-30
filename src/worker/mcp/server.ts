// POST /mcp: one JSON-RPC message, JSON only, revisions 2024-11-05 through 2026-07-28 (R33, protocol.md section 23).
import { Env, json, origin } from '../env';
import { authenticateMcp, wwwAuthenticate, type McpPrincipal } from '../oauth';
import { trace } from './trace';
import { INSTRUCTIONS, PROMPTS, QUERY_DOCS, SQL_DOCS, promptText } from './prompts';
import { callTool, toolList, type McpAuth } from './tools';
import { readPlot } from '../plots';
import ui from '../ui.gen';

export const SERVER_VERSION = '0.7.1';
export const PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'];
const SERVER_INFO = { name: '', version: SERVER_VERSION };
const MAX_BODY = 32 * 1024 * 1024;

const rpc = (id: unknown, result: unknown, extra: Record<string, string> = {}) => json({ jsonrpc: '2.0', id: id ?? null, result }, 200, extra);
const rpcError = (id: unknown, code: number, message: string, data?: unknown) => json({ jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } });

export async function handleMcp(req: Request, env: Env, url: URL, demo: boolean, ectx?: ExecutionContext): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const len = Number(req.headers.get('content-length') || 0);
  if (len > MAX_BODY) return json({ error: 'payload_too_large' }, 413);
  const originHeader = req.headers.get('origin');
  if (originHeader && originHeader !== origin(env)) return json({ error: 'bad_origin', detail: 'Origin does not match SITE_URL.' }, 403);
  if (demo && env.PUBLIC_DEMO !== '1') return json({ error: 'not_found' }, 404);
  const headerVersion = req.headers.get('mcp-protocol-version');
  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: 'payload_too_large' }, 413);
  let body: any;
  try { body = JSON.parse(raw); } catch { return rpcError(null, -32700, 'Parse error'); }
  // A batch is not a request this server can run, with or without a credential (protocol.md section 23).
  if (Array.isArray(body)) return rpcError(null, -32600, 'Batch requests are not supported');
  let auth: McpAuth | null = null;
  if (!demo) {
    const header = req.headers.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const principal: McpPrincipal | null = token ? await authenticateMcp(env, token) : null;
    if (!principal) return json({ error: token ? 'invalid_token' : 'unauthenticated', detail: 'Send a personal API key or an OAuth access token.' }, 401, { 'www-authenticate': wwwAuthenticate(env, !!token) });
    auth = principal;
  } else {
    const ip = req.headers.get('cf-connecting-ip') || '0.0.0.0';
    auth = { user: { id: 0, email: '', name: 'Demo', pw_hash: '', pw_salt: '', created_at: '' }, via: 'demo', principal: `ip:${ip}`, scope: new Set(['read']), projectId: null, clientName: 'demo', demo: true };
  }
  if (!body || body.jsonrpc !== '2.0' || typeof body.method !== 'string') return rpcError(body?.id ?? null, -32600, 'Invalid request');
  const metaVersion = body.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  let version = '2025-03-26';
  if (metaVersion !== undefined) {
    if (metaVersion !== '2026-07-28') return rpcError(body.id ?? null, -32022, 'UnsupportedProtocolVersion', { supported: PROTOCOL_VERSIONS });
    version = '2026-07-28';
  } else if (headerVersion) {
    if (!PROTOCOL_VERSIONS.includes(headerVersion)) return json({ error: 'unsupported_protocol_version', supported: PROTOCOL_VERSIONS }, 400);
    version = headerVersion;
  }
  if (body.id === undefined || body.method.startsWith('notifications/')) {
    trace(env, { method: body.method, path: url.pathname, ua: req.headers.get('user-agent'), protocol: version });
    return new Response(null, { status: 202 });
  }
  SERVER_INFO.name = ui.appName;
  trace(env, { method: body.method, path: url.pathname, ua: req.headers.get('user-agent'), protocol: version, capabilities: body.params?.capabilities, clientInfo: body.params?.clientInfo });
  const id = body.id;
  if (body.method === 'initialize') {
    const asked = String(body.params?.protocolVersion ?? '');
    const protocolVersion = PROTOCOL_VERSIONS.includes(asked) ? asked : '2025-11-25';
    return rpc(id, decorate(version, { protocolVersion, capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } }, serverInfo: { name: ui.appName, version: SERVER_VERSION }, instructions: INSTRUCTIONS }));
  }
  if (body.method === 'ping') return rpc(id, decorate(version, {}));
  if (body.method === 'server/discover') return rpc(id, decorate(version, { protocolVersions: PROTOCOL_VERSIONS, serverInfo: { name: ui.appName, version: SERVER_VERSION }, instructions: INSTRUCTIONS, capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } } }));
  if (body.method === 'tools/list') return rpc(id, decorate(version, { tools: toolList(demo) }, true));
  if (body.method === 'tools/call') {
    const name = String(body.params?.name ?? '');
    const args = body.params?.arguments ?? {};
    const result = await callTool(env, auth!, name, args, { version, meta: body.params?._meta, ip: req.headers.get('cf-connecting-ip') || '0.0.0.0', wait: ectx });
    return rpc(id, decorate(version, result));
  }
  if (body.method === 'resources/list') return rpc(id, decorate(version, { resources: [{ uri: 'analytics://docs/query', name: 'Query guide', mimeType: 'text/markdown' }, { uri: 'analytics://docs/sql', name: 'SQL guide', mimeType: 'text/markdown' }] }, true));
  if (body.method === 'resources/templates/list') return rpc(id, decorate(version, { resourceTemplates: [{ uriTemplate: 'analytics://projects/{id}/schema', name: 'Project schema', mimeType: 'application/json' }, { uriTemplate: 'analytics://docs/{topic}', name: 'Docs', mimeType: 'text/markdown' }, { uriTemplate: 'analytics://projects/{id}/plots/{plot_id}', name: 'Plot', mimeType: 'image/png' }] }, true));
  if (body.method === 'resources/read') return rpc(id, decorate(version, await readResource(env, auth!, String(body.params?.uri ?? ''))));
  if (body.method === 'prompts/list') return rpc(id, decorate(version, { prompts: PROMPTS.map(p => ({ name: p.name, title: p.title, description: p.description, arguments: p.args.map(x => ({ name: x.name, description: x.description, required: !!x.required })) })) }, true));
  if (body.method === 'prompts/get') {
    const name = String(body.params?.name ?? '');
    const args = body.params?.arguments ?? {};
    const text = promptText(name, args);
    if (text == null) return rpcError(id, -32602, 'Unknown prompt');
    return rpc(id, decorate(version, { description: PROMPTS.find(p => p.name === name)!.description, messages: [{ role: 'user', content: { type: 'text', text } }] }));
  }
  return rpcError(id, -32601, 'Method not found');
}

function decorate(version: string, result: any, list = false) {
  if (version !== '2026-07-28') {
    if (result && typeof result === 'object') { delete result.resultType; delete result.ttlMs; delete result.cacheScope; }
    return result;
  }
  const out = { ...result, resultType: result.resultType ?? 'complete', _meta: { ...(result._meta ?? {}), 'io.modelcontextprotocol/serverInfo': { name: SERVER_INFO.name, version: SERVER_VERSION } } };
  if (list) { out.ttlMs = 60_000; out.cacheScope = 'private'; }
  return out;
}

async function readResource(env: Env, auth: McpAuth, uri: string) {
  if (uri === 'analytics://docs/query' || uri === 'analytics://docs/sql') {
    return { contents: [{ uri, mimeType: 'text/markdown', text: uri.endsWith('sql') ? SQL_DOCS : QUERY_DOCS }] };
  }
  const schema = /^analytics:\/\/projects\/(\d+)\/schema$/.exec(uri);
  if (schema) {
    const result = await callTool(env, auth, 'get_schema', { project_id: Number(schema[1]) }, { version: '2025-03-26', meta: {}, ip: '' });
    return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result.structuredContent ?? {}) }] };
  }
  const plot = /^analytics:\/\/projects\/(\d+)\/plots\/([^/]+)$/.exec(uri);
  if (plot) {
    const pid = +plot[1];
    if (auth.projectId && auth.projectId !== pid) return { contents: [{ uri, mimeType: 'text/plain', text: 'No such plot.' }], isError: true };
    const project = await env.DB.prepare('SELECT public_demo FROM projects WHERE id = ?').bind(pid).first<{ public_demo?: number }>();
    if (!project || (auth.demo && !project.public_demo)) return { contents: [{ uri, mimeType: 'text/plain', text: 'No such plot.' }], isError: true };
    const rec = await readPlot(env, pid, plot[2]);
    if (!rec) return { contents: [{ uri, mimeType: 'text/plain', text: 'No such plot.' }], isError: true };
    const png = await env.REPLAY.get(`plots/${plot[1]}/${plot[2]}/chart.png`);
    const bytes = png ? new Uint8Array(await png.arrayBuffer()) : new Uint8Array();
    let b64 = ''; for (let i = 0; i < bytes.length; i += 8192) b64 += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { contents: [{ uri, mimeType: 'image/png', blob: btoa(b64) }, { uri: uri + '.json', mimeType: 'application/json', text: JSON.stringify({ ...rec, rows: rec.rows.slice(0, 500) }) }] };
  }
  return { contents: [{ uri, mimeType: 'text/plain', text: 'No such resource.' }], isError: true };
}
