import { expect, type Locator, type Page, test } from '@playwright/test';
import { addObject, newSession, openBoard } from './helpers';

/**
 * The redesign (steps 38-39, light by default since step 46): a light theme by default with a dark one a click away, remembered in this browser and
 * followed by the canvas; and every panel docked in one resizable side panel beside the canvas, never over it.
 */

/**
 * Waits for an element's CSS animations to finish. The side panel slides in from 24 px to the right over 180 ms; until
 * then its box is shifted (CI read x 17 px too far right) and its width can read 399.9999 or 320.00006.
 */
const settled = (locator: Locator) =>
  locator.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished)).then(() => true),
  );

/** The canvas pixel at a board point. */
async function pixelAt(page: Page, world: { x: number; y: number }) {
  return page.evaluate(async (point) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const host = document.querySelector('[data-testid="canvas"]') as HTMLElement;
    const scene = document.querySelector('canvas.layer-scene') as HTMLCanvasElement;
    const { cameraX, cameraY, zoom } = host.dataset;
    const dpr = window.devicePixelRatio;
    const x = Math.round((point.x - Number(cameraX)) * Number(zoom) * dpr);
    const y = Math.round((point.y - Number(cameraY)) * Number(zoom) * dpr);
    return Array.from(scene.getContext('2d')?.getImageData(x, y, 1, 1).data ?? []).slice(0, 3);
  }, world);
}

test('light by default; the toggle turns the page and the canvas dark, and the choice is remembered', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: '', color: 'blue' });
  await openBoard(page, session, session.viewer_token);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => pixelAt(page, { x: 30, y: 100 })).toEqual([0xcf, 0xe5, 0xff]); // the light blue sticky

  await page.getByRole('button', { name: 'Switch to dark theme' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => pixelAt(page, { x: 30, y: 100 })).toEqual([0x21, 0x44, 0x6b]); // repainted at once

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
  // The other pages follow it too.
  await page.goto('/');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByTestId('theme-toggle')).toBeVisible();
});

test('panels open docked beside the canvas, one at a time; the side panel resizes and keeps its width', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 150, text: 'Idea' });
  await openBoard(page, session, session.owner_token);
  const canvas = page.getByTestId('canvas');
  const sidebar = page.getByTestId('sidebar');
  const box = async (locator: ReturnType<Page['getByTestId']>) => {
    const found = await locator.boundingBox();
    if (!found) throw new Error('not on screen');
    return found;
  };
  const before = await box(canvas);
  await expect(sidebar).toHaveCount(0);

  // AI opens in the side panel; the canvas narrows beside it, and the minimap and zoom controls move with it.
  const ai = page.getByTestId('ai-button');
  await ai.click();
  await expect(ai).toHaveAttribute('aria-pressed', 'true');
  await expect(sidebar.getByTestId('ai-panel')).toBeVisible();
  // Measured once its slide-in has finished (see settled).
  await settled(sidebar);
  await expect.poll(async () => Math.round((await box(sidebar)).width)).toBe(400);
  const side = await box(sidebar);
  await expect.poll(async () => Math.round((await box(canvas)).width)).toBe(Math.round(before.width - side.width));
  // The panel dock (step 47) floats just left of the open panel, never under it.
  const dock = page.getByTestId('panel-dock');
  const dockRight = async () => Math.round((await box(dock)).x + (await box(dock)).width);
  await expect.poll(dockRight).toBe(Math.round(side.x) - 16);
  for (const control of ['minimap', 'zoom-level'])
    expect((await box(page.getByTestId(control))).x + (await box(page.getByTestId(control))).width).toBeLessThan(
      side.x,
    );

  // One panel at a time: Comments replaces AI, and the buttons show which is open.
  await page.getByTestId('comments-button').click();
  await expect(sidebar.getByTestId('comments-panel')).toBeVisible();
  await expect(sidebar.getByTestId('ai-panel')).toHaveCount(0);
  await expect(ai).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('comments-button')).toHaveAttribute('aria-pressed', 'true');

  // Its left edge resizes it: with the keyboard, by dragging, and never past half the window or below 320 px.
  const handle = page.getByTestId('sidebar-resize');
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(handle).toHaveAttribute('aria-valuenow', '448');
  const edge = await box(handle);
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 200);
  await page.mouse.down();
  await page.mouse.move(edge.x - 100, edge.y + 200, { steps: 5 });
  // Mid-drag the dock is already beside the panel's new edge: no transition to wait for.
  expect(await dockRight()).toBe(Math.round((await box(sidebar)).x) - 16);
  await page.mouse.up();
  await expect(handle).toHaveAttribute('aria-valuenow', String(Math.round(1280 - (edge.x - 100))));
  await page.keyboard.press('End');
  await expect(handle).toHaveAttribute('aria-valuenow', '640');
  await page.keyboard.press('Home');
  await expect(handle).toHaveAttribute('aria-valuenow', '320');

  // At its narrowest the AI tabs still fit: they wrap instead of scrolling sideways.
  await ai.click();
  const tabs = sidebar.locator('.ai-tabs');
  expect(await tabs.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

  // Templates, sessions and history open there too, and the width is remembered.
  await page.reload();
  await page.getByRole('button', { name: 'History' }).click();
  await expect(sidebar.getByRole('dialog', { name: 'Version history' })).toBeVisible();
  await settled(sidebar);
  expect(Math.round((await box(sidebar)).width)).toBe(320);
  await page.getByTestId('templates-button').click();
  await expect(sidebar.getByTestId('templates-dialog')).toBeVisible();
  await sidebar.getByRole('button', { name: 'Close' }).click();
  await expect(sidebar).toHaveCount(0);
  await expect.poll(async () => (await box(canvas)).width).toBe(before.width);
});

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
]) {
  test(`the panel dock at ${viewport.width}×${viewport.height}: clear of the toolbar, minimap and zoom bar; one click switches panels, a second closes`, async ({
    page,
    request,
  }) => {
    await page.setViewportSize(viewport);
    const session = await newSession(request);
    await openBoard(page, session, session.owner_token);
    const box = async (locator: ReturnType<Page['getByTestId']>) => {
      const found = await locator.boundingBox();
      if (!found) throw new Error('not on screen');
      return found;
    };
    const dock = page.getByTestId('panel-dock');
    const dockRight = async () => Math.round((await box(dock)).x + (await box(dock)).width);
    const sidebar = page.getByTestId('sidebar');
    // Below the drawing toolbar, above the minimap and the zoom bar under it.
    const clear = async () => {
      const found = await box(dock);
      const toolbar = await box(page.getByTestId('toolbar'));
      expect(found.y).toBeGreaterThan(toolbar.y + toolbar.height);
      expect(found.y + found.height).toBeLessThan((await box(page.getByTestId('minimap'))).y);
      expect(found.y + found.height).toBeLessThan((await box(page.getByTestId('zoom-level'))).y);
    };

    // The panel buttons live in the dock, not the top bar.
    await expect(dock.getByRole('button')).toHaveText(['AI', 'Comments', 'Templates', 'Session', 'History']);
    await expect(page.locator('.board-bar').getByRole('button', { name: 'Comments' })).toHaveCount(0);
    await expect.poll(dockRight).toBe(viewport.width - 16);
    await clear();

    // A panel opens beside it; the dock moves left of the panel and stays clear.
    await dock.getByRole('button', { name: 'AI' }).click();
    await expect(sidebar.getByTestId('ai-panel')).toBeVisible();
    await settled(sidebar);
    await expect.poll(dockRight).toBe(Math.round((await box(sidebar)).x) - 16);
    await clear();

    // One click switches panels without closing first; the open one is marked.
    const history = dock.getByRole('button', { name: 'History' });
    await history.click();
    await expect(sidebar.getByRole('dialog', { name: 'Version history' })).toBeVisible();
    await expect(page.getByTestId('ai-button')).toHaveAttribute('aria-pressed', 'false');
    await expect(history).toHaveAttribute('aria-pressed', 'true');

    // Clicking the open one closes it, and the dock returns to the board's right edge.
    await history.click();
    await expect(sidebar).toHaveCount(0);
    await expect.poll(dockRight).toBe(viewport.width - 16);
  });
}

test('a viewer’s dock has the panels they can use: AI, Comments and History', async ({ page, request }) => {
  const session = await newSession(request);
  await openBoard(page, session, session.viewer_token);
  await expect(page.getByTestId('panel-dock').getByRole('button')).toHaveText(['AI', 'Comments', 'History']);
});
