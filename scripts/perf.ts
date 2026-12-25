// npm run perf -- [url] [--objects 2000] [--runs 3] [--headed]
//
// Section 8's performance script: seeds a board with 2,000 objects through the public API, then measures in a real
// browser (Edge on Windows, Chromium elsewhere) the load time, from navigation to the first complete draw (the canvas
// records it as data-first-draw-ms), and frame times while panning: with every object in view, and zoomed in to 100%.
// Targets: load under 2 s, p95 frame time under 20 ms. Run it against `npm start` (the production build), never the
// dev server. The server needs EVAL_MODE=true (the .env.example default), to create the test board.

import os from 'node:os';
import { chromium } from '@playwright/test';

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => {
  const at = args.indexOf(name);
  return at >= 0 ? Number(args[at + 1]) : fallback;
};
const base = new URL(args.find((arg) => /^https?:\/\//.test(arg)) ?? 'http://localhost:4000').origin;
const OBJECTS = option('--objects', 2000);
const RUNS = option('--runs', 3);
const HEADED = args.includes('--headed');
const TARGET_LOAD_MS = 2000;
const TARGET_P95_MS = 20;

const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? Number.NaN;
};
const round = (value: number) => Math.round(value * 10) / 10;
const median = (values: number[]) => percentile(values, 0.5);

/**
 * Pans with a wheel event on every animation frame for 3 seconds and records the time between frames (what people
 * see) and the canvas's own paint time per frame. Plain JavaScript text, so tsx's build helpers never reach the page.
 */
const PAN_FOR_3_SECONDS = `(async () => {
  const host = document.querySelector('[data-testid="canvas"]');
  const rect = host.getBoundingClientRect();
  const intervals = [];
  const paints = [];
  const drawn = [];
  let frame = 0;
  let last = performance.now();
  const end = last + 3000;
  await new Promise((resolve) => {
    function step(now) {
      intervals.push(now - last);
      last = now;
      paints.push(Number(host.dataset.frameMs));
      drawn.push(Number(host.dataset.rendered));
      // Back and forth, so the board stays in view the whole time.
      const sign = Math.floor(frame++ / 20) % 2 === 0 ? 1 : -1;
      host.dispatchEvent(new WheelEvent('wheel', {
        deltaX: 12 * sign, deltaY: 5 * sign, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
        bubbles: true, cancelable: true,
      }));
      if (now < end) requestAnimationFrame(step); else resolve();
    }
    requestAnimationFrame(step);
  });
  const average = drawn.reduce((sum, n) => sum + n, 0) / Math.max(1, drawn.length);
  return { intervals: intervals.slice(2), paints: paints.slice(2), rendered: Math.round(average) };
})()`;

async function main() {
  // The production build only: the dev server's on-the-fly modules would measure Vite, not Mirro.
  const home = await (await fetch(base)).text().catch(() => '');
  if (home.includes('/@vite/client'))
    throw new Error(`${base} is the Vite dev server. Run npm start and measure that.`);
  const ready = await fetch(`${base}/readyz`).catch(() => null);
  if (!ready?.ok) throw new Error(`${base} is not ready. Start it with npm start.`);

  const session = (await (await fetch(`${base}/api/eval/session`, { method: 'POST' })).json()) as {
    board_id: string;
    editor_token: string;
  };
  if (!session.board_id) throw new Error('could not create a test board: is EVAL_MODE=true in .env?');

  // --- seed ----------------------------------------------------------------------------------------------------
  console.log(`Seeding ${OBJECTS} objects on a test board at ${base} ...`);
  const seedStarted = performance.now();
  const post = async (body: Record<string, unknown>) => {
    const response = await fetch(`${base}/api/boards/${session.board_id}/objects`, {
      method: 'POST',
      headers: { authorization: `Bearer ${session.editor_token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`seeding failed: ${response.status} ${await response.text()}`);
    return ((await response.json()) as { id: string }).id;
  };
  const columns = Math.ceil(Math.sqrt(OBJECTS * 1.6));
  const words = 'idea retro action risk goal customer flow review launch metric question decision'.split(' ');
  const specs = Array.from({ length: OBJECTS }, (_, i) => {
    const x = (i % columns) * 220;
    const y = Math.floor(i / columns) * 200;
    const text = Array.from({ length: 2 + (i % 9) }, (_, w) => words[(i + w) % words.length]).join(' ');
    const kind = i % 20;
    if (kind < 12)
      return { type: 'sticky', x, y, w: 160, h: 160, text, color: ['yellow', 'blue', 'green', 'pink'][i % 4] };
    if (kind < 15) return { type: 'rect', x, y, w: 180, h: 110, text: words[i % words.length] };
    if (kind < 17) return { type: 'ellipse', x, y, w: 170, h: 110, text: words[i % words.length] };
    if (kind < 18) return { type: 'text', x, y, w: 200, h: 40, text };
    if (kind < 19) return { type: 'frame', x: x - 10, y: y - 30, w: 420, h: 380, text: `Area ${i}` };
    return { type: 'connector', x, y: y + 80, w: 220, h: 0, text: '' };
  });
  const queue = specs.entries();
  await Promise.all(
    Array.from({ length: 32 }, async () => {
      for (const [, spec] of queue) await post(spec);
    }),
  );
  const seedMs = performance.now() - seedStarted;

  // --- load ----------------------------------------------------------------------------------------------------
  const browser = await chromium.launch({
    headless: !HEADED,
    ...(process.platform === 'win32' ? { channel: 'msedge' } : {}),
  });
  const link = `${base}/board/${session.board_id}#token=${session.editor_token}`;
  const cold: number[] = [];
  let rendered = 0;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  let page = await context.newPage();
  const firstDraw = async () => {
    const canvas = page.getByTestId('canvas');
    await page.waitForFunction(
      `document.querySelector('[data-testid="canvas"]')?.dataset.firstDrawMs !== undefined`,
      undefined,
      { timeout: 60_000 },
    );
    rendered = Number(await canvas.getAttribute('data-rendered'));
    return Number(await canvas.getAttribute('data-first-draw-ms'));
  };
  for (let run = 0; run < RUNS; run++) {
    // Each cold run is a fresh browser context: no HTTP cache, no copy of the board on the device.
    const fresh = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    page = await fresh.newPage();
    await page.goto(link);
    cold.push(await firstDraw());
    await fresh.close();
  }
  page = await context.newPage();
  await page.goto(link);
  await firstDraw();
  await page.reload(); // warm: files cached, the board's copy on this device
  const warm = await firstDraw();

  // --- panning -------------------------------------------------------------------------------------------------
  const pan = async () =>
    (await page.evaluate(PAN_FOR_3_SECONDS)) as { intervals: number[]; paints: number[]; rendered: number };
  const allInView = await pan(); // the fitted view shows every object
  await page.getByTestId('canvas').focus();
  await page.keyboard.press('Control+0'); // 100%: most objects are culled
  const zoomedIn = await pan();
  const browserVersion = browser.version();
  await browser.close();

  // --- report --------------------------------------------------------------------------------------------------
  const cpus = os.cpus();
  const loadMs = median(cold);
  const rows = [
    ['All objects in view', allInView],
    ['Zoomed in to 100%', zoomedIn],
  ] as const;
  console.log(`\nMirro performance (${OBJECTS} objects)`);
  console.log(
    `Machine: ${cpus[0]?.model?.trim()} (${cpus.length} threads), ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()}`,
  );
  console.log(
    `Browser: ${process.platform === 'win32' ? 'Edge' : 'Chromium'} ${browserVersion}${HEADED ? '' : ' (headless)'} · Node ${process.version}`,
  );
  console.log(`Seeding through the API: ${round(seedMs / 1000)} s\n`);
  console.log('| Measure | Result | Target |');
  console.log('|---|---|---|');
  console.log(
    `| Load, navigation to first complete draw (median of ${RUNS} cold) | ${Math.round(loadMs)} ms (runs: ${cold.join(', ')} ms; ${rendered} drawn) | < ${TARGET_LOAD_MS} ms ${loadMs < TARGET_LOAD_MS ? 'met' : 'MISSED'} |`,
  );
  console.log(`| Load, warm reload | ${warm} ms | |`);
  for (const [label, result] of rows) {
    const p95 = percentile(result.intervals, 0.95);
    console.log(
      `| Panning, ${label.toLowerCase()} (${result.rendered} drawn on average): frame time p50 / p95 / max | ${round(median(result.intervals))} / ${round(p95)} / ${round(Math.max(...result.intervals))} ms (paint p95 ${round(percentile(result.paints, 0.95))} ms, ${result.intervals.length} frames) | p95 < ${TARGET_P95_MS} ms ${p95 < TARGET_P95_MS ? 'met' : 'MISSED'} |`,
    );
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
