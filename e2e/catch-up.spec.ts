import { expect, test } from '@playwright/test';
import { addObject, newSession, objects, openBoard, otherPerson, patchObject, toPage } from './helpers';

/**
 * Section 6, extra: "Catch me up: summarises what changed since my last visit, using the version history, with links
 * to objects." A viewer looks at the board and leaves; while they are away a note is added far off, one is edited and
 * one deleted; when they come back they are offered a catch-up, and its links take them to the objects.
 */
test('a returning viewer is told what changed while they were away, and a link shows the new note', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  const agenda = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 150, text: 'Agenda' });
  await addObject(request, session, { type: 'sticky', x: 300, y: 0, w: 200, h: 150, text: 'Old idea' });

  // The first visit: nothing to catch up on.
  const first = await otherPerson(browser, session, session.viewer_token);
  await first.page.getByRole('button', { name: 'History' }).click();
  await first.page.getByTestId('history-catch-up').click();
  await expect(first.page.getByTestId('catch-up-summary')).toHaveText('This is your first visit to this board.');
  await expect(first.page.getByTestId('catch-up-toast')).toHaveCount(0);
  await first.close();
  const viewerCatchUp = async () =>
    (
      await (
        await request.get(`/api/boards/${session.board_id}/catch-up`, {
          headers: { authorization: `Bearer ${session.viewer_token}` },
        })
      ).json()
    ).since;
  await expect.poll(viewerCatchUp).not.toBeNull(); // the visit is recorded when the tab closes

  // While the viewer is away: a note far off, an edit, and a note deleted in the editor's browser.
  await addObject(request, session, { type: 'sticky', x: 3000, y: 2000, w: 200, h: 150, text: 'Launch plan' });
  await patchObject(request, session, agenda, { text: 'Agenda for Monday' });
  await openBoard(page, session, session.editor_token);
  const old = await toPage(page, { x: 400, y: 75 });
  await page.mouse.click(old.x, old.y);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await objects(request, session)).some((o) => o.text === 'Old idea')).toBe(false);

  // Back again: offered a catch-up.
  const back = await otherPerson(browser, session, session.viewer_token);
  const toast = back.page.getByTestId('catch-up-toast');
  await expect(toast).toContainText('1 added, 1 changed, 1 removed');
  await toast.getByRole('button', { name: 'Catch me up' }).click();
  const panel = back.page.getByTestId('catch-up-panel');
  await expect(panel.getByTestId('catch-up-summary')).toContainText(
    'Eval owner added 1 sticky; 1 object was changed; 1 was removed.',
  );
  await expect(panel.getByTestId('catch-up-item').filter({ hasText: 'Agenda for Monday' })).toContainText(
    'text edited; was “Agenda”',
  );
  await expect(panel.getByTestId('catch-up-item').filter({ hasText: 'Old idea' })).toContainText('show where it was');

  // The link takes the viewer to the new note, clear of the panel.
  await panel.getByTestId('catch-up-item').filter({ hasText: 'Launch plan' }).click();
  await expect
    .poll(async () => {
      const at = await toPage(back.page, { x: 3100, y: 2075 });
      const canvas = await back.page.getByTestId('canvas').boundingBox();
      const side = await panel.boundingBox();
      if (!canvas || !side) return false;
      return at.x > canvas.x && at.x < side.x && at.y > canvas.y && at.y < canvas.y + canvas.height;
    })
    .toBe(true);
  await back.close();
});
