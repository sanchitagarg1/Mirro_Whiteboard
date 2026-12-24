import { expect, test } from '@playwright/test';
import { addObject, cameraOf, drag, newSession, objects, openBoard, toPage } from './helpers';

/** Section 7's align and minimap. */

test('align and space evenly from the toolbar and with Alt shortcuts', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'a' });
  await addObject(request, session, { type: 'sticky', x: 200, y: 50, w: 100, h: 80, text: 'b' });
  await addObject(request, session, { type: 'sticky', x: 450, y: 20, w: 60, h: 60, text: 'c' });
  await openBoard(page, session, session.editor_token);
  await expect(page.getByTestId('align-tools')).toHaveCount(0); // only for a multiple selection

  // Select all three with a selection box drawn from empty board.
  await drag(page, await toPage(page, { x: 560, y: 170 }), await toPage(page, { x: -30, y: -30 }));
  await page.getByRole('button', { name: 'Align top (Alt W)' }).click();
  const ys = async () => (await objects(request, session)).map((o) => o.y);
  await expect.poll(ys).toEqual([0, 0, 0]);

  // Alt+Shift+H: equal gaps across (span 0..510, sizes 260, so 125 between neighbours).
  await page.keyboard.press('Alt+Shift+KeyH');
  const xs = async () => Object.fromEntries((await objects(request, session)).map((o) => [o.text, o.x]));
  await expect.poll(xs).toEqual({ a: 0, b: 225, c: 450 });
  await page.keyboard.press('Alt+KeyA');
  await expect.poll(xs).toEqual({ a: 0, b: 0, c: 0 });
  await page.keyboard.press('Control+z'); // one undo step per alignment
  await expect.poll(xs).toEqual({ a: 0, b: 225, c: 450 });
});

test('the minimap shows the board, moves the view when clicked, and remembers being hidden', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: 'left' });
  await addObject(request, session, { type: 'sticky', x: 3000, y: 1500, w: 200, h: 200, text: 'far right' });
  await openBoard(page, session, session.editor_token);
  const minimap = page.getByTestId('minimap');
  await expect(minimap).toHaveAttribute('data-drawn', '2');

  // Zoom in on the left sticky, then click the far right of the minimap: the view jumps there.
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  const before = await cameraOf(page);
  const box = await minimap.boundingBox();
  if (!box) throw new Error('no minimap');
  await page.mouse.click(box.x + box.width - 8, box.y + box.height / 2);
  await expect.poll(async () => (await cameraOf(page)).x).toBeGreaterThan(before.x + 1000);
  expect((await cameraOf(page)).zoom).toBe(before.zoom); // the zoom stays

  const toggle = page.getByRole('button', { name: 'Minimap' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(minimap).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Minimap' })).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('minimap')).toHaveCount(0);
});
