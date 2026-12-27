import { type Browser, expect, type Page, test } from '@playwright/test';

/**
 * Workspaces, boards and members in the browser (P3): a personal workspace at sign-up, boards opened with the
 * sign-in, members added by email, and a live board that turns read-only, then closes, when an owner changes access.
 */

const uniqueEmail = (name: string) =>
  `${name.toLowerCase()}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;

/** Signs up through the page's own request context, so the session cookie lands in this browser. */
async function signedIn(page: Page, name: string) {
  const email = uniqueEmail(name);
  const response = await page.request.post('/api/auth/signup', { data: { email, password: 'long enough', name } });
  expect(response.status()).toBe(201);
  return { name, email };
}

async function newPerson(browser: Browser, name: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const person = await signedIn(page, name);
  return { ...person, page, close: () => context.close() };
}

async function createBoardFromHome(page: Page, workspaceName: string, boardName: string) {
  await page.goto('/');
  await page.getByRole('link', { name: new RegExp(workspaceName) }).click();
  await page.getByLabel('New board').fill(boardName);
  await page.getByRole('button', { name: 'Create board' }).click();
  await expect(page).toHaveURL(/\/board\/[A-Za-z0-9_-]+$/);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  return page.url().split('/board/')[1] as string;
}

test('a personal workspace, a new board opened with the sign-in, edited and renamed', async ({ page }) => {
  await signedIn(page, 'Ana');
  await page.goto('/');
  await expect(page.getByRole('link', { name: /Ana's workspace/ })).toBeVisible();

  const boardId = await createBoardFromHome(page, "Ana's workspace", 'Retro');
  await expect(page.getByRole('button', { name: 'Retro' })).toBeVisible(); // the title; editors can rename it
  await expect(page.getByTitle('You')).toContainText('Ana · owner');

  await page.getByTestId('canvas').focus();
  await page.keyboard.press('n');
  const box = await page.getByTestId('canvas').boundingBox();
  if (!box) throw new Error('no canvas');
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.keyboard.type('Went well');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('object-count')).toHaveText('1 object on this board.');

  await page.getByRole('button', { name: 'Retro' }).click();
  await page.getByLabel('Board name').fill('Sprint retro');
  await page.keyboard.press('Enter');
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sprint retro' })).toBeVisible();
  expect(page.url()).toContain(boardId);
});

test('a signed-out visitor to a board is sent to log in, then back to the board; the wrong account can switch', async ({
  page,
  browser,
}) => {
  const owner = await newPerson(browser, 'Owner');
  const boardId = await createBoardFromHome(owner.page, "Owner's workspace", 'Private');
  await owner.close();

  const email = uniqueEmail('Visitor');
  await page.request.post('/api/auth/signup', { data: { email, password: 'long enough', name: 'Visitor' } });
  await page.request.post('/api/auth/logout');
  await page.goto(`/board/${boardId}`);
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('long enough');
  await page.getByRole('button', { name: 'Log in' }).click();
  // Signed in now, but not a member: the board says so instead of showing anything.
  await expect(page.getByRole('heading', { name: 'Board not found' })).toBeVisible();

  // The wrong account can switch from there: signed out, then back to this board after signing in as its owner.
  await page.getByTestId('switch-account').click();
  await expect(page).toHaveURL(`/login?next=${encodeURIComponent(`/board/${boardId}`)}`);
  await page.getByLabel('Email').fill(owner.email);
  await page.getByLabel('Password').fill('long enough');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(`/board/${boardId}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
});

test('an owner adds a member by email; the member’s open board turns read-only, then closes, as access changes', async ({
  browser,
}) => {
  const ana = await newPerson(browser, 'Ana');
  const bo = await newPerson(browser, 'Bo');
  const boardId = await createBoardFromHome(ana.page, "Ana's workspace", 'Plan');

  // Ana adds Bo to her workspace from the workspace page.
  await ana.page.goto('/');
  await ana.page.getByRole('link', { name: /Ana's workspace/ }).click();
  await ana.page.getByLabel('Add a member by email').fill(bo.email);
  await ana.page.getByRole('button', { name: 'Add member' }).click();
  await expect(ana.page.getByRole('region', { name: 'Members' }).getByText(bo.email)).toBeVisible();

  // Bo finds the workspace and the board, and can edit (the default workspace access).
  await bo.page.goto('/');
  await bo.page.getByRole('link', { name: /Ana's workspace/ }).click();
  await bo.page.getByRole('link', { name: /Plan/ }).click();
  await expect(bo.page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await expect(bo.page.getByTestId('toolbar').getByRole('button', { name: 'Sticky note (N)' })).toBeVisible();

  // Ana, on the board, opens Share and makes the workspace view-only: Bo's board turns read-only at once.
  await ana.page.goto(`/board/${boardId}`);
  await ana.page.getByRole('button', { name: 'Share' }).click();
  const share = ana.page.getByRole('dialog', { name: 'Share this board' });
  await share.getByRole('combobox').first().selectOption('viewer');
  await expect(bo.page.getByText('Read-only')).toBeVisible();
  await expect(bo.page.getByTestId('toolbar').getByRole('button')).toHaveCount(2);
  await expect(bo.page.locator('[role="status"][data-state="live"]')).toBeVisible();

  // No access for the workspace: Bo's board says access is gone.
  await share.getByRole('combobox').first().selectOption('none');
  await expect(bo.page.getByRole('heading', { name: 'You no longer have access to this board' })).toBeVisible();

  // Added to the board directly (default role: can edit), Bo can open and edit it again.
  await share.getByLabel('Add a person by email').fill(bo.email);
  await share.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(share.getByText(bo.email)).toBeVisible();
  await bo.page.goto(`/board/${boardId}`);
  await expect(bo.page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await expect(bo.page.getByTestId('toolbar').getByRole('button', { name: 'Sticky note (N)' })).toBeVisible();

  await ana.close();
  await bo.close();
});

test('an owner deletes a board from the workspace page', async ({ page }) => {
  await signedIn(page, 'Dee');
  const boardId = await createBoardFromHome(page, "Dee's workspace", 'Old board');
  await page.goto('/');
  await page.getByRole('link', { name: /Dee's workspace/ }).click();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete board Old board' }).click();
  await expect(page.getByText('No boards yet.')).toBeVisible();
  await page.goto(`/board/${boardId}`);
  await expect(page.getByRole('heading', { name: 'Board not found' })).toBeVisible();
});
