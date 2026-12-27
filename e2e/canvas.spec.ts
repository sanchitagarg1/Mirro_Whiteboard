import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { useLightTheme } from './helpers';

/**
 * The canvas renderer (section 7) in a real browser. The canvas element exposes its camera and what it drew as data
 * attributes (data-zoom, data-camera-x/y, data-rendered, data-cursors), so tests check state without guessing
 * pixels, plus one real pixel check for colour.
 */
interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  viewer_token: string;
}

async function newSession(request: APIRequestContext): Promise<Session> {
  return (await (await request.post('/api/eval/session')).json()) as Session;
}

async function addObject(request: APIRequestContext, session: Session, body: Record<string, unknown>) {
  const response = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: body,
  });
  return ((await response.json()) as { id: string }).id;
}

async function openBoard(page: Page, session: Session, token: string) {
  await page.goto(`/board/${session.board_id}#token=${token}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  return page.getByTestId('canvas');
}

async function cameraOf(page: Page) {
  return page.getByTestId('canvas').evaluate((element) => {
    const data = (element as HTMLElement).dataset;
    return { x: Number(data.cameraX), y: Number(data.cameraY), zoom: Number(data.zoom) };
  });
}

test('draws objects created through the API, with the right colour where a sticky is', async ({ page, request }) => {
  await useLightTheme(page);
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: 'Blue note', color: 'blue' });
  await addObject(request, session, { type: 'rect', x: 400, y: 0, w: 100, h: 100, text: 'Box' });
  await addObject(request, session, { type: 'connector', x: 200, y: 100, w: 200, h: 0 });
  const canvas = await openBoard(page, session, session.viewer_token);
  await expect(canvas).toHaveAttribute('data-rendered', '3');

  // Sample the scene canvas 20 board units inside the sticky's top-left corner.
  const camera = await cameraOf(page);
  const pixel = await page.evaluate(
    ({ camera }) => {
      const scene = document.querySelector('canvas.layer-scene') as HTMLCanvasElement;
      const dpr = window.devicePixelRatio;
      const x = Math.round((20 - camera.x) * camera.zoom * dpr);
      const y = Math.round((60 - camera.y) * camera.zoom * dpr);
      return Array.from(scene.getContext('2d')?.getImageData(x, y, 1, 1).data ?? []);
    },
    { camera },
  );
  expect(pixel.slice(0, 3)).toEqual([0xcf, 0xe5, 0xff]); // the light-theme blue sticky fill, #cfe5ff
});

test('Ctrl + wheel zooms at the pointer, keeping the board point under it fixed', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: '' });
  const canvas = await openBoard(page, session, session.editor_token);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  const pointer = { x: box.x + 300, y: box.y + 200 };
  const before = await cameraOf(page);
  const worldBefore = { x: 300 / before.zoom + before.x, y: 200 / before.zoom + before.y };

  await page.mouse.move(pointer.x, pointer.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -200);
  await page.keyboard.up('Control');
  await expect.poll(async () => (await cameraOf(page)).zoom).toBeGreaterThan(before.zoom);

  const after = await cameraOf(page);
  expect(300 / after.zoom + after.x).toBeCloseTo(worldBefore.x, 0);
  expect(200 / after.zoom + after.y).toBeCloseTo(worldBefore.y, 0);
});

test('the wheel pans, and space + drag pans', async ({ page, request }) => {
  const session = await newSession(request);
  const canvas = await openBoard(page, session, session.editor_token);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  const start = await cameraOf(page);

  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.wheel(120, 80);
  await expect.poll(async () => (await cameraOf(page)).x).toBeCloseTo(start.x + 120 / start.zoom, 0);
  const afterWheel = await cameraOf(page);
  expect(afterWheel.y).toBeCloseTo(start.y + 80 / start.zoom, 0);

  await canvas.focus();
  await page.keyboard.down('Space');
  await page.mouse.move(box.x + 300, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 250, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Space');
  const afterDrag = await cameraOf(page);
  expect(afterDrag.x).toBeCloseTo(afterWheel.x + 100 / afterWheel.zoom, 0); // dragged left: view moves right
  expect(afterDrag.y).toBeCloseTo(afterWheel.y + 50 / afterWheel.zoom, 0);
});

test('zoom buttons and Fit', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: '' });
  await addObject(request, session, { type: 'sticky', x: 5000, y: 3000, w: 100, h: 100, text: '' });
  const canvas = await openBoard(page, session, session.editor_token);
  await expect(canvas).toHaveAttribute('data-rendered', '2'); // fitted on open: both far-apart objects visible
  const fitted = await cameraOf(page);
  expect(fitted.zoom).toBeLessThan(0.3);

  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(async () => (await cameraOf(page)).zoom).toBeCloseTo(fitted.zoom * 1.25, 3);
  await page.getByTestId('zoom-level').click(); // back to 100%
  await expect(page.getByTestId('zoom-level')).toHaveText('100%');
  await page.getByRole('button', { name: 'Show everything' }).click();
  await expect(canvas).toHaveAttribute('data-rendered', '2');
});

test('other people’s cursors appear, with their name, and disappear when they leave the canvas', async ({
  browser,
  request,
}) => {
  const session = await newSession(request);
  const owner = await (await browser.newContext()).newPage();
  const editor = await (await browser.newContext()).newPage();
  const ownerCanvas = await openBoard(owner, session, session.owner_token);
  const editorCanvas = await openBoard(editor, session, session.editor_token);
  const box = await editorCanvas.boundingBox();
  if (!box) throw new Error('no canvas');

  await editor.mouse.move(box.x + 400, box.y + 300);
  await editor.mouse.move(box.x + 420, box.y + 310);
  await expect(ownerCanvas).toHaveAttribute('data-cursors', '1');
  await editor.mouse.move(box.x - 50, box.y - 30); // off the canvas, onto the header
  await expect(ownerCanvas).toHaveAttribute('data-cursors', '0');
});

test('an object added while the board is open is drawn at once', async ({ page, request }) => {
  const session = await newSession(request);
  const canvas = await openBoard(page, session, session.viewer_token);
  await expect(page.getByText('This board is empty')).toBeVisible();
  await addObject(request, session, { type: 'ellipse', x: 0, y: 0, w: 120, h: 80, text: 'Live' });
  await expect(page.getByText('This board is empty')).toHaveCount(0);
  await expect(canvas).toHaveAttribute('data-rendered', '1');
  await expect(page.getByTestId('object-count')).toHaveText('1 object on this board.');
});

test('panning reuses a drawn scene, and any change to an object still shows at once', async ({ page, request }) => {
  await useLightTheme(page);
  const session = await newSession(request);
  const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: '', color: 'blue' });
  await addObject(request, session, { type: 'rect', x: 600, y: 400, w: 100, h: 100, text: '' });
  const canvas = await openBoard(page, session, session.viewer_token);
  await expect(canvas).toHaveAttribute('data-rendered', '2');

  const pixelAt = (world: { x: number; y: number }) =>
    page.evaluate(
      async ({ world }) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const host = document.querySelector('[data-testid="canvas"]') as HTMLElement;
        const scene = document.querySelector('canvas.layer-scene') as HTMLCanvasElement;
        const { cameraX, cameraY, zoom } = host.dataset;
        const dpr = window.devicePixelRatio;
        const x = Math.round((world.x - Number(cameraX)) * Number(zoom) * dpr);
        const y = Math.round((world.y - Number(cameraY)) * Number(zoom) * dpr);
        return Array.from(scene.getContext('2d')?.getImageData(x, y, 1, 1).data ?? []).slice(0, 3);
      },
      { world },
    );

  // Pan a little (the scene is copied from its cache), then sample inside the sticky.
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(40, 25);
  await expect(canvas).not.toHaveAttribute('data-camera-x', '0.00');
  expect(await pixelAt({ x: 30, y: 100 })).toEqual([0xcf, 0xe5, 0xff]); // light blue sticky

  // Someone recolours it: the cached scene is stale and the new colour shows without any camera move.
  const response = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: { color: 'pink' },
  });
  expect(response.status()).toBe(200);
  await expect.poll(() => pixelAt({ x: 30, y: 100 })).toEqual([0xff, 0xd0, 0xe8]); // light pink sticky
});
