import { type APIRequestContext, expect, type Page, test } from '@playwright/test';

/**
 * Section 1 and 3 in a real browser: board links with tokens, one person per tab, the /test page, and REST writes
 * reaching an open board live. Every tab connects to the real server (no BroadcastChannel shortcut).
 */
interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}

async function newSession(request: APIRequestContext): Promise<Session> {
  const response = await request.post('/api/eval/session');
  expect(response.ok()).toBe(true);
  return (await response.json()) as Session;
}

async function openBoard(page: Page, boardId: string, token: string, via: 'hash' | 'query' = 'hash') {
  await page.goto(via === 'hash' ? `/board/${boardId}#token=${token}` : `/board/${boardId}?token=${token}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
}

test('the /test page creates a board with an open link, a copy button and a QR code per role', async ({ page }) => {
  await page.goto('/test');
  await page.getByRole('button', { name: 'Create a 4-user test board' }).click();
  for (const role of ['owner', 'editor', 'commenter', 'viewer']) {
    const card = page.locator(`[data-role="${role}"]`);
    await expect(card.getByRole('link', { name: 'Open in new tab' })).toHaveAttribute(
      'href',
      /^http:\/\/127\.0\.0\.1:\d+\/board\/[A-Za-z0-9_-]+#token=mev_[A-Za-z0-9_-]+$/,
    );
    await expect(card.getByRole('button', { name: 'Copy link' })).toBeVisible();
    await expect(card.getByRole('img', { name: `QR code to open the board as ${role} on a phone` })).toBeVisible();
  }
});

test('a role link opened in a new tab connects as that role, and the token leaves the address bar', async ({
  page,
  context,
}) => {
  await page.goto('/test');
  await page.getByRole('button', { name: 'Create a 4-user test board' }).click();
  const [tab] = await Promise.all([context.waitForEvent('page'), page.getByTestId('open-editor').click()]);
  await expect(tab.locator('[role="status"][data-state="live"]')).toBeVisible();
  expect(tab.url()).not.toContain('token');
  expect(tab.url()).toMatch(/\/board\/[A-Za-z0-9_-]+$/);
  await expect(tab.getByText('Eval editor')).toBeVisible();

  await tab.reload(); // the token lives in this tab's sessionStorage
  await expect(tab.locator('[role="status"][data-state="live"]')).toBeVisible();
});

test('two tabs in one browser are two different people, and each sees the other', async ({ context, request }) => {
  const session = await newSession(request);
  const ownerTab = await context.newPage();
  const viewerTab = await context.newPage();
  await openBoard(ownerTab, session.board_id, session.owner_token);
  await openBoard(viewerTab, session.board_id, session.viewer_token);

  await expect(ownerTab.getByText('Eval owner')).toBeVisible();
  await expect(viewerTab.getByText('Eval viewer')).toBeVisible();
  await expect(viewerTab.getByText('Read-only')).toBeVisible();
  await expect(ownerTab.getByText('Read-only')).toHaveCount(0);
  await expect(ownerTab.getByTestId('participants').locator('[data-name="Eval viewer"]')).toBeVisible();
  await expect(viewerTab.getByTestId('participants').locator('[data-name="Eval owner"]')).toBeVisible();
});

test('?token= works too, and is removed from the address bar', async ({ page, request }) => {
  const session = await newSession(request);
  await openBoard(page, session.board_id, session.commenter_token, 'query');
  expect(page.url()).not.toContain('token');
  await expect(page.getByText('Eval commenter')).toBeVisible();
});

test('a session token in a link is refused, and removed from the address bar anyway', async ({ page, request }) => {
  const session = await newSession(request);
  await page.goto(`/board/${session.board_id}#token=mss_this-looks-like-a-session-token-000`);
  await expect(page.getByRole('heading', { name: 'This link cannot be used' })).toBeVisible();
  expect(page.url()).not.toContain('token');
});

test('a write through the API appears in an open board without a refresh', async ({ page, request }) => {
  const session = await newSession(request);
  await openBoard(page, session.board_id, session.viewer_token);
  await expect(page.getByTestId('object-count')).toHaveText('No objects yet.');

  const response = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.editor_token}` },
    data: { type: 'sticky', x: 10, y: 20, w: 120, h: 80, text: 'written through the API' },
  });
  const { id } = (await response.json()) as { id: string };

  await expect(page.getByTestId('object-count')).toHaveText('1 object on this board.');
  const item = page.getByTestId('board-objects').locator(`li[data-object-id="${id}"]`);
  await expect(item).toHaveAttribute('data-type', 'sticky');
  await expect(item).toHaveText('written through the API');
});
