import { expect, type Page, test } from '@playwright/test';
import { addObject, newSession, objects, openBoard, toPage } from './helpers';

/**
 * Section 8, Playwright 2: "One browser goes offline, edits, reloads, reconnects. Both sides' edits survive." The
 * app shell comes from the service worker, the board from the copy on this device (IndexedDB), and the header shows
 * section 5's states: Offline (n changes saved on this device), then Synced, then Live.
 */

async function addSticky(page: Page, text: string, at: { x: number; y: number }) {
  await page.getByTestId('canvas').focus();
  await page.keyboard.press('n');
  const point = await toPage(page, at);
  await page.mouse.click(point.x, point.y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type(text);
  await page.keyboard.press('Escape');
}

test('offline: edit, reload while offline, reconnect; both sides’ edits survive', async ({
  page,
  context,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 160, h: 160, text: 'already there' });
  await openBoard(page, session, session.editor_token);
  // The service worker controls the page once it has cached the shell.
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller), undefined, { timeout: 15_000 });
  const status = page.locator('[role="status"]');

  await context.setOffline(true);
  await expect(status).toHaveAttribute('data-state', 'offline');
  await addSticky(page, 'made offline', { x: 300, y: 0 });
  await expect(status).toHaveText(/^Offline · \d+ changes? saved on this device$/);
  const pendingBefore = Number(await status.getAttribute('data-pending'));
  expect(pendingBefore).toBeGreaterThan(0);

  // A reload while offline still opens the board, with everything on it and the change made here.
  await page.reload();
  await expect(page.getByTestId('board-objects')).toContainText('made offline');
  await expect(page.getByTestId('board-objects')).toContainText('already there');
  await expect(status).toHaveText(/saved on this device/);
  expect(Number(await status.getAttribute('data-pending'))).toBe(pendingBefore); // remembered across the reload

  // Meanwhile someone else adds a sticky through the API.
  await addObject(request, session, { type: 'sticky', x: 0, y: 300, w: 160, h: 160, text: 'made online meanwhile' });
  expect((await objects(request, session)).map((o) => o.text)).not.toContain('made offline');

  // Back online: everything meets. The header confirms, then goes back to Live.
  await context.setOffline(false);
  await expect(status).toHaveAttribute('data-pending', '0', { timeout: 15_000 });
  await expect(page.getByTestId('board-objects')).toContainText('made online meanwhile');
  await expect
    .poll(async () => (await objects(request, session)).map((o) => o.text).sort())
    .toEqual(['already there', 'made offline', 'made online meanwhile']);
  await expect(status).toHaveAttribute('data-state', 'live', { timeout: 10_000 });
});

test('a viewer’s tab never picks up an editor’s unsent changes (the device copy is per person)', async ({
  browser,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 160, h: 160, text: 'shared' });
  const context = await browser.newContext();
  const editor = await context.newPage();
  await openBoard(editor, session, session.editor_token);
  await context.setOffline(true);
  await expect(editor.locator('[role="status"]')).toHaveAttribute('data-state', 'offline');
  await addSticky(editor, 'unsent', { x: 300, y: 0 });

  // The editor's tab closes while still offline: its change stays unsent, in its device copy only. Then another tab
  // of the same browser opens the board as the viewer: same device, different person.
  await editor.close();
  await context.setOffline(false);
  const viewer = await context.newPage();
  await openBoard(viewer, session, session.viewer_token);
  await expect(viewer.getByTestId('board-objects')).toContainText('shared');
  await expect(viewer.getByTestId('board-objects')).not.toContainText('unsent');
  await context.close();
});

test('edit access lost while offline: the changes are explained and can be downloaded, then let go', async ({
  browser,
}) => {
  const email = (name: string) => `${name}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;
  const ownerContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  await owner.request.post('/api/auth/signup', {
    data: { email: email('owner'), password: 'long enough', name: 'Owner' },
  });
  const { workspaces } = await (await owner.request.get('/api/workspaces')).json();
  const workspaceId = workspaces[0].id as string;
  const boardId = (
    await (await owner.request.post(`/api/workspaces/${workspaceId}/boards`, { data: { name: 'Plan' } })).json()
  ).board.id as string;

  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  const memberEmail = email('member');
  await member.request.post('/api/auth/signup', {
    data: { email: memberEmail, password: 'long enough', name: 'Member' },
  });
  await owner.request.post(`/api/workspaces/${workspaceId}/members`, { data: { email: memberEmail } });

  await member.goto(`/board/${boardId}`);
  const status = member.locator('[role="status"]');
  await expect(status).toHaveAttribute('data-state', 'live');
  await memberContext.setOffline(true);
  await expect(status).toHaveAttribute('data-state', 'offline');
  await addSticky(member, 'will not be saved', { x: 0, y: 0 });

  // Meanwhile the owner makes the workspace view-only on this board.
  await owner.request.patch(`/api/boards/${boardId}`, { data: { workspaceAccess: 'viewer' } });

  await memberContext.setOffline(false);
  const banner = member.getByRole('alert').filter({ hasText: 'You can no longer edit this board.' });
  await expect(banner).toContainText('you made offline could not be saved');
  const [download] = await Promise.all([
    member.waitForEvent('download'),
    banner.getByRole('button', { name: 'Download my changes' }).click(),
  ]);
  const saved = JSON.parse(
    await (await download.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks).toString()),
  );
  expect(saved.objects.map((object: { text: string }) => object.text)).toContain('will not be saved');

  await banner.getByRole('button', { name: 'Discard them and continue' }).click();
  await expect(member.getByText('Read-only')).toBeVisible();
  await expect(status).toHaveAttribute('data-state', 'live');
  await expect(member.getByTestId('board-objects')).not.toContainText('will not be saved');
  const onServer = await (await owner.request.get(`/api/boards/${boardId}/objects`)).json();
  expect(onServer.objects).toEqual([]);
  await Promise.all([ownerContext.close(), memberContext.close()]);
});
