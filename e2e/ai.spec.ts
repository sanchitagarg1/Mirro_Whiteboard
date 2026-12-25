import { expect, type Page, test } from '@playwright/test';
import { addObject, cameraOf, newSession, openBoard, otherPerson, type Session } from './helpers';

/**
 * Section 6, the AI panel (step 26), against the real server and the real worker running the built-in demo AI
 * (scripts/e2e-server.mjs forces it, so no key is ever used here). Cluster from the toolbar or the panel, progress
 * and result live for everyone on the board, the "Demo AI, no key set" label, and who may use the AI.
 */

const NOTES = [
  'Faster checkout page',
  'Checkout keeps failing',
  'Slow search results',
  'Search filters are confusing',
  'Dark mode please',
  'Onboarding emails',
];

async function boardWithNotes(request: Parameters<typeof newSession>[0]) {
  const session = await newSession(request);
  for (const [i, text] of NOTES.entries()) {
    await addObject(request, session, {
      type: 'sticky',
      x: (i % 3) * 200,
      y: Math.floor(i / 3) * 200,
      w: 160,
      h: 120,
      text,
    });
  }
  await addObject(request, session, { type: 'rect', x: 0, y: 450, w: 300, h: 80, text: 'Not a sticky' });
  return session;
}

/** Each frame's label and the notes inside it, read from the hidden object list (what screen readers get). */
function clustersOf(page: Page) {
  return page.getByTestId('board-objects').evaluate((list) => {
    const items = [...list.querySelectorAll('li')].map((li) => ({
      id: li.dataset.objectId,
      type: li.dataset.type,
      parent: li.dataset.parentId,
      text: li.textContent,
    }));
    return Object.fromEntries(
      items
        .filter((item) => item.type === 'frame')
        .map((frame) => [
          frame.text,
          items
            .filter((item) => item.parent === frame.id)
            .map((item) => item.text)
            .sort(),
        ]),
    );
  });
}

const EXPECTED = {
  Checkout: ['Checkout keeps failing', 'Faster checkout page'],
  Search: ['Search filters are confusing', 'Slow search results'],
  Other: ['Dark mode please', 'Onboarding emails'],
};

/** Whether a frame is fully in the part of the canvas people can see (not under the AI panel, when it is open). */
async function frameInView(page: Page, label: string) {
  const frame = page.getByTestId('board-objects').locator('li[data-type="frame"]', { hasText: label });
  const box = { x: Number(await frame.getAttribute('data-x')), w: Number(await frame.getAttribute('data-w')) };
  const camera = await cameraOf(page);
  const canvas = await page.getByTestId('canvas').boundingBox();
  const open = page.getByTestId('ai-panel');
  const panel = (await open.count()) > 0 ? await open.boundingBox() : null;
  if (!canvas) return false;
  const visibleWidth = (panel ? panel.x : canvas.x + canvas.width) - canvas.x;
  return box.x >= camera.x && box.x + box.w <= camera.x + visibleWidth / camera.zoom;
}

test('an editor clusters the selected stickies from the toolbar; a viewer sees the result arrive live', async ({
  page,
  browser,
  request,
}) => {
  const session: Session = await boardWithNotes(request);
  await openBoard(page, session, session.editor_token);
  const viewer = await otherPerson(browser, session, session.viewer_token);

  // Select everything (6 stickies and a rectangle): the toolbar offers to cluster the stickies.
  await page.keyboard.press('Control+a');
  await page.getByTestId('cluster-selection').click();

  const panel = page.getByTestId('ai-panel');
  await expect(panel).toBeVisible();
  const job = panel.getByTestId('ai-job').first();
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(job).toHaveAttribute('data-provider', 'demo');
  await expect(job).toContainText('3 themes, 6 stickies arranged');
  await expect(job).toContainText('Demo AI, no key set');
  await expect(panel.getByTestId('ai-provider')).toContainText('Demo AI, no key set');

  // The originals are in labelled frames, for both people; the rectangle was left alone.
  await expect.poll(() => clustersOf(page)).toEqual(EXPECTED);
  await expect.poll(() => clustersOf(viewer.page)).toEqual(EXPECTED);

  // The requester's view moved to the result (it lands to the right of everything else), beside the open panel.
  for (const label of ['Checkout', 'Search', 'Other']) await expect.poll(() => frameInView(page, label)).toBe(true);

  // The viewer was told as it happened (the toast appears only for a change seen live), with the demo label.
  const toast = viewer.page.getByTestId('ai-toast');
  await expect(toast).toContainText("Eval editor's AI clustering is done: 3 themes, 6 stickies arranged.");
  await expect(toast).toContainText('Demo AI, no key set');
  await toast.getByRole('button', { name: 'Show' }).click();
  await expect.poll(() => frameInView(viewer.page, 'Search')).toBe(true);

  // The viewer can follow the jobs but not start, cancel or retry one.
  await viewer.page.getByTestId('ai-button').click();
  const viewerPanel = viewer.page.getByTestId('ai-panel');
  await expect(viewerPanel).toContainText('Only editors and owners can use the AI');
  await expect(viewerPanel.getByTestId('ai-job')).toHaveAttribute('data-state', 'done');
  await expect(viewerPanel.getByTestId('ai-cluster')).toHaveCount(0);
  await expect(viewerPanel.getByRole('button', { name: /Cancel|Retry/ })).toHaveCount(0);
  await viewer.page.getByTestId('canvas').focus();
  await viewer.page.keyboard.press('Control+a');
  await expect(viewer.page.getByTestId('cluster-selection')).toHaveCount(0);
  await viewer.close();
});

test('with fewer than two stickies selected, the panel clusters every sticky on the board', async ({
  page,
  request,
}) => {
  const session = await boardWithNotes(request);
  await openBoard(page, session, session.owner_token);
  await page.getByTestId('ai-button').click();
  const panel = page.getByTestId('ai-panel');
  const cluster = panel.getByTestId('ai-cluster');
  await expect(cluster).toHaveText('Cluster all 6 stickies');
  await cluster.click();
  await expect(panel.getByTestId('ai-job').first()).toHaveAttribute('data-state', 'done');
  await expect.poll(() => clustersOf(page)).toEqual(EXPECTED);

  // A version of the board as it was is kept (section 5: versions before AI edits).
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('dialog', { name: 'Version history' })).toContainText('Before AI cluster');
});
