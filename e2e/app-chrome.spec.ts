import { expect, type Page, test } from '@playwright/test';
import { addObject, newSession, openBoard } from './helpers';

/**
 * The redesign (steps 38-39): a dark theme by default with a light one a click away, remembered in this browser and
 * followed by the canvas; and every panel docked in one resizable side panel beside the canvas, never over it.
 */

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

test('dark by default; the toggle turns the page and the canvas light, and the choice is remembered', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: '', color: 'blue' });
  await openBoard(page, session, session.viewer_token);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => pixelAt(page, { x: 30, y: 100 })).toEqual([0x21, 0x44, 0x6b]); // the dark blue sticky

  await page.getByRole('button', { name: 'Switch to light theme' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect.poll(() => pixelAt(page, { x: 30, y: 100 })).toEqual([0xcf, 0xe5, 0xff]); // repainted at once

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await expect(page.getByRole('button', { name: 'Switch to dark theme' })).toBeVisible();
  // The other pages follow it too.
  await page.goto('/');
  await expect(html).toHaveAttribute('data-theme', 'light');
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
  const side = await box(sidebar);
  expect(side.width).toBe(400);
  await expect.poll(async () => (await box(canvas)).width).toBe(before.width - side.width);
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
  expect((await box(sidebar)).width).toBe(320);
  await page.getByTestId('templates-button').click();
  await expect(sidebar.getByTestId('templates-dialog')).toBeVisible();
  await sidebar.getByRole('button', { name: 'Close' }).click();
  await expect(sidebar).toHaveCount(0);
  await expect.poll(async () => (await box(canvas)).width).toBe(before.width);
});
