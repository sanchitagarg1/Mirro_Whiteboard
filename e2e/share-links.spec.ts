import { type Browser, expect, type Page, test } from '@playwright/test';

/**
 * Share links in the browser (P3, sections 3 and 5): an owner creates a link, a guest joins by typing a name, a
 * signed-in person joins as themselves, and changing or revoking the link applies to open boards at once.
 */

const uniqueEmail = (name: string) =>
  `${name.toLowerCase().replace(/[^a-z]/g, '')}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;

async function person(browser: Browser, name: string | null) {
  const context = await browser.newContext();
  const page = await context.newPage();
  if (name) {
    const response = await page.request.post('/api/auth/signup', {
      data: { email: uniqueEmail(name), password: 'long enough', name },
    });
    expect(response.status()).toBe(201);
  }
  return { page, close: () => context.close() };
}

/** The owner creates a board and a share link from the Share dialog; returns the board id and the link. */
async function boardWithLink(page: Page, role: 'editor' | 'commenter' | 'viewer' = 'editor') {
  const { body } = await page.request
    .get('/api/workspaces')
    .then(async (response) => ({ body: (await response.json()) as { workspaces: Array<{ id: string }> } }));
  const created = await page.request.post(`/api/workspaces/${body.workspaces[0]?.id}/boards`, {
    data: { name: 'Plan' },
  });
  const boardId = ((await created.json()) as { board: { id: string } }).board.id;
  await page.goto(`/board/${boardId}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await page.getByRole('button', { name: 'Share' }).click();
  const dialog = page.getByRole('dialog', { name: 'Share this board' });
  await dialog.getByLabel('Anyone with the link').selectOption(role);
  await dialog.getByRole('button', { name: 'Create link' }).click();
  const url = await dialog.getByLabel('New share link').inputValue();
  expect(url).toMatch(new RegExp(`/board/${boardId}#token=msh_`));
  return { boardId, url, dialog };
}

test('a guest joins by name; the link’s role change and revocation reach the open board at once', async ({
  browser,
}) => {
  const owner = await person(browser, 'Owner');
  const guest = await person(browser, null);
  const { url, dialog } = await boardWithLink(owner.page);

  await guest.page.goto(url);
  await expect(guest.page.getByRole('heading', { name: 'Join “Plan”' })).toBeVisible();
  await expect(guest.page.getByText('With this link you can edit.')).toBeVisible();
  expect(guest.page.url()).not.toContain('token'); // removed from the address bar at once
  await guest.page.getByLabel('Your name').fill('Gil Guest');
  await guest.page.getByRole('button', { name: 'Join as a guest' }).click();
  await expect(guest.page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await expect(guest.page.getByTitle('You')).toContainText('Gil Guest · editor');
  await expect(owner.page.getByTestId('participants').locator('[data-name="Gil Guest"]')).toBeVisible();

  // The guest edits; a reload keeps the guest's identity (this tab only).
  await guest.page.getByTestId('canvas').focus();
  await guest.page.keyboard.press('n');
  const box = await guest.page.getByTestId('canvas').boundingBox();
  if (!box) throw new Error('no canvas');
  await guest.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await guest.page.keyboard.type('from a guest');
  await guest.page.keyboard.press('Escape');
  await guest.page.reload();
  await expect(guest.page.getByTitle('You')).toContainText('Gil Guest');
  await expect(guest.page.getByTestId('object-count')).toHaveText('1 object on this board.');

  // The owner reopens Share (the list is read when the dialog opens) and makes the link view-only: the guest's
  // board turns read-only without a reload.
  await dialog.getByRole('button', { name: 'Close' }).click();
  await owner.page.getByRole('button', { name: 'Share' }).click();
  const links = owner.page
    .getByRole('dialog', { name: 'Share this board' })
    .getByRole('list', { name: 'Active share links' });
  await expect(links.getByText('1 joined')).toBeVisible();
  await links.getByLabel('Role for people with this link').selectOption('viewer');
  await expect(guest.page.getByText('Read-only')).toBeVisible();

  // Revoked: the guest's board says access is gone, and stays gone after a reload.
  await links.getByRole('button', { name: 'Revoke' }).click();
  await expect(guest.page.getByRole('heading', { name: 'You no longer have access to this board' })).toBeVisible();
  await guest.page.reload();
  await expect(guest.page.getByRole('heading', { name: 'You no longer have access to this board' })).toBeVisible();

  // The link itself no longer works for anyone new.
  const late = await person(browser, null);
  await late.page.goto(url);
  await expect(late.page.getByRole('heading', { name: 'This link no longer works' })).toBeVisible();
  await Promise.all([owner.close(), guest.close(), late.close()]);
});

test('a signed-in person joins as themselves and finds the board under “Shared with you”', async ({ browser }) => {
  const owner = await person(browser, 'Owner');
  const member = await person(browser, 'Mia Member');
  const { url } = await boardWithLink(owner.page, 'commenter');

  await member.page.goto(url);
  await member.page.getByRole('button', { name: 'Join as Mia Member' }).click();
  await expect(member.page.locator('[role="status"][data-state="live"]')).toBeVisible();
  await expect(member.page.getByTitle('You')).toContainText('Mia Member · commenter');
  await expect(member.page.getByText('Read-only')).toBeVisible(); // commenters cannot change the board

  await member.page.goto('/');
  await expect(
    member.page.getByRole('region', { name: 'Shared with you' }).getByRole('link', { name: /Plan/ }),
  ).toBeVisible();
  await Promise.all([owner.close(), member.close()]);
});

test('the start page keeps test boards apart, in a Testing card', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Create an account' })).toBeVisible();
  const testing = page.getByRole('region', { name: 'Testing' });
  await expect(testing).toContainText('EVAL_MODE');
  await expect(testing.getByRole('link', { name: 'Create a test board' })).toHaveAttribute('href', '/test');
});
