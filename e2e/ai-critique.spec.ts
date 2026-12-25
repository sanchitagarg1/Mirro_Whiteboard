import { expect, type Page, test } from '@playwright/test';
import { addObject, newSession, openBoard, otherPerson } from './helpers';

/**
 * Bonus 1, "Critique my system design" (section 6), with the built-in demo AI: findings posted live as comment
 * threads by "Mirro AI" pinned to the shapes, "Apply fix" adding the missing component as an undoable AI batch, and
 * "Resolve all".
 */
const texts = (page: Page) =>
  page.getByTestId('board-objects').evaluate((list) => [...list.querySelectorAll('li')].map((li) => li.textContent));

test('a design review posts findings on the shapes; Apply fix adds the component (Ctrl+Z undoes it); Resolve all', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  const web = await addObject(request, session, { type: 'ellipse', x: 0, y: 0, w: 170, h: 80, text: 'Web app' });
  const api = await addObject(request, session, { type: 'rect', x: 300, y: 0, w: 180, h: 80, text: 'Orders API' });
  const db = await addObject(request, session, {
    type: 'ellipse',
    x: 600,
    y: 0,
    w: 180,
    h: 90,
    text: 'Orders database',
  });
  await addObject(request, session, {
    type: 'connector',
    x: 170,
    y: 40,
    w: 130,
    h: 0,
    text: 'HTTPS',
    from: web,
    to: api,
  });
  await addObject(request, session, { type: 'connector', x: 480, y: 40, w: 120, h: 0, text: 'SQL', from: api, to: db });

  const canvas = await openBoard(page, session, session.editor_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);

  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-tab-critique').click();
  await expect(page.getByTestId('ai-critique')).toHaveText('Review the whole board');
  await page.getByTestId('ai-critique').click();
  const job = page.getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(job).toContainText('Review the design');
  await expect(job).toContainText(/\d+ findings posted as comments/);

  // The viewer sees the findings' pins arrive on the shapes, without reloading.
  await expect.poll(() => viewer.page.getByTestId('comment-pin').count()).toBeGreaterThanOrEqual(3);

  // The findings are comment threads by Mirro AI, with severity and category.
  await job.getByRole('button', { name: 'Show findings' }).click();
  const panel = page.getByTestId('comments-panel');
  const spof = panel.getByTestId('comment-thread').filter({ hasText: 'One Orders database for everything' });
  await expect(spof.getByTestId('finding-severity')).toHaveText('high');
  await expect(spof).toContainText('Single point of failure');
  await expect(spof.getByTestId('comment').first()).toContainText('Mirro AI');
  await expect(spof).toContainText('On “Orders database”');

  // Apply fix: the replica appears for everyone, connected to the database.
  await spof.getByTestId('apply-fix').click();
  await expect(page.getByTestId('ai-notice').locator('p')).toHaveText(
    'Added “Read replica”. Undo it with Undo fix, Ctrl+Z or the AI panel.',
  );
  await expect.poll(() => texts(viewer.page)).toContain('Read replica');

  // It is the editor's latest action: Ctrl+Z undoes it, for everyone.
  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => texts(viewer.page)).not.toContain('Read replica');

  // Resolve all closes the remaining findings; their pins go away everywhere.
  await panel.getByTestId('resolve-all').click();
  await expect(viewer.page.getByTestId('comment-pin')).toHaveCount(0);
  await viewer.close();
});
