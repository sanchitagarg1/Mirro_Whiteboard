import type { Box, Point } from '@mirro/shared';

/** The eight resize handles (section 7: 8-handle resize). */
export type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
export const HANDLES: readonly Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export const MIN_SIZE = 16;

export function handlePoints({ x, y, w, h }: Box): Record<Handle, Point> {
  return {
    nw: { x, y },
    n: { x: x + w / 2, y },
    ne: { x: x + w, y },
    e: { x: x + w, y: y + h / 2 },
    se: { x: x + w, y: y + h },
    s: { x: x + w / 2, y: y + h },
    sw: { x, y: y + h },
    w: { x, y: y + h / 2 },
  };
}

/**
 * The box after dragging `handle` to `pointer`. The opposite edge or corner stays put; dragging past it flips the
 * box instead of producing a negative size; the result is never smaller than MIN_SIZE. With `keepAspect` (Shift),
 * corner handles keep the starting proportions.
 */
export function resizeBox(start: Box, handle: Handle, pointer: Point, keepAspect = false): Box {
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (handle.includes('w')) left = pointer.x;
  if (handle.includes('e')) right = pointer.x;
  if (handle.includes('n')) top = pointer.y;
  if (handle.includes('s')) bottom = pointer.y;

  let x = Math.min(left, right);
  let y = Math.min(top, bottom);
  let w = Math.abs(right - left);
  let h = Math.abs(bottom - top);

  const corner = handle.length === 2;
  if (keepAspect && corner && start.w > 0 && start.h > 0) {
    const ratio = start.w / start.h;
    if (w / h > ratio) h = w / ratio;
    else w = h * ratio;
    // Keep the anchor (opposite corner) fixed.
    const anchorX = handle.includes('w') ? start.x + start.w : start.x;
    const anchorY = handle.includes('n') ? start.y + start.h : start.y;
    x = pointer.x < anchorX ? anchorX - w : anchorX;
    y = pointer.y < anchorY ? anchorY - h : anchorY;
  }

  if (w < MIN_SIZE) {
    if (x < start.x && handle.includes('w')) x -= MIN_SIZE - w;
    w = MIN_SIZE;
  }
  if (h < MIN_SIZE) {
    if (y < start.y && handle.includes('n')) y -= MIN_SIZE - h;
    h = MIN_SIZE;
  }
  return { x, y, w, h };
}

/** CSS cursor for a handle. */
export function handleCursor(handle: Handle): string {
  return {
    nw: 'nwse-resize',
    se: 'nwse-resize',
    ne: 'nesw-resize',
    sw: 'nesw-resize',
    n: 'ns-resize',
    s: 'ns-resize',
    e: 'ew-resize',
    w: 'ew-resize',
  }[handle];
}
