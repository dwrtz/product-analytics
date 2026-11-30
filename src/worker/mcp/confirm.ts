// Confirmation tokens for destructive and live-traffic MCP calls (R37).
import { Env, isoIn, nowIso } from '../env';

const te = new TextEncoder();
export const b64url = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export async function sha256hex(s: string) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', te.encode(s)))].map(x => x.toString(16).padStart(2, '0')).join('');
}
/** Canonical JSON: object keys sorted, so the same arguments hash the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return '{' + Object.keys(o).sort().filter(k => k !== 'confirm_token' && k !== 'confirm_name').map(k => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}
export function newToken(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function issueConfirm(env: Env, principal: string, operation: string, args: unknown) {
  const token = newToken();
  await env.DB.prepare('INSERT INTO mcp_confirmations (token_hash, principal, operation, args_hash, expires_at) VALUES (?, ?, ?, ?, ?)')
    .bind(await sha256hex(token), principal, operation, await sha256hex(canonical(args)), isoIn(300)).run();
  return token;
}

/** Checks a confirmation token. On success it is spent. */
export async function takeConfirm(env: Env, principal: string, operation: string, args: unknown, token: string): Promise<'ok' | 'confirmation_used' | 'confirmation_invalid'> {
  if (!token || token.length < 40) return 'confirmation_invalid';
  const row = await env.DB.prepare('SELECT * FROM mcp_confirmations WHERE token_hash = ?').bind(await sha256hex(token)).first<{ principal: string; operation: string; args_hash: string; expires_at: string; used_at: string | null }>();
  if (!row || row.principal !== principal || row.operation !== operation || row.expires_at < nowIso()) return 'confirmation_invalid';
  if (row.used_at) return 'confirmation_used';
  if (row.args_hash !== await sha256hex(canonical(args))) return 'confirmation_invalid';
  const r = await env.DB.prepare('UPDATE mcp_confirmations SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').bind(nowIso(), await sha256hex(token)).run();
  if (!r.meta.changes) return 'confirmation_used';
  return 'ok';
}
