import { expect, type Page, test } from '@playwright/test';
import { newSession, openBoard, otherPerson } from './helpers';

/** Templates (section 2, good to have): a retrospective and a user journey, as one undoable change. */
const listed = (page: Page, type: string) =>
  page
    .getByTestId('board-objects')
    .evaluate((list, kind) => [...list.querySelectorAll(`li[data-type="${kind}"]`)].map((li) => li.textContent), type);

test('an empty board offers templates to editors; one is a single change that Ctrl+Z removes', async ({
  page,
  browser,
  request,
}) => {
  const session = await newSession(request);
  const canvas = await openBoard(page, session, session.editor_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);
  await expect(viewer.page.getByTestId('empty-templates')).toHaveCount(0); // viewers cannot add anything
  await expect(viewer.page.getByTestId('templates-button')).toHaveCount(0);

  await page.getByTestId('empty-templates').click();
  await page.getByTestId('template-retro').click();
  await expect.poll(() => listed(viewer.page, 'frame')).toEqual(['What went well', 'What could be better', 'Actions']);
  await expect.poll(() => listed(page, 'sticky')).toHaveLength(3);

  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => listed(viewer.page, 'frame')).toEqual([]);
  await expect.poll(() => listed(viewer.page, 'sticky')).toEqual([]);

  await page.getByTestId('templates-button').click();
  await page.getByTestId('template-user-journey').click();
  await expect.poll(() => listed(page, 'rect')).toEqual(['Discover', 'Sign up', 'First use', 'Pay', 'Come back']);
  await expect.poll(() => listed(viewer.page, 'frame')).toHaveLength(5);
  await viewer.close();
});
