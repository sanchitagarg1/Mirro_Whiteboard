import { type Browser, expect, type Page, test } from '@playwright/test';
import { addObject, newSession, objects, openBoard, patchObject, type Session, toPage } from './helpers';

/**
 * Section 8, Playwright 3: "Restore a version with others connected and one offline." The restore is one forward
 * edit (section 5): people connected see it at once, and someone who was offline keeps what they added meanwhile
 * when they come back, instead of the old content being merged back in. Everyone ends with the same board.
 */

async function personOn(browser: Browser, session: Session, token: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await openBoard(page, session, token);
  return { page, context };
}

const listed = (page: Page) => page.getByTestId('board-objects');

test('restore with others connected and one offline: everyone ends with the version plus the offline addition', async ({
  browser,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 160, h: 160, text: 'A in version' });
  const b = await addObject(request, session, { type: 'sticky', x: 300, y: 0, w: 160, h: 160, text: 'B in version' });

  const owner = await personOn(browser, session, session.owner_token);
  const watcher = await personOn(browser, session, session.viewer_token);
  const offline = await personOn(browser, session, session.editor_token);

  // The owner saves a named version from the History panel.
  await owner.page.getByRole('button', { name: 'History' }).click();
  const history = owner.page.getByRole('dialog', { name: 'Version history' });
  await history.getByLabel('Name this version').fill('Good state');
  await history.getByRole('button', { name: 'Save version' }).click();
  await expect(history.getByRole('status')).toHaveText('Saved "Good state".');
  await history.getByRole('button', { name: 'Close' }).click();

  // The board moves on: A deleted in the browser, B rewritten and C added through the API.
  const pointA = await toPage(owner.page, { x: 80, y: 80 });
  await owner.page.mouse.click(pointA.x, pointA.y);
  await owner.page.keyboard.press('Delete');
  await patchObject(request, session, b, { text: 'B changed' });
  await addObject(request, session, { type: 'sticky', x: 600, y: 0, w: 160, h: 160, text: 'C after version' });
  await expect(listed(watcher.page)).toContainText('C after version');

  // One editor goes offline and adds D.
  await offline.context.setOffline(true);
  await expect(offline.page.locator('[role="status"]')).toHaveAttribute('data-state', 'offline');
  await offline.page.getByTestId('canvas').focus();
  await offline.page.keyboard.press('n');
  const spot = await toPage(offline.page, { x: 300, y: 300 });
  await offline.page.mouse.click(spot.x, spot.y);
  await offline.page.keyboard.type('D made offline');
  await offline.page.keyboard.press('Escape');

  // The owner previews and restores "Good state".
  await owner.page.getByRole('button', { name: 'History' }).click();
  await history.getByRole('button', { name: /Good state/ }).click();
  await expect(history.getByTestId('version-preview')).toHaveAttribute('data-rendered', '2');
  owner.page.once('dialog', (dialog) => void dialog.accept());
  await history.getByRole('button', { name: 'Restore this version' }).click();
  await expect(history.getByRole('status')).toContainText('Restored "Good state"');
  await expect(history.getByRole('button', { name: /Before a restore/ })).toBeVisible(); // undoable

  // Connected people see the restore at once.
  for (const page of [owner.page, watcher.page]) {
    await expect(listed(page)).toContainText('A in version');
    await expect(listed(page)).toContainText('B in version');
    await expect(listed(page)).not.toContainText('C after version');
  }

  // The offline editor comes back: the restore reaches them, and D is kept.
  await offline.context.setOffline(false);
  await expect(offline.page.locator('[role="status"]')).toHaveAttribute('data-pending', '0', { timeout: 15_000 });
  const expected = ['A in version', 'B in version', 'D made offline'];
  await expect.poll(async () => (await objects(request, session)).map((o) => o.text).sort()).toEqual(expected);
  for (const page of [owner.page, watcher.page, offline.page]) {
    await expect.poll(async () => (await listed(page).locator('li').allTextContents()).sort()).toEqual(expected);
  }
  await Promise.all([owner.context.close(), watcher.context.close(), offline.context.close()]);
});
