// End to end against a running instance (npm run dev): official MCP client, a personal key,
// one plot, and the OAuth consent screen in Chromium.
//   SITE=http://localhost:8787 E2E_EMAIL=… E2E_PASSWORD=… npm run e2e:mcp
import { chromium } from 'playwright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const SITE = (process.env.SITE ?? 'http://localhost:8787').replace(/\/$/, '');
const EMAIL = process.env.E2E_EMAIL ?? 'e2e-mcp@example.com';
const PASSWORD = process.env.E2E_PASSWORD ?? 'correct horse battery';
let cookie = '';
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' ' + JSON.stringify(detail)}`); if (!ok) failures++; };

async function api(path: string, method = 'GET', body?: unknown): Promise<any> {
  const r = await fetch(SITE + path, { method, headers: { origin: SITE, cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${method} ${path} ${r.status} ${JSON.stringify(data)}`), { status: r.status });
  return data;
}

try { await api('/api/signup', 'POST', { email: EMAIL, password: PASSWORD, name: 'MCP e2e' }); } catch (e: any) { if (e.status !== 403 && e.status !== 409) throw e; }
await api('/api/login', 'POST', { email: EMAIL, password: PASSWORD });
const project = await api('/api/projects', 'POST', { name: `mcp ${new Date().toISOString()}`, timezone: 'UTC' });
const { key } = await api('/api/personal_api_keys', 'POST', { label: 'e2e' });

const transport = new StreamableHTTPClientTransport(new URL(SITE + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${key}` } } });
const client = new Client({ name: 'e2e', version: '0.7.1' });
await client.connect(transport);
try {
  const tools = await client.listTools();
  check('15 tools', tools.tools.length === 15, tools.tools.map(t => t.name));
  const projects = await client.callTool({ name: 'list_projects', arguments: {} }) as any;
  check('list_projects', (projects.structuredContent?.results ?? []).some((r: any) => r.id === project.id));
  const plotted = await client.callTool({ name: 'plot', arguments: { project_id: project.id, source: 'data', columns: ['day', 'n'], rows: [['Mon', 2], ['Tue', 5]], chart: { type: 'line', title: 'Signups' } } }) as any;
  check('plot text first', plotted.content?.[0]?.type === 'text' && String(plotted.content[0].text).includes(plotted.structuredContent?.url));
  check('plot png', plotted.content?.some((c: any) => c.type === 'image' && c.mimeType === 'image/png'));
  const png = await fetch(plotted.structuredContent.png_url, { headers: { cookie } });
  check('png route', png.status === 200 && (png.headers.get('content-type') ?? '').includes('image/png'));
} finally { await client.close(); }

const reg = await (await fetch(SITE + '/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [SITE + '/oauth/done'], client_name: 'E2E agent' }) })).json() as any;
const verifier = 'e2e-verifier-e2e-verifier-e2e-verifier-e2e';
const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: SITE + '/oauth/done', code_challenge: challenge, code_challenge_method: 'S256', scope: 'read write destructive', state: 'e2e' });
const browser = await chromium.launch();
const ctx = await browser.newContext();
await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), url: SITE }]);
const page = await ctx.newPage();
await page.goto(SITE + '/oauth/authorize?' + q);
await page.getByRole('button', { name: 'Allow' }).click();
await page.waitForURL(/code=/);
const code = new URL(page.url()).searchParams.get('code');
check('consent redirect', !!code && new URL(page.url()).searchParams.get('iss') === SITE);
await browser.close();
const token = await (await fetch(SITE + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code: code!, redirect_uri: SITE + '/oauth/done', client_id: reg.client_id, code_verifier: verifier }) })).json() as any;
check('access token', typeof token.access_token === 'string' && token.access_token.startsWith('pho_'));
const grants = await api('/api/oauth/grants');
check('connected app', grants.some((g: any) => g.name === 'E2E agent'));

if (failures) { console.log(`${failures} failed`); process.exit(1); }
console.log('e2e mcp ok');
