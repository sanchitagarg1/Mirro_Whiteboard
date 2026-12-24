import { type APIRequestContext, type Browser, expect, type Page, test } from '@playwright/test';
import { type ApiObject, addObject, newSession, objects, openBoard, patchObject, type Session } from './helpers';

/**
 * Section 8, Playwright 1: six browsers edit one board at once for 30 seconds while REST calls also write. Afterwards
 * every browser and GET must hold exactly the same board, and nothing anyone did may be lost.
 *
 * Every action goes through the real UI (keyboard, mouse, the text editor) and the real server; no tab talks to
 * another directly (section 3). The board is laid out so the bookkeeping stays exact:
 *
 *   y   20..160  three shared stickies everyone types into, and one shared box everyone drags and recolours
 *   y  230..665  one column per browser, split into slots; only that browser creates, moves and deletes there
 *   x 1220..1390 the REST writers' column; only they create and patch there
 *
 * A seventh, read-only browser (the viewer) only watches, and must end up with the same board too.
 */

const EDIT_MS = Number(process.env.SIX_BROWSERS_MS ?? 30_000);
const BROWSERS = 6;
const COLORS = ['yellow', 'orange', 'red', 'pink', 'purple', 'blue', 'teal', 'green', 'gray'] as const;
const SHARED_STICKIES = [
  { x: 20, y: 20, w: 160, h: 140 },
  { x: 240, y: 20, w: 160, h: 140 },
  { x: 460, y: 20, w: 160, h: 140 },
];
const BOX = { minX: 760, maxX: 980, minY: 30, maxY: 60, w: 160, h: 100 }; // where the shared box's corner may go

/** The slots of browser `index`: two columns by five rows of 90 x 75 board units. */
function slotsOf(index: number) {
  const slots: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col < 2; col++) slots.push({ x: index * 200 + 5 + col * 100, y: 230 + row * 90, w: 90, h: 75 });
  }
  return slots;
}

/** A small seeded random generator, so a failing run can be replayed with SIX_BROWSERS_SEED. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Normal = Pick<
  ApiObject,
  'id' | 'type' | 'x' | 'y' | 'w' | 'h' | 'z' | 'text' | 'color' | 'parentId' | 'from' | 'to'
>;

const byId = (a: Normal, b: Normal) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function normal(object: ApiObject): Normal {
  const { id, type, x, y, w, h, z, text, color, parentId, from, to } = object;
  return { id, type, x, y, w, h, z, text, color, parentId, from, to };
}

/** The board as one browser has it, read from the hidden object list (section 7) with all its data attributes. */
async function boardInBrowser(page: Page): Promise<Normal[]> {
  const list = await page.getByTestId('board-objects').evaluate((element) =>
    Array.from(element.children).map((child) => {
      const data = (child as HTMLElement).dataset;
      const type = data.type ?? '';
      const shown = child.textContent ?? '';
      return {
        id: data.objectId ?? '',
        type,
        x: Number(data.x),
        y: Number(data.y),
        w: Number(data.w),
        h: Number(data.h),
        z: data.z ?? '',
        text: shown === `${type} (no text)` ? '' : shown,
        color: data.color ?? null,
        parentId: data.parentId ?? null,
        from: data.from ?? null,
        to: data.to ?? null,
      };
    }),
  );
  return list.sort(byId);
}

/** Page coordinates for board points, from a camera read once (nothing in this test moves the camera). */
async function projector(page: Page) {
  const camera = await page.getByTestId('canvas').evaluate((element) => {
    const data = (element as HTMLElement).dataset;
    const rect = element.getBoundingClientRect();
    return {
      x: Number(data.cameraX),
      y: Number(data.cameraY),
      zoom: Number(data.zoom),
      left: rect.left,
      top: rect.top,
    };
  });
  return {
    camera,
    at: (point: { x: number; y: number }) => ({
      x: camera.left + (point.x - camera.x) * camera.zoom,
      y: camera.top + (point.y - camera.y) * camera.zoom,
    }),
  };
}

/** True if the characters of `part` appear in `text` in the same order (not necessarily next to each other). */
function isSubsequence(part: string, text: string): boolean {
  let at = 0;
  for (const char of text) if (at < part.length && char === part[at]) at++;
  return at === part.length;
}

const sortedChars = (text: string) => [...text].sort().join('');

const centre = (box: { x: number; y: number; w: number; h: number }) => ({
  x: box.x + box.w / 2,
  y: box.y + box.h / 2,
});

async function mouseDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: 3 });
  await page.mouse.up();
}

interface BrowserLog {
  actions: number;
  /** Tag typed into each sticky this browser created, by slot; and the tags of stickies it deleted. */
  live: Map<number, string>;
  deleted: Set<string>;
  /** Words appended to each shared sticky. */
  words: string[][];
}

/** One person working for EDIT_MS through the UI: create, type, move, delete in their own slots; share the rest. */
async function person(
  page: Page,
  index: number,
  seed: number,
  deadline: number,
  request: APIRequestContext,
  session: Session,
) {
  const rng = random(seed);
  const { at } = await projector(page);
  const slots = slotsOf(index);
  const editor = page.getByTestId('text-editor');
  const log: BrowserLog = { actions: 0, live: new Map(), deleted: new Set(), words: SHARED_STICKIES.map(() => []) };
  let counter = 0;
  const freeSlots = () => slots.map((_, i) => i).filter((i) => !log.live.has(i));
  const pick = <T>(items: T[]) => items[Math.floor(rng() * items.length)] as T;

  while (Date.now() < deadline) {
    const roll = rng();
    const free = freeSlots();
    const mine = [...log.live.keys()];
    counter++;

    if (roll < 0.3 && free.length > 0) {
      // Create a sticky by dragging out its box, then type its tag.
      const slot = slots[pick(free)] as (typeof slots)[number];
      await page.keyboard.press('n');
      await mouseDrag(page, at({ x: slot.x, y: slot.y }), at({ x: slot.x + slot.w, y: slot.y + slot.h }));
      await expect(editor).toBeFocused({ timeout: 5_000 });
      const tag = `b${index}-${counter}`;
      await page.keyboard.type(tag);
      await page.keyboard.press('Escape');
      log.live.set(slots.indexOf(slot), tag);
    } else if (roll < 0.5 && mine.length > 0 && free.length > 0) {
      // Move one of mine to a free slot of mine.
      const from = pick(mine);
      const to = pick(free);
      await mouseDrag(
        page,
        at(centre(slots[from] as (typeof slots)[number])),
        at(centre(slots[to] as (typeof slots)[number])),
      );
      log.live.set(to, log.live.get(from) as string);
      log.live.delete(from);
    } else if (roll < 0.7) {
      // Append a word to a shared sticky, while others may be typing in it too.
      const which = Math.floor(rng() * SHARED_STICKIES.length);
      const point = at(centre(SHARED_STICKIES[which] as (typeof SHARED_STICKIES)[number]));
      await page.mouse.dblclick(point.x, point.y);
      await expect(editor).toBeFocused({ timeout: 5_000 });
      await page.keyboard.press('Control+End');
      const word = ` w${index}.${counter}`;
      await page.keyboard.type(word);
      await page.keyboard.press('Escape');
      log.words[which]?.push(word);
    } else if (roll < 0.85) {
      // Drag the shared box a little (others drag it too, so its position may already be different).
      const box = (await objects(request, session)).find((object) => object.text === 'shared box');
      if (box) {
        const dx = Math.min(BOX.maxX, Math.max(BOX.minX, box.x + (rng() - 0.5) * 80)) - box.x;
        const dy = Math.min(BOX.maxY, Math.max(BOX.minY, box.y + (rng() - 0.5) * 60)) - box.y;
        const from = at(centre(box));
        await mouseDrag(page, from, {
          x: from.x + dx * (at({ x: 1, y: 0 }).x - at({ x: 0, y: 0 }).x),
          y: from.y + dy * (at({ x: 0, y: 1 }).y - at({ x: 0, y: 0 }).y),
        });
      }
    } else if (roll < 0.95) {
      // Recolour the shared box from the toolbar.
      const box = (await objects(request, session)).find((object) => object.text === 'shared box');
      if (box) {
        const point = at(centre(box));
        await page.mouse.click(point.x, point.y);
        await page.getByRole('button', { name: `Colour ${pick([...COLORS])}` }).click();
      }
    } else if (mine.length > 0) {
      // Delete one of mine.
      const slot = pick(mine);
      const point = at(centre(slots[slot] as (typeof slots)[number]));
      await page.mouse.click(point.x, point.y);
      await page.keyboard.press('Delete');
      log.deleted.add(log.live.get(slot) as string);
      log.live.delete(slot);
    }
    log.actions++;
    await page.waitForTimeout(Math.floor(rng() * 60));
  }
  return log;
}

interface RestLog {
  requests: number;
  /** Last acknowledged state of each object this writer created. */
  objects: Map<string, { text: string; x: number; y: number }>;
}

/** A REST client writing at the same time: creates and patches its own stickies, recolours the shared box. */
async function restWriter(
  request: APIRequestContext,
  session: Session,
  writer: number,
  seed: number,
  deadline: number,
  boxId: string,
) {
  const rng = random(seed);
  const log: RestLog = { requests: 0, objects: new Map() };
  let counter = 0;
  while (Date.now() < deadline) {
    const roll = rng();
    counter++;
    if (log.objects.size < 4 || roll < 0.25) {
      const state = { text: `rest${writer}-${counter}`, x: 1225 + writer * 10, y: 230 + Math.floor(rng() * 390) };
      const id = await addObject(request, session, { type: 'sticky', ...state, w: 150, h: 70 });
      log.objects.set(id, state);
    } else if (roll < 0.85) {
      const id = [...log.objects.keys()][Math.floor(rng() * log.objects.size)] as string;
      const state = {
        text: `rest${writer}-${counter} (edited)`,
        x: 1225 + writer * 10,
        y: 230 + Math.floor(rng() * 390),
      };
      await patchObject(request, session, id, state);
      log.objects.set(id, state);
    } else {
      await patchObject(request, session, boxId, { color: COLORS[Math.floor(rng() * COLORS.length)] });
    }
    log.requests++;
    await new Promise((resolve) => setTimeout(resolve, Math.floor(rng() * 50)));
  }
  return log;
}

async function openAs(browser: Browser, session: Session, token: string) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  await openBoard(page, session, token);
  return { page, context };
}

test('six browsers and REST edit one board at once for 30 seconds; all end identical and nothing is lost', async ({
  browser,
  request,
}) => {
  test.setTimeout(EDIT_MS + 150_000);
  const seed = Number(process.env.SIX_BROWSERS_SEED ?? Date.now() % 1_000_000);
  console.log(`six-browser test seed ${seed} (replay with SIX_BROWSERS_SEED=${seed})`);
  const session = await newSession(request);

  // The fixed objects, created before anyone opens the board, so every browser's first view fits the same area.
  await addObject(request, session, { type: 'rect', x: 0, y: 0, w: 10, h: 10, text: '' }); // corner markers
  await addObject(request, session, { type: 'rect', x: 1390, y: 690, w: 10, h: 10, text: '' });
  const shared = [];
  for (const [i, box] of SHARED_STICKIES.entries()) {
    shared.push(await addObject(request, session, { type: 'sticky', ...box, text: `shared ${i + 1}` }));
  }
  const boxId = await addObject(request, session, {
    type: 'rect',
    x: 860,
    y: 40,
    w: BOX.w,
    h: BOX.h,
    text: 'shared box',
  });

  // Six people (each in their own browser context: own tab session, own socket), plus a viewer who only watches.
  const tokens = [session.owner_token, session.editor_token];
  const people = await Promise.all(
    Array.from({ length: BROWSERS }, (_, i) => openAs(browser, session, tokens[i % 2] as string)),
  );
  const viewer = await openAs(browser, session, session.viewer_token);
  const cameras = await Promise.all(people.map(async ({ page }) => (await projector(page)).camera));

  const deadline = Date.now() + EDIT_MS;
  const [browserLogs, restLogs] = await Promise.all([
    Promise.all(people.map(({ page }, i) => person(page, i, seed + i, deadline, request, session))),
    Promise.all([0, 1].map((writer) => restWriter(request, session, writer, seed + 100 + writer, deadline, boxId))),
  ]);

  // Quiet: everything every browser typed has reached the server.
  for (const { page } of [...people, viewer]) {
    await expect(page.locator('[role="status"]')).toHaveAttribute('data-state', 'live');
    await expect(page.locator('[role="status"]')).toHaveAttribute('data-unsynced', '0', { timeout: 20_000 });
  }

  // 1. Every browser (and the viewer) holds exactly what GET returns, field for field.
  const final = (await objects(request, session)).map(normal).sort(byId);
  for (const { page } of [...people, viewer]) {
    await expect
      .poll(async () => JSON.stringify(await boardInBrowser(page)), { timeout: 30_000 })
      .toBe(JSON.stringify(final));
  }

  // 2. Nothing lost. Every sticky a browser created and did not delete is there with its tag; deleted ones are gone.
  const texts = final.map((object) => object.text);
  for (const log of browserLogs) {
    for (const tag of log.live.values()) expect(texts.filter((text) => text === tag)).toHaveLength(1);
    for (const tag of log.deleted) expect(texts).not.toContain(tag);
  }
  // Every character typed into a shared sticky is there, and nothing else: the original text still leads, each word's
  // characters appear in order, and the text holds exactly the original characters plus every typed one. (Two people
  // typing at exactly the same spot at the same moment can end up with one word split around the other, as in any
  // real-time editor; the caret anchoring keeps words whole whenever updates arrive between keystrokes.)
  let whole = 0;
  for (const [i, id] of shared.entries()) {
    const text = final.find((object) => object.id === id)?.text ?? '';
    const original = `shared ${i + 1}`;
    const typed = browserLogs.flatMap((log) => log.words[i] ?? []);
    expect(text.startsWith(original)).toBe(true);
    for (const word of typed) expect(isSubsequence(word, text.slice(original.length))).toBe(true);
    expect(sortedChars(text)).toBe(sortedChars(original + typed.join('')));
    whole += typed.filter((word) => text.includes(word)).length;
  }
  // Every REST object has its last acknowledged text and position.
  for (const log of restLogs) {
    for (const [id, state] of log.objects) expect(final.find((object) => object.id === id)).toMatchObject(state);
  }
  // And nothing else appeared: markers, shared objects, the browsers' stickies and the REST stickies.
  const expectedCount =
    2 +
    shared.length +
    1 +
    browserLogs.reduce((sum, log) => sum + log.live.size, 0) +
    restLogs.reduce((sum, log) => sum + log.objects.size, 0);
  expect(final).toHaveLength(expectedCount);
  // The camera never moved, so every click above landed where it was aimed.
  expect(await Promise.all(people.map(async ({ page }) => (await projector(page)).camera))).toEqual(cameras);

  const words = browserLogs.reduce((sum, log) => sum + log.words.flat().length, 0);
  console.log(
    `six-browser test: ${browserLogs.reduce((sum, log) => sum + log.actions, 0)} browser actions ` +
      `(${browserLogs.map((log) => log.actions).join(', ')}), ${words} shared words (${whole} in one piece), ` +
      `${restLogs.reduce((sum, log) => sum + log.requests, 0)} REST writes, ${final.length} objects at the end`,
  );
  await Promise.all([...people, viewer].map(({ context }) => context.close()));
});
