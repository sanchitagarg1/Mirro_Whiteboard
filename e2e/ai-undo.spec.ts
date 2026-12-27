import { type Browser, expect, type Page, test } from '@playwright/test';
import { addObject, drag, newSession, openBoard, toPage } from './helpers';

/**
 * Section 8, Playwright 4: "AI cluster, then undo by a different user (mock provider)", as section 6 describes it:
 * user A runs cluster, user B edits one sticky, user C undoes it; all browsers converge and B's edit survives.
 * Three different people: an account that owns the board and two guests who joined through an editor share link.
 * The AI is the built-in demo provider (scripts/e2e-server.mjs).
 */

const NOTES = [
  'Faster checkout page',
  'Checkout keeps failing',
  'Slow search results',
  'Search filters are confusing',
  'Dark mode please',
  'Onboarding emails',
];
const at = (i: number) => ({ x: (i % 3) * 200, y: Math.floor(i / 3) * 200 });

const uniqueEmail = (name: string) =>
  `${name.toLowerCase().replace(/[^a-z]/g, '')}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;

async function newPage(browser: Browser) {
  const context = await browser.newContext();
  return { page: await context.newPage(), close: () => context.close() };
}

const live = (page: Page) => expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();

/** Every object as a browser has it (from the hidden object list), sorted, to compare browsers exactly. */
function boardOf(page: Page) {
  return page.getByTestId('board-objects').evaluate((list) =>
    [...list.querySelectorAll('li')]
      .map((li) => ({
        id: li.dataset.objectId,
        type: li.dataset.type,
        x: Number(li.dataset.x),
        y: Number(li.dataset.y),
        parent: li.dataset.parentId ?? null,
        text: li.textContent,
      }))
      .sort((a, b) => ((a.id ?? '') < (b.id ?? '') ? -1 : 1)),
  );
}

const frameCount = async (page: Page) => (await boardOf(page)).filter((o) => o.type === 'frame').length;
const objectNamed = async (page: Page, text: string) => (await boardOf(page)).find((o) => o.text?.startsWith(text));

test('A clusters, B edits a sticky, C undoes: every browser converges and B keeps the edit', async ({ browser }) => {
  // A: an account that owns the board, with the six notes.
  const a = await newPage(browser);
  const signup = await a.page.request.post('/api/auth/signup', {
    data: { email: uniqueEmail('Ana'), password: 'long enough', name: 'Ana Owner' },
  });
  expect(signup.status()).toBe(201);
  const workspaces = (await (await a.page.request.get('/api/workspaces')).json()) as {
    workspaces: Array<{ id: string }>;
  };
  const created = await a.page.request.post(`/api/workspaces/${workspaces.workspaces[0]?.id}/boards`, {
    data: { name: 'Retro' },
  });
  const boardId = ((await created.json()) as { board: { id: string } }).board.id;
  for (const [i, text] of NOTES.entries()) {
    const response = await a.page.request.post(`/api/boards/${boardId}/objects`, {
      data: { type: 'sticky', ...at(i), w: 160, h: 120, text },
    });
    expect(response.status()).toBe(200);
  }
  const link = await a.page.request.post(`/api/boards/${boardId}/share-links`, { data: { role: 'editor' } });
  const { url } = (await link.json()) as { url: string };
  await a.page.goto(`/board/${boardId}`);
  await live(a.page);

  // B and C: two guests who join through the editor link.
  const join = async (name: string) => {
    const person = await newPage(browser);
    await person.page.goto(url);
    await person.page.getByLabel('Your name').fill(name);
    await person.page.getByRole('button', { name: 'Join as a guest' }).click();
    await live(person.page);
    await expect(person.page.getByTitle('You')).toContainText(`${name} · editor`);
    return person;
  };
  const b = await join('Bea Guest');
  const c = await join('Cy Guest');

  // A clusters everything from the toolbar.
  await a.page.getByTestId('canvas').focus();
  await a.page.keyboard.press('Control+a');
  await a.page.getByTestId('cluster-selection').click();
  await expect(a.page.getByTestId('ai-job').first()).toHaveAttribute('data-state', 'done');
  for (const person of [a, b, c]) await expect.poll(() => frameCount(person.page)).toBe(3);

  // B goes to the result, types into one sticky and moves it.
  await b.page.getByTestId('ai-toast').getByRole('button', { name: 'Show' }).click();
  const target = await objectNamed(b.page, 'Slow search results');
  if (!target) throw new Error('sticky missing');
  const centre = await toPage(b.page, { x: target.x + 80, y: target.y + 60 });
  await b.page.mouse.dblclick(centre.x, centre.y);
  await expect(b.page.getByTestId('text-editor')).toHaveValue('Slow search results');
  await b.page.keyboard.type(' (Bea)');
  await b.page.keyboard.press('Escape');
  await drag(b.page, centre, { x: centre.x + 30, y: centre.y + 20 });
  // A drag sends its position as it goes: wait until B's sticky has stopped moving.
  await expect
    .poll(async () => {
      const first = await objectNamed(b.page, 'Slow search results');
      await b.page.waitForTimeout(200);
      const second = await objectNamed(b.page, 'Slow search results');
      return first?.x !== target.x && first?.x === second?.x && first?.y === second?.y;
    })
    .toBe(true);
  // Then until C sees the same sticky as B. Compared live on both sides: a slow CI machine once read B's position just
  // before the drag's last update landed (1331.97 vs 1341.29), so a value taken once could never match.
  await expect
    .poll(async () => {
      const mine = await objectNamed(b.page, 'Slow search results (Bea)');
      const theirs = await objectNamed(c.page, 'Slow search results (Bea)');
      return Boolean(mine && theirs && mine.x === theirs.x && mine.y === theirs.y);
    })
    .toBe(true);
  const edited = await objectNamed(b.page, 'Slow search results (Bea)');

  // C undoes the AI change from the panel.
  await c.page.getByTestId('ai-button').click();
  const job = c.page.getByTestId('ai-job').first();
  await job.getByRole('button', { name: 'Undo AI change' }).click();
  await expect(c.page.getByTestId('ai-notice').locator('p')).toHaveText(
    'AI change undone for everyone. 1 item kept because people edited it.',
  );
  await expect(job).toHaveAttribute('data-batch', 'undone');

  // Every browser ends with the same board: frames gone, notes back where they were, B's sticky as B left it.
  await expect.poll(() => frameCount(a.page)).toBe(0);
  await expect.poll(() => boardOf(b.page)).toEqual(await boardOf(a.page));
  await expect.poll(() => boardOf(c.page)).toEqual(await boardOf(a.page));
  const final = await boardOf(a.page);
  for (const [i, text] of NOTES.entries()) {
    const note = final.find((o) => o.text?.startsWith(text));
    if (text === 'Slow search results') {
      expect(note).toMatchObject({ text: 'Slow search results (Bea)', x: edited?.x, y: edited?.y, parent: null });
    } else {
      expect(note).toMatchObject({ text, ...at(i), parent: null });
    }
  }

  // A (whose panel is still open from asking) sees who undid it, and could redo it.
  await expect(a.page.getByTestId('ai-panel')).toBeVisible();
  const aJob = a.page.getByTestId('ai-job').first();
  await expect(aJob.getByTestId('ai-undone')).toHaveText('Undone by Cy Guest.');
  await expect(aJob.getByRole('button', { name: 'Redo AI change' })).toBeVisible();

  for (const person of [a, b, c]) await person.close();
});

test('for the requester, Ctrl+Z undoes their AI change when it is their latest action; Ctrl+Shift+Z redoes it', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  for (const [i, text] of NOTES.entries()) {
    await addObject(request, session, { type: 'sticky', ...at(i), w: 160, h: 120, text });
  }
  const canvas = await openBoard(page, session, session.editor_token);
  await page.getByTestId('ai-button').click();
  await page.getByTestId('ai-cluster').click();
  await expect(page.getByTestId('ai-job').first()).toHaveAttribute('data-state', 'done');
  await expect.poll(() => frameCount(page)).toBe(3);

  await canvas.focus();
  await page.keyboard.press('Control+z');
  await expect.poll(() => frameCount(page)).toBe(0);
  await expect(page.getByTestId('ai-notice').locator('p')).toHaveText('AI change undone for everyone.');
  expect((await objectNamed(page, 'Dark mode please'))?.x).toBe(at(4).x);

  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => frameCount(page)).toBe(3);
  await expect(page.getByTestId('ai-notice').locator('p')).toHaveText('AI change redone for everyone.');
});
