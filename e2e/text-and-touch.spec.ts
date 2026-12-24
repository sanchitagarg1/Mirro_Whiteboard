import { expect, type Page, test } from '@playwright/test';
import {
  addObject,
  cameraOf,
  newSession,
  objects,
  openBoard,
  otherPerson,
  patchObject,
  textOf,
  toPage,
  zoomOf,
} from './helpers';

/**
 * Text editing and touch (section 7, step 13): a textarea over the object bound to its shared text, with minimal
 * changes at the caret and the caret kept in place when others type; touch pan, pinch, select, move and edit.
 */

test('a new sticky is ready for typing; Escape finishes and returns to the board', async ({ page, request }) => {
  const session = await newSession(request);
  const canvas = await openBoard(page, session, session.editor_token);
  await page.keyboard.press('n');
  const at = await toPage(page, { x: 0, y: 0 });
  await page.mouse.click(at.x, at.y);

  const editor = page.getByTestId('text-editor');
  await expect(editor).toBeFocused();
  await page.keyboard.type('Hello board');
  await expect.poll(async () => (await objects(request, session))[0]?.text).toBe('Hello board');

  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await expect(canvas).toBeFocused();
});

test('double-click edits existing text, inserting where the caret is', async ({ page, request }) => {
  const session = await newSession(request);
  const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: 'ac' });
  await openBoard(page, session, session.editor_token);
  const at = await toPage(page, { x: 100, y: 100 });
  await page.mouse.dblclick(at.x, at.y);
  const editor = page.getByTestId('text-editor');
  await expect(editor).toHaveValue('ac');
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type('b');
  await expect.poll(() => textOf(request, session, id)).toBe('abc');
});

test('the caret stays on its character when someone else edits the same text', async ({ page, request }) => {
  const session = await newSession(request);
  const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 240, h: 200, text: 'world' });
  await openBoard(page, session, session.editor_token);
  const at = await toPage(page, { x: 100, y: 100 });
  await page.mouse.dblclick(at.x, at.y); // caret after "world"
  const editor = page.getByTestId('text-editor');
  await expect(editor).toBeFocused();

  await patchObject(request, session, id, { text: 'hello world' }); // someone adds "hello " in front
  await expect(editor).toHaveValue('hello world');
  await page.keyboard.type('!');
  await expect.poll(() => textOf(request, session, id)).toBe('hello world!');
});

test('two people typing in one sticky at the same time both keep their words', async ({ page, request, browser }) => {
  const session = await newSession(request);
  const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 300, h: 200, text: 'middle' });
  await openBoard(page, session, session.editor_token);
  const other = await otherPerson(browser, session, session.owner_token);

  const mine = await toPage(page, { x: 150, y: 100 });
  await page.mouse.dblclick(mine.x, mine.y); // caret at the end
  const theirs = await toPage(other.page, { x: 150, y: 100 });
  await other.page.mouse.dblclick(theirs.x, theirs.y);
  await other.page.keyboard.press('Control+Home'); // caret at the start
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await expect(other.page.getByTestId('text-editor')).toBeFocused();

  await Promise.all([page.keyboard.type(' end', { delay: 40 }), other.page.keyboard.type('start ', { delay: 40 })]);
  await expect.poll(() => textOf(request, session, id)).toBe('start middle end');
  await expect(page.getByTestId('text-editor')).toHaveValue('start middle end');
  await expect(other.page.getByTestId('text-editor')).toHaveValue('start middle end');
  await other.close();
});

test('Ctrl+Z while typing undoes the typing, not the new sticky', async ({ page, request }) => {
  const session = await newSession(request);
  await openBoard(page, session, session.editor_token);
  await page.keyboard.press('n');
  const at = await toPage(page, { x: 0, y: 0 });
  await page.mouse.click(at.x, at.y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type('abc');
  await expect.poll(async () => (await objects(request, session))[0]?.text).toBe('abc');

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await objects(request, session)).map((o) => o.text)).toEqual(['']);
  await expect(page.getByTestId('text-editor')).toHaveValue('');
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(async () => (await objects(request, session))[0]?.text).toBe('abc');
});

test('text objects fit their text, and an empty one disappears; a frame title is edited above the frame', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  const frame = await addObject(request, session, { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: 'Frame' });
  await openBoard(page, session, session.editor_token);

  await page.keyboard.press('t');
  const spot = await toPage(page, { x: 200, y: 400 });
  await page.mouse.click(spot.x, spot.y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.type('Heading');
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => (await objects(request, session)).find((o) => o.type === 'text'))
    .toMatchObject({ text: 'Heading', h: 26 }); // one line at 20 px x 1.3

  await page.keyboard.press('t');
  const empty = await toPage(page, { x: 560, y: 400 }); // beside the first one, in view
  await page.mouse.click(empty.x, empty.y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await objects(request, session)).filter((o) => o.type === 'text').length).toBe(1);

  // The frame title is painted just above the frame's top-left corner.
  const title = await toPage(page, { x: 20, y: -12 });
  await page.mouse.dblclick(title.x, title.y);
  await expect(page.getByTestId('text-editor')).toHaveAttribute('aria-label', 'Frame title');
  await page.keyboard.type('Ideas'); // the old title was selected, so this replaces it
  await page.keyboard.press('Enter');
  await expect.poll(() => textOf(request, session, frame)).toBe('Ideas');
  await expect(page.getByTestId('text-editor')).toBeHidden();
});

test('a viewer cannot open the text editor', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 200, text: 'read me' });
  await openBoard(page, session, session.viewer_token);
  const at = await toPage(page, { x: 100, y: 100 });
  await page.mouse.dblclick(at.x, at.y);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('text-editor')).toBeHidden();
});

test('a keyboard composition (phone keyboards, Chinese input) is written whole, keeping a concurrent edit', async ({
  page,
  request,
}) => {
  const session = await newSession(request);
  const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 240, h: 200, text: 'world ' });
  await openBoard(page, session, session.editor_token);
  const at = await toPage(page, { x: 100, y: 100 });
  await page.mouse.dblclick(at.x, at.y);
  await expect(page.getByTestId('text-editor')).toBeFocused();
  const cdp = await page.context().newCDPSession(page);

  await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await patchObject(request, session, id, { text: 'hello world ' }); // arrives mid-composition
  await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
  expect(await textOf(request, session, id)).toBe('hello world '); // nothing half-typed was shared
  await cdp.send('Input.insertText', { text: '你好' }); // commit
  await expect.poll(() => textOf(request, session, id)).toBe('hello world 你好');
  await expect(page.getByTestId('text-editor')).toHaveValue('hello world 你好');
});

// --- touch -------------------------------------------------------------------------------------------------------

const phone = { viewport: { width: 390, height: 780 }, hasTouch: true };

/** Raw touch input through the browser's DevTools protocol (Chromium), including two fingers at once. */
async function fingers(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: Array<{ x: number; y: number }>) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map((p, id) => ({ x: p.x, y: p.y, id })) });
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  return {
    async drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 8) {
      await send('touchStart', [from]);
      for (let i = 1; i <= steps; i++) {
        await send('touchMove', [{ x: lerp(from.x, to.x, i / steps), y: lerp(from.y, to.y, i / steps) }]);
      }
      await send('touchEnd', []);
    },
    async pinch(center: { x: number; y: number }, fromGap: number, toGap: number, steps = 8) {
      const at = (gap: number) => [
        { x: center.x - gap / 2, y: center.y },
        { x: center.x + gap / 2, y: center.y },
      ];
      await send('touchStart', at(fromGap));
      for (let i = 1; i <= steps; i++) await send('touchMove', at(lerp(fromGap, toGap, i / steps)));
      await send('touchEnd', []);
    },
  };
}

test.describe('on a touch screen', () => {
  test.use(phone);

  test('tap a tool then the board to add a sticky and type; double-tap edits', async ({ page, request }) => {
    const session = await newSession(request);
    const id = await addObject(request, session, { type: 'sticky', x: 300, y: 0, w: 160, h: 160, text: 'old' });
    await openBoard(page, session, session.editor_token);

    await page.getByRole('button', { name: 'Sticky note (N)' }).tap();
    const spot = await toPage(page, { x: 380, y: 300 }); // empty board below the old note, in view
    await page.touchscreen.tap(spot.x, spot.y);
    await expect(page.getByTestId('text-editor')).toBeFocused();
    await page.keyboard.type('from my phone');
    await expect.poll(async () => (await objects(request, session)).some((o) => o.text === 'from my phone')).toBe(true);
    await page.keyboard.press('Escape');

    const old = await toPage(page, { x: 380, y: 80 });
    await page.touchscreen.tap(old.x, old.y);
    await page.touchscreen.tap(old.x, old.y);
    await expect(page.getByTestId('text-editor')).toHaveValue('old');
    await page.keyboard.type(' and new');
    await expect.poll(() => textOf(request, session, id)).toBe('old and new');
  });

  test('one finger moves an object, or pans on empty board and clears the selection; two fingers pinch-zoom', async ({
    page,
    request,
  }) => {
    const session = await newSession(request);
    const id = await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 160, h: 160, text: 'drag me' });
    await addObject(request, session, { type: 'rect', x: 0, y: 400, w: 160, h: 100, text: '' });
    await openBoard(page, session, session.editor_token);
    const touch = await fingers(page);
    const zoom = await zoomOf(page);

    // Drag the sticky 60 screen pixels to the right.
    const from = await toPage(page, { x: 80, y: 80 });
    await touch.drag(from, { x: from.x + 60, y: from.y });
    await expect
      .poll(async () => (await objects(request, session)).find((o) => o.id === id)?.x)
      .toBeCloseTo(60 / zoom, 0);
    await expect(page.getByRole('button', { name: 'Delete (Del)' })).toBeEnabled(); // it is selected

    // One finger on empty board pans and deselects.
    const before = await cameraOf(page);
    const empty = await toPage(page, { x: 80, y: 280 }); // between the two objects
    await touch.drag(empty, { x: empty.x - 50, y: empty.y - 40 });
    const after = await cameraOf(page);
    expect(after.x - before.x).toBeCloseTo(50 / zoom, 0);
    expect(after.y - before.y).toBeCloseTo(40 / zoom, 0);
    await expect(page.getByRole('button', { name: 'Delete (Del)' })).toBeDisabled();

    // Two fingers spreading apart zoom in about the point between them.
    await touch.pinch({ x: 195, y: 400 }, 80, 200);
    await expect.poll(() => zoomOf(page)).toBeCloseTo(zoom * 2.5, 1);
    // Nothing was moved or created by the gestures.
    expect((await objects(request, session)).length).toBe(2);
  });
});
