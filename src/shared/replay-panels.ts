// Console and network rows from rrweb plugin events. The same function the recording screen uses (app.ts replayPage).
export type ConsoleRow = { t: number; level: string; text: string };
export type NetworkRow = { t: number; method: string; status: string | number; url: string; ms: number | null; type: string; size: number | null };

/** Pull `rrweb/console@1` and `rrweb/network@1` plugin events out of a snapshot page. Appends to the arrays it is given. */
export function collectPanels(evs: any[], logs: ConsoleRow[] = [], reqs: NetworkRow[] = []) {
  for (const e of evs) {
    if (e.type !== 6) continue;
    if (e.data?.plugin === 'rrweb/console@1') logs.push({ t: e.timestamp, level: e.data.payload?.level ?? 'log', text: (e.data.payload?.payload ?? []).map((x: string) => { try { const v = JSON.parse(x); return typeof v === 'string' ? v : JSON.stringify(v); } catch { return x; } }).join(' ') });
    if (e.data?.plugin === 'rrweb/network@1') for (const r of e.data.payload?.requests ?? []) reqs.push({ t: r.timestamp ?? e.timestamp, method: r.method ?? 'GET', status: r.status ?? r.responseStatus ?? '', url: r.name ?? r.url ?? '', ms: r.duration != null ? Math.round(r.duration) : null, type: r.initiatorType ?? '', size: r.transferSize ?? r.encodedBodySize ?? null });
  }
  return { logs, reqs };
}
