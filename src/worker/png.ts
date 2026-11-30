// SVG to PNG with resvg-wasm and the bundled OFL font (R35). Initialized once per isolate. Rendered at 2×.
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import regular from './fonts/SourceSans3-Regular.ttf';
import bold from './fonts/SourceSans3-Bold.ttf';

let ready: Promise<void> | null = null;
function init() { ready ??= initWasm(wasm); return ready; }

export async function svgToPng(svg: string, width: number): Promise<Uint8Array> {
  await init();
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: Math.max(1, Math.round(width * 2)) }, font: { fontBuffers: [new Uint8Array(regular), new Uint8Array(bold)], defaultFontFamily: 'Source Sans 3', sansSerifFamily: 'Source Sans 3' } });
  try { return resvg.render().asPng(); }
  finally { resvg.free(); }
}
