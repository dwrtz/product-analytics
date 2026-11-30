// Chart bytes, PNG and the plot tool (tasks 48 and 49).
import { describe, it, expect } from 'vitest';
import { renderChart } from '../src/shared/chart';
import models from './fixtures/charts/models.json';
import lineLight from './fixtures/charts/line-light.svg?raw';
import lineDark from './fixtures/charts/line-dark.svg?raw';
import areaLight from './fixtures/charts/area-light.svg?raw';
import barLight from './fixtures/charts/bar-light.svg?raw';
import stackedLight from './fixtures/charts/stacked_bar-light.svg?raw';
import hbarLight from './fixtures/charts/hbar-light.svg?raw';
import numberLight from './fixtures/charts/number-light.svg?raw';
import funnelLight from './fixtures/charts/funnel-light.svg?raw';
import retentionLight from './fixtures/charts/retention-light.svg?raw';
import scatterLight from './fixtures/charts/scatter-light.svg?raw';
import tableLight from './fixtures/charts/table-light.svg?raw';
import areaDark from './fixtures/charts/area-dark.svg?raw';
import barDark from './fixtures/charts/bar-dark.svg?raw';
import stackedDark from './fixtures/charts/stacked_bar-dark.svg?raw';
import hbarDark from './fixtures/charts/hbar-dark.svg?raw';
import numberDark from './fixtures/charts/number-dark.svg?raw';
import funnelDark from './fixtures/charts/funnel-dark.svg?raw';
import retentionDark from './fixtures/charts/retention-dark.svg?raw';
import scatterDark from './fixtures/charts/scatter-dark.svg?raw';
import tableDark from './fixtures/charts/table-dark.svg?raw';
import { call, mcpClient, owner, personalKey } from './mcp-helpers';

const files: Record<string, string> = {
  'line-light': lineLight, 'line-dark': lineDark, 'area-light': areaLight, 'area-dark': areaDark,
  'bar-light': barLight, 'bar-dark': barDark, 'stacked_bar-light': stackedLight, 'stacked_bar-dark': stackedDark,
  'hbar-light': hbarLight, 'hbar-dark': hbarDark, 'number-light': numberLight, 'number-dark': numberDark,
  'funnel-light': funnelLight, 'funnel-dark': funnelDark, 'retention-light': retentionLight, 'retention-dark': retentionDark,
  'scatter-light': scatterLight, 'scatter-dark': scatterDark, 'table-light': tableLight, 'table-dark': tableDark,
};

describe('charts', () => {
  it('draws each type and theme as the stored fixture', () => {
    for (const [name, model] of Object.entries(models)) {
      for (const theme of ['light', 'dark'] as const) {
        expect(renderChart({ ...(model as object), theme } as any), `${name}-${theme}`).toBe(files[`${name}-${theme}`]);
      }
    }
  });
});

describe('plot tool', () => {
  it('returns text first, then a PNG and links, and save_plot makes a SQL chart', async () => {
    const { cookie, p } = await owner('Plots');
    const key = await personalKey(cookie);
    const client = await mcpClient(key);
    try {
      const plotted = await client.callTool({ name: 'plot', arguments: { project_id: p.id, source: 'data', columns: ['day', 'n'], rows: [['Mon', 2], ['Tue', 5]], chart: { type: 'line', title: 'Signups' } } }) as any;
      expect(plotted.content[0].type).toBe('text');
      expect(plotted.content[0].text).toContain(plotted.structuredContent.url);
      expect(plotted.content[0].text).toContain(plotted.structuredContent.png_url);
      expect(plotted.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
      expect(atob(plotted.content[1].data).slice(0, 8)).toBe('\x89PNG\r\n\x1a\n');
      expect(plotted.content.some((c: any) => c.type === 'resource_link')).toBe(true);
      const png = await call(plotted.structuredContent.png_url, { cookie });
      expect(png.headers.get('content-type')).toContain('image/png');
      const saved = await client.callTool({ name: 'save_plot', arguments: { project_id: p.id, plot_id: plotted.structuredContent.plot_id, name: 'Saved signups', new_dashboard: 'From the agent' } }) as any;
      expect(saved.structuredContent.insight.query.kind).toBe('StaticChart');
      expect(saved.structuredContent.dashboard.name).toBe('From the agent');
      const dash = await (await call(`/api/projects/${p.id}/dashboards/${saved.structuredContent.dashboard.id}`, { cookie })).json() as any;
      expect(dash.insights[0].query.kind).toBe('StaticChart');
      const sql = await client.callTool({ name: 'plot', arguments: { project_id: p.id, source: 'sql', sql: "SELECT event, count() AS n FROM events GROUP BY event" } }) as any;
      const savedSql = await client.callTool({ name: 'save_plot', arguments: { project_id: p.id, plot_id: sql.structuredContent.plot_id, name: 'SQL signups' } }) as any;
      expect(savedSql.structuredContent.insight.query.kind).toBe('SQLChart');
    } finally { await client.close(); }
  });
});
