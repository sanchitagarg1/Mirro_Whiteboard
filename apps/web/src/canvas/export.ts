import {
  type BoardObject,
  type Bounds,
  buildDisplayList,
  type DisplayItem,
  FONT_SIZES,
  itemBounds,
  paintFor,
  type Theme,
  unionBounds,
} from '@mirro/shared';
import {
  arrowHead,
  BOARD_BACKGROUND,
  FONT_FAMILY,
  LINE_HEIGHT,
  type PaintContext,
  paintItem,
  placeText,
  shapeTextBox,
} from './painter';
import { TextCache } from './text-cache';

/**
 * Export (section 7): PNG, SVG and PDF of the whole board or the selection, from the same display list the canvas
 * paints, so a file matches the screen. PNG and PDF are drawn by the canvas painter itself; SVG mirrors it item by
 * item with the same text layout; every text in SVG is escaped.
 */
export type ExportFormat = 'png' | 'svg' | 'pdf';

const PADDING = 32;

/** Wrapped lines of a text, for a font and width (the canvas measures them in the browser). */
export type LineWrapper = (font: string, maxWidth: number, text: string) => string[];

/**
 * What an export contains: everything, or the selection plus whatever is inside selected frames and the connectors
 * between the objects kept (a connector is kept with both of its ends, or when it is itself selected).
 */
export function exportScope(objects: readonly BoardObject[], selection: readonly string[] | null): BoardObject[] {
  if (!selection || selection.length === 0) return [...objects];
  const kept = new Set(selection);
  for (let grew = true; grew; ) {
    grew = false;
    for (const object of objects) {
      if (!kept.has(object.id) && object.parentId && kept.has(object.parentId)) {
        kept.add(object.id);
        grew = true;
      }
    }
  }
  for (const object of objects) {
    if (object.type === 'connector' && object.from && object.to && kept.has(object.from) && kept.has(object.to)) {
      kept.add(object.id);
    }
  }
  return objects.filter((object) => kept.has(object.id));
}

/** The area to export: everything drawn, with a margin. Null when there is nothing. */
export function exportBounds(items: readonly DisplayItem[]): Bounds | null {
  const bounds = unionBounds(items.map(itemBounds));
  return (
    bounds && {
      minX: bounds.minX - PADDING,
      minY: bounds.minY - PADDING,
      maxX: bounds.maxX + PADDING,
      maxY: bounds.maxY + PADDING,
    }
  );
}

/** Escapes text for SVG (section 7: "Escape all text in SVG"). */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const n = (value: number) => Number(value.toFixed(2));
const SVG_FONT = FONT_FAMILY.replace(/"/g, "'");

/** The board (or selection) as SVG, item by item like the canvas painter. */
export function boardToSvg(items: readonly DisplayItem[], bounds: Bounds, theme: Theme, wrap: LineWrapper): string {
  const width = bounds.maxX - bounds.minX;
  const height = bounds.maxY - bounds.minY;
  const shadow = theme === 'dark' ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.12)';
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(width)}" height="${n(height)}" viewBox="${n(bounds.minX)} ${n(bounds.minY)} ${n(width)} ${n(height)}" font-family="${SVG_FONT}">`,
    `<defs><filter id="sticky-shadow" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="2" stdDeviation="4" flood-color="${shadow}"/></filter></defs>`,
    `<rect x="${n(bounds.minX)}" y="${n(bounds.minY)}" width="${n(width)}" height="${n(height)}" fill="${BOARD_BACKGROUND[theme]}"/>`,
  ];
  for (const item of items) {
    if (item.kind === 'frame') {
      const paint = paintFor(item.color, 'frame', theme);
      parts.push(
        `<rect x="${n(item.x)}" y="${n(item.y)}" width="${n(item.w)}" height="${n(item.h)}" rx="8" fill="${paint.fill}" stroke="${paint.stroke}" stroke-width="1"/>`,
      );
      if (item.title) {
        parts.push(
          `<text x="${n(item.x + 2)}" y="${n(item.y - 6)}" font-size="${FONT_SIZES.frame}" font-weight="600" fill="${paint.text}" dominant-baseline="text-after-edge">${escapeXml(item.title)}</text>`,
        );
      }
    } else if (item.kind === 'connector') {
      const paint = paintFor(item.color, 'line', theme);
      const head = arrowHead(item.from, item.to)
        .map((point) => `${n(point.x)},${n(point.y)}`)
        .join(' ');
      parts.push(
        `<line x1="${n(item.from.x)}" y1="${n(item.from.y)}" x2="${n(item.to.x)}" y2="${n(item.to.y)}" stroke="${paint.stroke}" stroke-width="2" stroke-linecap="round"/>`,
        `<polygon points="${head}" fill="${paint.stroke}"/>`,
      );
      if (item.text) {
        const mid = { x: (item.from.x + item.to.x) / 2, y: (item.from.y + item.to.y) / 2 };
        const textWidth = estimateWidth(item.text, item.fontSize, wrap);
        parts.push(
          `<rect x="${n(mid.x - textWidth / 2 - 4)}" y="${n(mid.y - item.fontSize * 0.7)}" width="${n(textWidth + 8)}" height="${n(item.fontSize * 1.4)}" fill="${BOARD_BACKGROUND[theme]}"/>`,
          `<text x="${n(mid.x)}" y="${n(mid.y)}" font-size="${item.fontSize}" fill="${paint.text}" text-anchor="middle" dominant-baseline="central">${escapeXml(item.text)}</text>`,
        );
      }
    } else {
      const paint = paintFor(item.color, item.shape === 'sticky' ? 'sticky' : 'shape', theme);
      if (item.shape === 'sticky') {
        parts.push(
          `<rect x="${n(item.x)}" y="${n(item.y)}" width="${n(item.w)}" height="${n(item.h)}" rx="4" fill="${paint.fill}" filter="url(#sticky-shadow)"/>`,
        );
      } else if (item.shape === 'rect') {
        parts.push(
          `<rect x="${n(item.x)}" y="${n(item.y)}" width="${n(item.w)}" height="${n(item.h)}" rx="6" fill="${paint.fill === 'transparent' ? 'none' : paint.fill}" stroke="${paint.stroke}" stroke-width="1.5"/>`,
        );
      } else if (item.shape === 'ellipse') {
        parts.push(
          `<ellipse cx="${n(item.x + item.w / 2)}" cy="${n(item.y + item.h / 2)}" rx="${n(Math.abs(item.w) / 2)}" ry="${n(Math.abs(item.h) / 2)}" fill="${paint.fill === 'transparent' ? 'none' : paint.fill}" stroke="${paint.stroke}" stroke-width="1.5"/>`,
        );
      }
      if (item.text) {
        const box = shapeTextBox(item, paint.text);
        const lines = placeText(wrap(`${box.fontSize}px ${FONT_FAMILY}`, box.w, item.text), box);
        const anchor = box.align === 'center' ? ' text-anchor="middle"' : '';
        const spans = lines
          .map((line) => `<tspan x="${n(line.x)}" y="${n(line.y)}">${escapeXml(line.text)}</tspan>`)
          .join('');
        parts.push(
          `<text font-size="${box.fontSize}" fill="${box.color}" dominant-baseline="text-before-edge"${anchor}>${spans}</text>`,
        );
      }
    }
  }
  parts.push('</svg>');
  return parts.join('\n');
}

/** A label's width, measured with the same wrapper (one unbroken line). */
function estimateWidth(text: string, fontSize: number, wrap: LineWrapper): number {
  // The wrapper only answers in lines; a wide box gives one line, whose width the canvas would measure. Without a
  // canvas (tests) fall back to an average glyph width.
  const lines = wrap(`${fontSize}px ${FONT_FAMILY}`, 100_000, text);
  return Math.max(...lines.map((line) => line.length * fontSize * 0.55), 0);
}

/** The pixel scale of a raster export: sharp (2x), but within what browsers allow for one canvas. */
export function rasterScale(width: number, height: number): number {
  return Math.max(0.1, Math.min(2, Math.sqrt(40_000_000 / (width * height)), 16_000 / width, 16_000 / height));
}

/** Paints the items onto a new canvas with the screen's painter. */
export function renderToCanvas(items: readonly DisplayItem[], bounds: Bounds, theme: Theme): HTMLCanvasElement {
  const width = bounds.maxX - bounds.minX;
  const height = bounds.maxY - bounds.minY;
  const scale = rasterScale(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('this browser cannot draw the export');
  ctx.fillStyle = BOARD_BACKGROUND[theme];
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, -bounds.minX * scale, -bounds.minY * scale);
  const pc: PaintContext = { ctx, zoom: scale, theme, text: new TextCache() };
  for (const item of items) paintItem(pc, item);
  return canvas;
}

/**
 * A one-page PDF holding an RGB image losslessly (Flate-compressed with the browser's own CompressionStream, so no
 * PDF library). `page` is the page size in points.
 */
export async function pdfFromRgb(
  rgb: Uint8Array<ArrayBuffer>,
  pixels: { width: number; height: number },
  page: { width: number; height: number },
): Promise<Uint8Array<ArrayBuffer>> {
  const compressed = new Uint8Array(
    await new Response(new Blob([rgb]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer(),
  );
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const write = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    chunks.push(bytes);
    length += bytes.length;
  };
  const object = (id: number, body: string, stream?: Uint8Array) => {
    offsets[id] = length;
    write(`${id} 0 obj\n${body}\n`);
    if (stream) {
      write('stream\n');
      write(stream);
      write('\nendstream\n');
    }
    write('endobj\n');
  };
  const w = n(page.width);
  const h = n(page.height);
  const contents = encoder.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`);
  write('%PDF-1.4\n%âãÏÓ\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(
    3,
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
  );
  object(
    4,
    `<< /Type /XObject /Subtype /Image /Width ${pixels.width} /Height ${pixels.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>`,
    compressed,
  );
  object(5, `<< /Length ${contents.length} >>`, contents);
  const xref = length;
  write(`xref\n0 6\n0000000000 65535 f \n`);
  for (let id = 1; id <= 5; id++) write(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  write(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Board units are CSS pixels: 0.75 pt each. A PDF page may be at most 14,400 pt on a side, so large boards shrink. */
export function pdfPageSize(width: number, height: number): { width: number; height: number } {
  const points = { width: width * 0.75, height: height * 0.75 };
  const shrink = Math.min(1, 14_400 / points.width, 14_400 / points.height);
  return { width: points.width * shrink, height: points.height * shrink };
}

/** Builds the file for a format: the board's objects (or selection), in the chosen theme. */
export async function exportBoard(
  objects: readonly BoardObject[],
  selection: readonly string[] | null,
  format: ExportFormat,
  theme: Theme,
): Promise<Blob> {
  const items = buildDisplayList(exportScope(objects, selection));
  const bounds = exportBounds(items);
  if (!bounds) throw new Error('there is nothing to export');
  if (format === 'svg') {
    const cache = new TextCache();
    const ctx = document.createElement('canvas').getContext('2d');
    const wrap: LineWrapper = (font, width, text) => (ctx ? cache.lines(ctx, font, width, text) : text.split('\n'));
    return new Blob([boardToSvg(items, bounds, theme, wrap)], { type: 'image/svg+xml' });
  }
  const canvas = renderToCanvas(items, bounds, theme);
  if (format === 'png') {
    return new Promise((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('the image could not be made'))), 'image/png'),
    );
  }
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const rgb = new Uint8Array(canvas.width * canvas.height * 3);
  for (let source = 0, target = 0; source < rgba.length; source += 4, target += 3) {
    rgb[target] = rgba[source] as number;
    rgb[target + 1] = rgba[source + 1] as number;
    rgb[target + 2] = rgba[source + 2] as number;
  }
  const page = pdfPageSize(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
  const pdf = await pdfFromRgb(rgb, { width: canvas.width, height: canvas.height }, page);
  return new Blob([pdf], { type: 'application/pdf' });
}

/** A file name from the board's name: letters, digits and dashes. */
export function exportFileName(boardName: string, format: ExportFormat): string {
  const slug =
    boardName
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'board';
  return `${slug}.${format}`;
}

/** Hands a file to the browser to save. */
export function download(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export { LINE_HEIGHT };
