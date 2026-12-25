import { expect, type Page, test } from '@playwright/test';
import { addObject, cameraOf, newSession, openBoard } from './helpers';

/**
 * Section 6 (b) and (c) in the browser, with the built-in demo AI: "draw the architecture of a URL shortener" from
 * the panel, and a summary whose sources show their objects when clicked and which copies as Markdown.
 */

function listed(page: Page) {
  return page.getByTestId('board-objects').evaluate((list) =>
    [...list.querySelectorAll('li')].map((li) => ({
      id: li.dataset.objectId ?? '',
      type: li.dataset.type,
      from: li.dataset.from,
      to: li.dataset.to,
      parent: li.dataset.parentId,
      text: li.textContent,
      x: Number(li.dataset.x),
      y: Number(li.dataset.y),
      w: Number(li.dataset.w),
      h: Number(li.dataset.h),
    })),
  );
}

/** Where the middle of the view is, in board coordinates. */
async function viewCentre(page: Page) {
  const camera = await cameraOf(page);
  const box = await page.getByTestId('canvas').boundingBox();
  const panel = page.getByTestId('ai-panel');
  const panelBox = (await panel.count()) > 0 ? await panel.boundingBox() : null;
  const width = (panelBox ? panelBox.x : (box?.x ?? 0) + (box?.width ?? 0)) - (box?.x ?? 0);
  return { x: camera.x + width / 2 / camera.zoom, y: camera.y + (box?.height ?? 0) / 2 / camera.zoom };
}

test('draw the architecture of a URL shortener: boxes in groups, joined by bound connectors', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 160, h: 120, text: 'Already here' });
  await openBoard(page, session, session.editor_token);
  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-tab-diagram').click();
  await page.getByTestId('ai-diagram-prompt').fill('Draw the architecture of a URL shortener');
  await page.getByTestId('ai-diagram').click();

  const job = page.getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(job).toContainText('10 boxes, 10 connections, 3 groups');
  await expect(job).toContainText('Draw a diagram');

  const objects = await listed(page);
  const ids = new Set(objects.map((o) => o.id));
  expect(objects.filter((o) => o.type === 'frame').map((o) => o.text)).toEqual(['Serving', 'Storage', 'Analytics']);
  const connectors = objects.filter((o) => o.type === 'connector');
  expect(connectors).toHaveLength(10);
  for (const connector of connectors) {
    expect(ids.has(connector.from ?? '')).toBe(true);
    expect(ids.has(connector.to ?? '')).toBe(true);
  }
  expect(objects.find((o) => o.text === 'Redirect service')?.type).toBe('rect');
  expect(objects.find((o) => o.text === 'URL database')?.type).toBe('ellipse');
  // The note that was there is untouched, and nothing was drawn over it.
  const note = objects.find((o) => o.text === 'Already here');
  expect(note).toMatchObject({ x: 0, y: 0 });
  for (const box of objects.filter((o) => o.type !== 'connector' && o.id !== note?.id)) {
    expect(box.x >= 160 || box.y >= 120 || box.x + box.w <= 0 || box.y + box.h <= 0).toBe(true);
  }

  // Undo removes the whole diagram for everyone.
  await job.getByRole('button', { name: 'Undo AI change' }).click();
  await expect.poll(async () => (await listed(page)).length).toBe(1);
});

test('a summary with sources: clicking one shows that object; it copies as Markdown; owners are never invented', async ({
  browser,
  request,
}) => {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const session = await newSession(request);
  const notes = [
    'Decided: launch on Monday',
    'Who owns the migration?',
    'Priya will update the docs by Friday',
    'Fix the login bug',
  ];
  for (const [i, text] of notes.entries()) {
    await addObject(request, session, { type: 'sticky', x: i * 600, y: i * 400, w: 160, h: 120, text });
  }
  await openBoard(page, session, session.editor_token);
  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-tab-summary').click();
  await expect(page.getByTestId('ai-summary')).toHaveText('Summarize the board');
  await page.getByTestId('ai-summary').click();

  const job = page.getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  const summary = job.getByTestId('ai-summary-view');
  await expect(summary).toContainText('Decided: launch on Monday');
  await expect(summary).toContainText('Who owns the migration?');
  await expect(summary).toContainText('Priya will update the docs by Friday (Priya, due Friday)');
  await expect(summary).toContainText('Fix the login bug (Unassigned)');

  // On the board: a Summary frame with the text and one sticky per action item.
  const objects = await listed(page);
  const frame = objects.find((o) => o.type === 'frame' && o.text === 'Summary');
  expect(frame).toBeDefined();
  expect(objects.filter((o) => o.parent === frame?.id && o.type === 'sticky').map((o) => o.text)).toEqual([
    'Priya will update the docs by Friday\nOwner: Priya\nDue: Friday',
    'Fix the login bug\nOwner: Unassigned',
  ]);

  // Clicking a source shows that object.
  const target = objects.find((o) => o.text === 'Fix the login bug');
  if (!target) throw new Error('note missing');
  await summary.locator(`[data-source-id="${target.id}"]`).first().click();
  await expect
    .poll(async () => {
      const centre = await viewCentre(page);
      return Math.hypot(centre.x - (target.x + target.w / 2), centre.y - (target.y + target.h / 2)) < 30;
    })
    .toBe(true);

  // Copy as Markdown.
  await summary.getByTestId('ai-copy-markdown').click();
  await expect(summary.getByTestId('ai-copy-markdown')).toHaveText('Copied');
  const markdown = await page.evaluate(() => navigator.clipboard.readText());
  expect(markdown).toContain('## Action items');
  expect(markdown).toContain(`- [ ] Fix the login bug (owner: Unassigned) _(sources: ${target.id})_`);
  await context.close();
});
