// MCP_TRACE request log (R38). Tokens, codes, verifiers and secrets are removed before anything is written.
import { Env } from '../env';

const SECRET = /("(?:access_token|refresh_token|code|code_verifier|code_challenge|confirm_token|token|client_secret|authorization|password|api_key|key)"\s*:\s*")[^"]+/gi;
const BEARER = /(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi;
const TOKENISH = /\b(phx_|pho_|phr_|phc_)[A-Za-z0-9]+/g;

export function stripSecrets(s: string): string {
  return s.replace(SECRET, '$1[redacted]').replace(BEARER, '$1[redacted]').replace(TOKENISH, '$1[redacted]');
}

export function trace(env: Env, rec: Record<string, unknown>) {
  if (env.MCP_TRACE !== '1') return;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined) continue;
    if (/token|secret|verifier|password|authorization|code/i.test(k)) continue;
    clean[k] = typeof v === 'string' ? stripSecrets(v).slice(0, 500) : v;
  }
  console.log('mcp_trace', JSON.stringify(clean));
}
