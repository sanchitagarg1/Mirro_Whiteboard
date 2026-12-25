import { expect, test } from '@playwright/test';
import { addObject, newSession, openBoard, otherPerson, toPage } from './helpers';

/**
 * Section 8, Playwright 5: "Mention someone and see the notification live." Section 2, M5: comments, threads and
 * mentions on objects, with notifications. Three people on one board: an editor who comments and mentions, the
 * commenter who is mentioned, and a viewer who can only read along.
 */
test('A mentions B on a sticky: B is notified live, opens the thread and replies; A is notified of the reply', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 160, text: 'Launch plan' });
  await openBoard(page, session, session.editor_token);
  const b = await otherPerson(browser, session, session.commenter_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);
  await expect(b.page.getByTestId('notifications-button')).toHaveAttribute('data-unread', '0');

  // A selects the sticky and comments on it, mentioning B through the autocomplete.
  const sticky = await toPage(page, { x: 100, y: 80 });
  await page.mouse.click(sticky.x, sticky.y);
  await page.getByTestId('comments-button').click();
  const panel = page.getByTestId('comments-panel');
  await expect(panel.getByTestId('comment-target')).toHaveText('On “Launch plan”');
  const input = panel.getByTestId('new-comment-input');
  await input.click();
  await input.pressSequentially('Can you check the dates, @Eval c');
  await expect(panel.getByTestId('mention-option')).toHaveText(['Eval commenter']);
  await input.press('Enter'); // picks the highlighted person
  await expect(input).toHaveValue('Can you check the dates, @Eval commenter ');
  await panel.getByTestId('new-comment-send').click();
  const thread = panel.getByTestId('comment-thread');
  await expect(thread).toContainText('Can you check the dates, @Eval commenter');
  await expect(thread.locator('.mention')).toHaveText('@Eval commenter');

  // B, on the same board, is told at once: the badge and a toast, without reloading.
  await expect(b.page.getByTestId('notifications-button')).toHaveAttribute('data-unread', '1');
  const toast = b.page.getByTestId('notification-toast');
  await expect(toast).toContainText('Eval editor mentioned you: Can you check the dates, @Eval commenter');

  // Everyone sees the thread's pin on the sticky; the viewer reads along but cannot write.
  for (const person of [page, b.page, viewer.page]) await expect(person.getByTestId('comment-pin')).toHaveText('1');
  await viewer.page.getByTestId('comment-pin').click();
  const viewerPanel = viewer.page.getByTestId('comments-panel');
  await expect(viewerPanel.getByTestId('comment-thread')).toContainText('Can you check the dates');
  await expect(viewerPanel).toContainText('Only commenters, editors and owners can comment');
  await expect(viewerPanel.getByTestId('reply-input')).toHaveCount(0);

  // B opens the thread from the toast and replies; the notification is read.
  await toast.getByRole('button', { name: 'Open' }).click();
  const bPanel = b.page.getByTestId('comments-panel');
  const bThread = bPanel.locator('[data-testid="comment-thread"].focused');
  await expect(bThread).toContainText('Can you check the dates');
  await expect(b.page.getByTestId('notifications-button')).toHaveAttribute('data-unread', '0');
  await bThread.getByTestId('reply-input').fill('Dates checked, all good.');
  await bThread.getByTestId('reply-send').click();

  // A is notified of the reply, and sees it in the thread.
  await expect(page.getByTestId('notification-toast')).toContainText(
    'Eval commenter replied in your thread: Dates checked, all good.',
  );
  await expect(thread.getByTestId('comment')).toHaveCount(2);
  await expect(viewerPanel.getByTestId('comment')).toHaveCount(2);

  // Resolving moves it out of the open list for everyone, and its pin goes away.
  await thread.getByRole('button', { name: 'Resolve' }).click();
  await expect(viewer.page.getByTestId('comment-pin')).toHaveCount(0);
  await expect(bPanel.getByRole('button', { name: 'Resolved (1)' })).toBeVisible();

  // The notification list keeps the mention.
  await b.page.getByTestId('notifications-button').click();
  await expect(b.page.getByTestId('notification')).toContainText(['Eval editor mentioned you']);
  await b.close();
  await viewer.close();
});
