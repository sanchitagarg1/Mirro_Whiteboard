import { inflateSync } from 'node:zlib';
import { type BoardObject, buildDisplayList } from '@mirro/shared';
import { describe, expect, it } from 'vitest';
import {
  boardToSvg,
  escapeXml,
  exportBounds,
  exportFileName,
  exportScope,
  pdfFromRgb,
  pdfPageSize,
  rasterScale,
} from './export';

const object = (id: string, fields: Partial<BoardObject>): BoardObject => ({
  id,
  type: 'sticky',
  x: 0,
  y: 0,
  w: 100,
  h: 100,
  text: '',
  color: null,
  z: id,
  parentId: null,
  from: null,
  to: null,
  createdBy: null,
  locked: false,
  ...fields,
});

const board = [
  object('frame', { type: 'frame', x: 0, y: 0, w: 400, h: 300, text: 'Ideas & plans' }),
  object('inside', { x: 20, y: 40, text: 'In the frame', parentId: 'frame' }),
  object('apart', { x: 600, y: 0, text: 'Elsewhere' }),
  object('box', { type: 'rect', x: 800, y: 0, w: 120, h: 60, text: 'Box' }),
  object('link', { type: 'connector', x: 0, y: 0, w: 1, h: 1, text: 'uses', from: 'inside', to: 'apart' }),
  object('link2', { type: 'connector', x: 0, y: 0, w: 1, h: 1, from: 'apart', to: 'box' }),
];
const wrapByWords = (_font: string, _width: number, text: string) => text.split(' ');

describe('export (section 7)', () => {
  it('the whole board, or the selection with what is inside its frames and the connectors between what is kept', () => {
    expect(exportScope(board, null)).toHaveLength(board.length);
    expect(exportScope(board, ['frame']).map((o) => o.id)).toEqual(['frame', 'inside']);
    expect(exportScope(board, ['frame', 'apart']).map((o) => o.id)).toEqual(['frame', 'inside', 'apart', 'link']);
  });

  it('SVG mirrors the display list and escapes every text', () => {
    const hostile = [...board, object('evil', { x: 0, y: 400, text: '<script>alert("x")</script> & \'more\'' })];
    const items = buildDisplayList(hostile);
    const bounds = exportBounds(items);
    if (!bounds) throw new Error('no bounds');
    const svg = boardToSvg(items, bounds, 'light', wrapByWords);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).toContain(
      `viewBox="${bounds.minX} ${bounds.minY} ${bounds.maxX - bounds.minX} ${bounds.maxY - bounds.minY}"`,
    );
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(svg).toContain('Ideas &amp; plans'); // the frame title
    expect(svg).not.toContain('<ellipse'); // there is no ellipse on this board
    expect(svg).toContain('rx="6"'); // the rectangle, with the canvas's corner radius
    expect(svg).toContain('<line'); // connectors
    expect(svg).toContain('<polygon'); // their arrowheads
    expect(svg.match(/<tspan /g)?.length).toBeGreaterThanOrEqual(5); // wrapped lines, one tspan each
    expect(svg).toContain('>uses</text>'); // a connector label
    expect(escapeXml(`a<b>&"'`)).toBe('a&lt;b&gt;&amp;&quot;&apos;');
  });

  it('a well-formed one-page PDF whose image is the exact pixels, losslessly', async () => {
    const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]); // 2 x 2 pixels
    const pdf = await pdfFromRgb(rgb, { width: 2, height: 2 }, { width: 150, height: 150 });
    const text = new TextDecoder('latin1').decode(pdf);
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(text).toContain('/MediaBox [0 0 150 150]');
    expect(text).toContain('/Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode');
    // Every cross-reference offset points at its object.
    const xref = Number(/startxref\n(\d+)/.exec(text)?.[1]);
    const entries = text.slice(xref).split('\n').slice(3, 8);
    entries.forEach((entry, index) => {
      const offset = Number(entry.slice(0, 10));
      expect(text.slice(offset, offset + `${index + 1} 0 obj`.length)).toBe(`${index + 1} 0 obj`);
    });
    // The image stream inflates back to the pixels.
    const start = text.indexOf('stream\n', text.indexOf('4 0 obj')) + 'stream\n'.length;
    const length = Number(/\/Length (\d+) >>\nstream/.exec(text.slice(text.indexOf('4 0 obj')))?.[1]);
    expect(new Uint8Array(inflateSync(pdf.slice(start, start + length)))).toEqual(rgb);
  });

  it('stays within what browsers and PDF readers allow, and names the file after the board', () => {
    expect(rasterScale(1000, 800)).toBe(2);
    expect(rasterScale(20_000, 1_000)).toBeLessThanOrEqual(0.8);
    expect(pdfPageSize(800, 600)).toEqual({ width: 600, height: 450 });
    expect(Math.max(...Object.values(pdfPageSize(40_000, 10_000)))).toBeLessThanOrEqual(14_400);
    expect(exportFileName('Q3 Retro: what went well?', 'svg')).toBe('q3-retro-what-went-well.svg');
    expect(exportFileName('!!!', 'png')).toBe('board.png');
  });
});
