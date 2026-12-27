import { type DisplayItem, FONT_SIZES, paintFor, type Theme } from '@mirro/shared';
import type { TextCache } from './text-cache';

/**
 * Draws display items in board coordinates (the caller sets the camera transform). Kept free of state so the SVG
 * exporter (P8) can mirror it item by item; text layout is shared with it (`placeText`).
 */
export interface PaintContext {
  ctx: CanvasRenderingContext2D;
  zoom: number;
  theme: Theme;
  text: TextCache;
}

/** Shared with the text editor overlay, so editing text looks exactly like the drawn text. */
export const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
export const LINE_HEIGHT = 1.3;
/** Inner padding of stickies, rectangles and ellipses (text objects have none). */
export const TEXT_PADDING = 12;
/** Below this many screen pixels per line, text is drawn as faint bars instead (section 7: simplify far out). */
const MIN_READABLE_PX = 5;

export function paintItem(pc: PaintContext, item: DisplayItem): void {
  if (item.kind === 'frame') paintFrame(pc, item);
  else if (item.kind === 'connector') paintConnector(pc, item);
  else paintShape(pc, item);
}

function paintShape(pc: PaintContext, item: Extract<DisplayItem, { kind: 'shape' }>): void {
  const { ctx, zoom } = pc;
  const paint = paintFor(item.color, item.shape === 'sticky' ? 'sticky' : 'shape', pc.theme);
  const tiny = Math.max(item.w, item.h) * zoom < 2;

  if (item.shape === 'sticky') {
    if (tiny) {
      ctx.fillStyle = paint.fill;
      ctx.fillRect(item.x, item.y, item.w, item.h);
      return;
    }
    ctx.save();
    if (zoom > 0.25) {
      ctx.shadowColor = pc.theme === 'dark' ? 'rgba(0,0,0,0.45)' : 'rgba(0,0,0,0.12)';
      ctx.shadowBlur = 8 * zoom;
      ctx.shadowOffsetY = 2 * zoom;
    }
    ctx.fillStyle = paint.fill;
    roundedRect(ctx, item.x, item.y, item.w, item.h, 4);
    ctx.fill();
    ctx.restore();
  } else if (item.shape === 'rect' || item.shape === 'ellipse') {
    ctx.beginPath();
    if (item.shape === 'rect') roundedRect(ctx, item.x, item.y, item.w, item.h, 6);
    else
      ctx.ellipse(
        item.x + item.w / 2,
        item.y + item.h / 2,
        Math.abs(item.w) / 2,
        Math.abs(item.h) / 2,
        0,
        0,
        Math.PI * 2,
      );
    if (paint.fill !== 'transparent') {
      ctx.fillStyle = paint.fill;
      ctx.fill();
    }
    ctx.strokeStyle = paint.stroke;
    ctx.lineWidth = Math.max(1.5, 1 / zoom);
    ctx.stroke();
  }

  if (item.text !== '' && !tiny) paintText(pc, item.text, shapeTextBox(item, paint.text));
}

function paintFrame(pc: PaintContext, item: Extract<DisplayItem, { kind: 'frame' }>): void {
  const { ctx, zoom } = pc;
  const paint = paintFor(item.color, 'frame', pc.theme);
  ctx.beginPath();
  roundedRect(ctx, item.x, item.y, item.w, item.h, 8);
  ctx.fillStyle = paint.fill;
  ctx.fill();
  ctx.strokeStyle = paint.stroke;
  ctx.lineWidth = Math.max(1, 1 / zoom);
  ctx.stroke();
  if (item.title !== '' && FONT_SIZES.frame * zoom >= MIN_READABLE_PX) {
    ctx.font = `600 ${FONT_SIZES.frame}px ${FONT_FAMILY}`;
    ctx.fillStyle = paint.text;
    ctx.textBaseline = 'bottom';
    ctx.textAlign = 'left';
    ctx.fillText(item.title, item.x + 2, item.y - 6, Math.max(item.w - 4, 1));
  }
}

/** The arrowhead of a connector: three points at its `to` end. Shared with the SVG exporter. */
export function arrowHead(from: { x: number; y: number }, to: { x: number; y: number }, size = 12) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  return [
    to,
    { x: to.x - size * Math.cos(angle - Math.PI / 7), y: to.y - size * Math.sin(angle - Math.PI / 7) },
    { x: to.x - size * Math.cos(angle + Math.PI / 7), y: to.y - size * Math.sin(angle + Math.PI / 7) },
  ];
}

/** The background behind a connector's label (the board's own background colour). */
/** The board's background: the same values as the `--bg-canvas` token (exports cannot read CSS). */
export const BOARD_BACKGROUND: Record<Theme, string> = { light: '#f8fafc', dark: '#0b0f17' };

function paintConnector(pc: PaintContext, item: Extract<DisplayItem, { kind: 'connector' }>): void {
  const { ctx, zoom } = pc;
  const paint = paintFor(item.color, 'line', pc.theme);
  const { from, to } = item;
  ctx.strokeStyle = paint.stroke;
  ctx.fillStyle = paint.stroke;
  ctx.lineWidth = Math.max(2, 1 / zoom);
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();

  const [tip, left, right] = arrowHead(from, to);
  ctx.beginPath();
  ctx.moveTo(tip?.x ?? to.x, tip?.y ?? to.y);
  ctx.lineTo(left?.x ?? to.x, left?.y ?? to.y);
  ctx.lineTo(right?.x ?? to.x, right?.y ?? to.y);
  ctx.closePath();
  ctx.fill();

  if (item.text !== '' && item.fontSize * zoom >= MIN_READABLE_PX) {
    const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    ctx.font = `${item.fontSize}px ${FONT_FAMILY}`;
    const width = ctx.measureText(item.text).width;
    ctx.fillStyle = BOARD_BACKGROUND[pc.theme];
    ctx.fillRect(mid.x - width / 2 - 4, mid.y - item.fontSize * 0.7, width + 8, item.fontSize * 1.4);
    ctx.fillStyle = paint.text;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(item.text, mid.x, mid.y);
  }
}

export interface TextBox {
  x: number;
  y: number;
  w: number;
  h: number;
  fontSize: number;
  color: string;
  align: 'start' | 'center';
  clip: boolean;
}

/** A wrapped line, and where its top-left (or top-centre) goes. */
export interface PlacedLine {
  text: string;
  x: number;
  y: number;
}

/**
 * Where each wrapped line of a text box goes: how many fit (a clipped box ends its last line with an ellipsis),
 * vertical centring, and the x of each line. Shared by the canvas painter and the SVG exporter, so an export lays
 * text out exactly like the screen (section 7).
 */
export function placeText(lines: readonly string[], box: TextBox): PlacedLine[] {
  const lineHeight = box.fontSize * LINE_HEIGHT;
  const maxLines = box.clip ? Math.max(1, Math.floor(box.h / lineHeight)) : lines.length;
  const shown = lines.slice(0, maxLines);
  const blockHeight = shown.length * lineHeight;
  const top = box.align === 'center' ? box.y + Math.max(0, (box.h - blockHeight) / 2) : box.y;
  const x = box.align === 'center' ? box.x + box.w / 2 : box.x;
  return shown.map((line, index) => ({
    text: index === shown.length - 1 && shown.length < lines.length ? `${line.replace(/\s*$/, '')}…` : line,
    x,
    y: top + index * lineHeight + (lineHeight - box.fontSize) / 2,
  }));
}

/** The text box of a shape: inside its padding (text objects have none), clipped except for text objects. */
export function shapeTextBox(item: Extract<DisplayItem, { kind: 'shape' }>, color: string): TextBox {
  const padding = item.shape === 'text' ? 0 : TEXT_PADDING;
  return {
    x: item.x + padding,
    y: item.y + padding,
    w: Math.max(item.w - padding * 2, 1),
    h: Math.max(item.h - padding * 2, 1),
    fontSize: item.fontSize,
    color,
    align: item.align,
    clip: item.shape !== 'text',
  };
}

function paintText(pc: PaintContext, text: string, box: TextBox): void {
  const { ctx, zoom } = pc;
  const lineHeight = box.fontSize * LINE_HEIGHT;
  const font = `${box.fontSize}px ${FONT_FAMILY}`;
  const placed = placeText(pc.text.lines(ctx, font, box.w, text), box);

  if (box.fontSize * zoom < MIN_READABLE_PX) {
    // Too small to read: suggest the text with faint bars, far cheaper than drawing glyphs.
    ctx.fillStyle = box.color;
    ctx.globalAlpha = 0.25;
    for (const line of placed) {
      const width = Math.min(box.w, line.text.length * box.fontSize * 0.5);
      const x = box.align === 'center' ? box.x + (box.w - width) / 2 : box.x;
      const lineTop = line.y - (lineHeight - box.fontSize) / 2;
      ctx.fillRect(x, lineTop + lineHeight * 0.3, width, lineHeight * 0.4);
    }
    ctx.globalAlpha = 1;
    return;
  }

  ctx.font = font;
  ctx.fillStyle = box.color;
  ctx.textBaseline = 'top';
  ctx.textAlign = box.align === 'center' ? 'center' : 'left';
  for (const line of placed) ctx.fillText(line.text, line.x, line.y);
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
}
