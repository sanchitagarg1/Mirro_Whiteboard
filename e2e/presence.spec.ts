import { expect, type Page, test } from '@playwright/test';
import { addObject, cameraOf, newSession, openBoard, otherPerson } from './helpers';

/**
 * Section 6, extras: "Follow a person, bring everyone to me, emoji reactions." All presence (awareness): nothing is
 * stored, and viewers can follow and react as well.
 */
const close = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
/** Where a page looks: the board point at the middle of its canvas, and the zoom. */
async function viewOf(page: Page) {
  const [camera, box] = await Promise.all([cameraOf(page), page.getByTestId('canvas').boundingBox()]);
  if (!box) throw new Error('no canvas');
  return {
    cx: camera.x + box.width / (2 * camera.zoom),
    cy: camera.y + box.height / (2 * camera.zoom),
    zoom: camera.zoom,
  };
}
/** Following copies the middle of the view and the zoom (the two windows' canvases need not be the same size). */
async function sameView(follower: Page, leader: Page) {
  const [f, l] = await Promise.all([viewOf(follower), viewOf(leader)]);
  return close(f.zoom, l.zoom, 0.001) && close(f.cx, l.cx, 2) && close(f.cy, l.cy, 2);
}

test('a viewer follows the editor until they move; "Bring everyone" makes them follow; reactions both ways', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 160, text: 'Here' });
  await addObject(request, session, { type: 'sticky', x: 1600, y: 900, w: 200, h: 160, text: 'Far away' });
  await openBoard(page, session, session.editor_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);

  // Follow: the viewer's view copies the editor's, live.
  await viewer.page.getByRole('button', { name: 'Follow Eval editor' }).click();
  await expect(viewer.page.getByTestId('following')).toHaveText(/Following Eval editor/);
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(() => sameView(viewer.page, page)).toBe(true);

  // Moving yourself ends following.
  const canvas = viewer.page.getByTestId('canvas');
  const box = await canvas.boundingBox();
  if (!box) throw new Error('no canvas');
  await viewer.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await viewer.page.mouse.wheel(0, 300);
  await expect(viewer.page.getByTestId('following')).toHaveCount(0);

  // Bring everyone: the viewer follows again, and is told why.
  await page.getByRole('button', { name: 'Show everything' }).click();
  await page.getByTestId('bring-everyone').click();
  await expect(viewer.page.getByTestId('following')).toHaveText(/Eval editor brought everyone here/);
  await expect.poll(() => sameView(viewer.page, page)).toBe(true);
  await viewer.page.getByTestId('following').getByRole('button', { name: 'Stop' }).click();
  await expect(viewer.page.getByTestId('following')).toHaveCount(0);

  // Reactions: everyone sees them, with who sent them; a viewer can react too.
  await page.getByTestId('react-🎉').click();
  await expect(viewer.page.getByTestId('reaction')).toHaveText(/🎉\s*Eval editor/);
  await viewer.page.getByTestId('react-👍').click();
  await expect(page.getByTestId('reaction').filter({ hasText: '👍' })).toHaveText(/👍\s*Eval viewer/);
  await viewer.close();
});
