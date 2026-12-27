import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { addObject, newSession, openBoard, toPage } from './helpers';

/**
 * Export (section 2, good to have; section 7): PNG, SVG and PDF of the whole board or the selection, downloaded from
 * the Export dialog. Anyone who can open the board can export; SVG text is escaped.
 */
async function exportAs(page: Page, format: 'PNG' | 'SVG' | 'PDF', options: { theme?: 'Dark' } = {}) {
  await page.getByTestId('export-button').click();
  const dialog = page.getByTestId('export-dialog');
  await dialog.getByRole('radio', { name: new RegExp(`^${format}`) }).check();
  if (options.theme) await dialog.getByRole('radio', { name: options.theme }).check();
  const [file] = await Promise.all([page.waitForEvent('download'), dialog.getByTestId('export-download').click()]);
  await expect(dialog).toBeHidden();
  return { name: file.suggestedFilename(), bytes: readFileSync(await file.path()) };
}

test('a viewer exports the whole board as PNG, SVG (text escaped) and PDF', async ({ page, request }) => {
  const session = await newSession(request);
  const a = await addObject(request, session, {
    type: 'sticky',
    x: 0,
    y: 0,
    w: 200,
    h: 160,
    text: 'Q3 <goals> & risks',
  });
  const b = await addObject(request, session, { type: 'ellipse', x: 400, y: 0, w: 180, h: 90, text: 'Database' });
  await addObject(request, session, { type: 'connector', x: 0, y: 0, w: 1, h: 1, text: 'stores', from: a, to: b });
  await openBoard(page, session, session.viewer_token);

  const png = await exportAs(page, 'PNG');
  expect(png.name).toBe('eval-board.png');
  expect([...png.bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]); // the PNG signature
  expect(png.bytes.readUInt32BE(16)).toBeGreaterThan(1000); // width: the board at twice its size

  const svg = await exportAs(page, 'SVG', { theme: 'Dark' });
  const text = svg.bytes.toString('utf8');
  expect(svg.name).toBe('eval-board.svg');
  expect(text).toContain('Q3 &lt;goals&gt; &amp; risks');
  expect(text).not.toContain('<goals>');
  expect(text).toContain('<ellipse');
  expect(text).toContain('>Database<');
  expect(text).toContain('>stores</text>');
  expect(text).toContain('fill="#161e21"'); // the dark background

  const pdf = await exportAs(page, 'PDF');
  expect(pdf.name).toBe('eval-board.pdf');
  expect(pdf.bytes.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
  expect(pdf.bytes.toString('latin1').trimEnd().endsWith('%%EOF')).toBe(true);
});

test('exporting the selection keeps only what is selected', async ({ page, request }) => {
  const session = await newSession(request);
  await addObject(request, session, { type: 'sticky', x: 0, y: 0, w: 200, h: 160, text: 'Keep me' });
  await addObject(request, session, { type: 'sticky', x: 400, y: 0, w: 200, h: 160, text: 'Leave me out' });
  await openBoard(page, session, session.editor_token);
  const point = await toPage(page, { x: 100, y: 80 });
  await page.mouse.click(point.x, point.y);

  await page.getByTestId('export-button').click();
  const dialog = page.getByTestId('export-dialog');
  await expect(dialog.getByRole('radio', { name: /The selection/ })).toBeChecked();
  await dialog.getByRole('radio', { name: /^SVG/ }).check();
  const [file] = await Promise.all([page.waitForEvent('download'), dialog.getByTestId('export-download').click()]);
  const text = readFileSync(await file.path(), 'utf8');
  expect(file.suggestedFilename()).toBe('eval-board-selection.svg');
  expect(text).toContain('>Keep me<');
  expect(text).not.toContain('Leave me out');
});
