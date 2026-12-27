import { type APIRequestContext, type Browser, type BrowserContextOptions, expect, type Page } from '@playwright/test';

/** Helpers shared by the browser tests: eval sessions, REST reads and writes, opening a board, board coordinates. */
export interface Session {
  board_id: string;
  owner_token: string;
  editor_token: string;
  commenter_token: string;
  viewer_token: string;
}

export interface ApiObject {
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

export async function newSession(request: APIRequestContext): Promise<Session> {
  return (await (await request.post('/api/eval/session')).json()) as Session;
}

export async function addObject(request: APIRequestContext, session: Session, body: Record<string, unknown>) {
  const response = await request.post(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: body,
  });
  return ((await response.json()) as { id: string }).id;
}

export async function patchObject(
  request: APIRequestContext,
  session: Session,
  id: string,
  body: Record<string, unknown>,
) {
  const response = await request.patch(`/api/boards/${session.board_id}/objects/${id}`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
    data: body,
  });
  expect(response.status()).toBe(200);
}

export async function objects(request: APIRequestContext, session: Session): Promise<ApiObject[]> {
  const response = await request.get(`/api/boards/${session.board_id}/objects`, {
    headers: { authorization: `Bearer ${session.owner_token}` },
  });
  return ((await response.json()) as { objects: ApiObject[] }).objects;
}

export async function textOf(request: APIRequestContext, session: Session, id: string) {
  return (await objects(request, session)).find((object) => object.id === id)?.text;
}

/** Opens pages of this context in the light theme (the app is dark unless the browser chose light). */
export async function useLightTheme(page: Page) {
  await page.addInitScript(() => window.localStorage.setItem('mirro.theme', 'light'));
}

export async function openBoard(page: Page, session: Session, token: string) {
  await page.goto(`/board/${session.board_id}#token=${token}`);
  await expect(page.locator('[role="status"][data-state="live"]')).toBeVisible();
  const canvas = page.getByTestId('canvas');
  await canvas.focus();
  return canvas;
}

/** A second person in their own browser context (so a different tab session and identity). */
export async function otherPerson(
  browser: Browser,
  session: Session,
  token: string,
  options: BrowserContextOptions = {},
) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await openBoard(page, session, token);
  return { page, close: () => context.close() };
}

/** Page coordinates of a board point, from the camera the canvas exposes. */
export async function toPage(page: Page, point: { x: number; y: number }) {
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

export async function cameraOf(page: Page) {
  return page.getByTestId('canvas').evaluate((element) => {
    const data = (element as HTMLElement).dataset;
    return { x: Number(data.cameraX), y: Number(data.cameraY), zoom: Number(data.zoom) };
  });
}

export async function zoomOf(page: Page) {
  return (await cameraOf(page)).zoom;
}

export async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
}
