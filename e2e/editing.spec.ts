import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test';

/**
 * Editing on the canvas (section 7, step 12): tools, create, select, marquee, move, resize, connectors, delete,
 * nudge, copy, paste, duplicate, colours, z-order and per-user undo. Every check reads the board back through the
 * REST API, so it proves the change reached the server, not just the screen.
 */
interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  viewer_token: string;
}

interface ApiObject {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: string;
  text: string;
  color: string | null;
  parentId: string | null;
  from: string | null;
  to: string | null;
  createdBy: string | null;
}

async function newSession(request: APIRequestContext): Promise<Session> {
  return (await (await request.post('/api/eval/session')).json()) as Session;
}

async function addObject(request: APIRequestContext, session: Session, body: Record<string, unknown>) {
  const response = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: body,
  });
  return ((await response.json()) as { id: string }).id;
}

async function objects(request: APIRequestContext, session: Session): Promise<ApiObject[]> {
  const response = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  return ((await response.json()) as { objects: ApiObject[] }).objects;
}

async function openBoard(page: Page, session: Session, token: string) {
  await page.goto(`/board/${session.board_id}#token=${token}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  const canvas = page.getByTestId('canvas');
  await canvas.focus();
  return canvas;
}

/** Page coordinates of a board point, from the camera the canvas exposes. */
async function toPage(page: Page, point: { x: number; y: number }) {
  return page.getByTestId('canvas').evaluate((element, point) => {
    const data = (element as HTMLElement).dataset;
    const rect = element.getBoundingClientRect();
    const zoom = Number(data.zoom);
    return {
      x: rect.left + (point.x - Number(data.cameraX)) * zoom,
      y: rect.top + (point.y - Number(data.cameraY)) * zoom,
    };
  }, point);
}

async function zoomOf(page: Page) {
  return Number(await page.getByTestId('canvas').getAttribute('data-zoom'));
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}

test('N then click adds a sticky; R then drag draws a rectangle of that size', async ({ page, request }) => {
  const session = await newSession(request);
  await openBoard(page, session, session.editor_token);
  await expect(page.getByText('This board is empty')).toBeVisible();

  await page.keyboard.press('n');
  await expect(page.getByRole('button', { name: 'Sticky note (N)' })).toHaveAttribute('aria-pressed', 'true');
  const at = await toPage(page, { x: 0, y: 0 });
  await page.mouse.click(at.x, at.y);
  await expect.poll(async () => (await objects(request, session)).map((o) => o.type)).toEqual(['sticky']);
  expect((await objects(request, session))[0]?.createdBy).toBeTruthy(); // the author is recorded
  // Back to the select tool afterwards, with the new sticky selected.
  await expect(page.getByRole('button', { name: 'Select (V)' })).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('canvas').focus();
  await page.keyboard.press('Escape');
  await page.keyboard.press('r');
  const zoom = await zoomOf(page);
  const start = await toPage(page, { x: 300, y: 300 });
  await drag(page, start, { x: start.x + 200 * zoom, y: start.y + 120 * zoom });
  await expect.poll(async () => (await objects(request, session)).length).toBe(2);
  const rect = (await objects(request, session)).find((o) => o.type === 'rect');
  expect(rect?.x).toBeCloseTo(300, 0);
  expect(rect?.w).toBeCloseTo(200, 0);
  expect(rect?.h).toBeCloseTo(120, 0);
});

test('dragging moves the selection, and the whole drag is one undo step', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: 'Move me' });
  await addObject(request, session, { type: 'rect', x: 400, y: 400, w: 100, h: 100, text: '' }); // keeps fit stable
  await openBoard(page, session, session.editor_token);
  const zoom = await zoomOf(page);
  const from = await toPage(page, { x: 100, y: 100 });
  await drag(page, from, { x: from.x + 150 * zoom, y: from.y + 50 * zoom });

  await expect
    .poll(async () => (await objects(request, session)).find((o) => o.text === 'Move me')?.x)
    .toBeCloseTo(150, 0);
  const moved = (await objects(request, session)).find((o) => o.text === 'Move me');
  expect(moved?.y).toBeCloseTo(50, 0);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'Move me')?.x).toBe(0);
  await page.keyboard.press('Control+Shift+z');
  await expect
    .poll(async () => (await objects(request, session)).find((o) => o.text === 'Move me')?.x)
    .toBeCloseTo(150, 0);
});

test('a selection box picks objects; Delete removes them; arrows nudge', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'a' });
  await addObject(request, session, { type: 'sticky', x: 150, y: 0, w: 100, h: 100, text: 'b' });
  await addObject(request, session, { type: 'sticky', x: 600, y: 600, w: 100, h: 100, text: 'far' });
  await openBoard(page, session, session.editor_token);

  // Click one, then nudge: 1 unit, 10 with Shift.
  const a = await toPage(page, { x: 50, y: 50 });
  await page.mouse.click(a.x, a.y);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'a')?.x).toBe(1);
  expect((await objects(request, session)).find((o) => o.text === 'a')?.y).toBe(10);

  // A box around a and b (starting on empty board, away from the floating toolbar), then Delete.
  const from = await toPage(page, { x: 300, y: 160 });
  const to = await toPage(page, { x: -30, y: -30 });
  await drag(page, from, to);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await objects(request, session)).map((o) => o.text)).toEqual(['far']);
});

test('the corner handle resizes; dropping a sticky into a frame makes it a child that moves with it', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  const frame = await addObject(request, session, { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: 'Ideas' });
  await addObject(request, session, { type: 'sticky', x: 600, y: 0, w: 100, h: 100, text: 'note' });
  await openBoard(page, session, session.editor_token);
  const zoom = await zoomOf(page);

  // Select the sticky and drag its bottom-right handle by 50 board units.
  const sticky = await toPage(page, { x: 650, y: 50 });
  await page.mouse.click(sticky.x, sticky.y);
  const corner = await toPage(page, { x: 700, y: 100 });
  await drag(page, corner, { x: corner.x + 50 * zoom, y: corner.y + 50 * zoom });
  await expect
    .poll(async () => (await objects(request, session)).find((o) => o.text === 'note')?.w)
    .toBeCloseTo(150, 0);

  // Drag it into the frame: it becomes the frame's child.
  const inside = await toPage(page, { x: 675, y: 75 });
  const target = await toPage(page, { x: 150, y: 150 });
  await drag(page, inside, target);
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'note')?.parentId).toBe(frame);

  // Moving the frame (by its title) carries the sticky along.
  const before = (await objects(request, session)).find((o) => o.text === 'note') as ApiObject;
  const title = await toPage(page, { x: 20, y: -10 });
  await drag(page, title, { x: title.x + 100 * zoom, y: title.y });
  await expect.poll(async () => (await objects(request, session)).find((o) => o.id === frame)?.x).toBeCloseTo(100, 0);
  expect((await objects(request, session)).find((o) => o.text === 'note')?.x).toBeCloseTo(before.x + 100, 0);
});

test('the connector tool joins two objects', async ({ page, request }) => {
  const session = await newSession(request);
  const left = await addObject(request, session, { type: 'rect', x: 0, y: 0, w: 120, h: 80, text: '' });
  const right = await addObject(request, session, { type: 'ellipse', x: 400, y: 0, w: 120, h: 80, text: '' });
  await openBoard(page, session, session.editor_token);
  await page.keyboard.press('c');
  await drag(page, await toPage(page, { x: 60, y: 40 }), await toPage(page, { x: 460, y: 40 }));
  await expect
    .poll(async () => (await objects(request, session)).find((o) => o.type === 'connector'))
    .toMatchObject({ from: left, to: right });
});

test('copy, paste and duplicate; colours and bring to front from the toolbar', async ({ page, request, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'copy me', color: 'yellow' });
  await addObject(request, session, { type: 'sticky', x: 300, y: 300, w: 100, h: 100, text: 'top' });
  await openBoard(page, session, session.editor_token);

  const at = await toPage(page, { x: 50, y: 50 });
  await page.mouse.click(at.x, at.y);
  await page.keyboard.press('Control+d');
  await expect.poll(async () => (await objects(request, session)).filter((o) => o.text === 'copy me').length).toBe(2);

  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');
  await expect.poll(async () => (await objects(request, session)).filter((o) => o.text === 'copy me').length).toBe(3);

  // The pasted copy is selected: make it blue and bring it to the front.
  await page.getByRole('button', { name: 'Colour blue' }).click();
  await page.getByRole('button', { name: 'Bring to front (])' }).click();
  await expect.poll(async () => (await objects(request, session)).filter((o) => o.color === 'blue').length).toBe(1);
  const all = await objects(request, session);
  const blue = all.find((o) => o.color === 'blue') as ApiObject;
  expect(all.every((o) => o.id === blue.id || o.z < blue.z)).toBe(true);

  // A mouse click on the toolbar leaves keyboard focus on the board, so shortcuts keep working.
  await expect(page.getByTestId('canvas')).toBeFocused();
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await objects(request, session)).some((o) => o.color === 'blue')).toBe(false);
});

test('a viewer has only Select and Pan, and cannot create anything', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'look only' });
  await openBoard(page, session, session.viewer_token);
  await expect(page.getByTestId('toolbar').getByRole('button')).toHaveCount(2);

  await page.keyboard.press('n');
  const at = await toPage(page, { x: 300, y: 300 });
  await page.mouse.click(at.x, at.y);
  const sticky = await toPage(page, { x: 50, y: 50 });
  await page.mouse.click(sticky.x, sticky.y);
  await page.keyboard.press('Delete');
  await page.waitForTimeout(300);
  expect((await objects(request, session)).map((o) => o.text)).toEqual(['look only']);
});

async function secondUser(browser: Browser, session: Session) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await openBoard(page, session, session.owner_token);
  return { page, close: () => context.close() };
}

test("undo reverts only my own change, never another person's", async ({ page, request, browser }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 100, h: 100, text: 'mine' });
  await addObject(request, session, { type: 'sticky', x: 300, y: 0, w: 100, h: 100, text: 'theirs' });
  await openBoard(page, session, session.editor_token);
  const other = await secondUser(browser, session);

  // I move "mine"; then the other person moves "theirs".
  const mine = await toPage(page, { x: 50, y: 50 });
  await page.mouse.click(mine.x, mine.y);
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'mine')?.x).toBe(10);
  const theirs = await toPage(other.page, { x: 350, y: 50 });
  await other.page.mouse.click(theirs.x, theirs.y);
  await other.page.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'theirs')?.y).toBe(10);

  // My undo puts "mine" back and leaves their move alone.
  await page.getByTestId('canvas').focus();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await objects(request, session)).find((o) => o.text === 'mine')?.x).toBe(0);
  expect((await objects(request, session)).find((o) => o.text === 'theirs')?.y).toBe(10);
  await other.close();
});
