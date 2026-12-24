import type { DisplayItem } from './display-list';
import { type Bounds, boxBounds } from './geometry';
import type { Point } from './types';

/**
 * Is `point` on this item? `tolerance` is in board units (callers pass a few screen pixels divided by the zoom).
 * - Shapes: inside the box (ellipses: inside the ellipse).
 * - Frames: only their border band or title, so a click on a frame's empty inside starts a selection box instead of
 *   grabbing the whole frame.
 * - Connectors: near the line.
 */
export function hitsItem(item: DisplayItem, point: Point, tolerance: number): boolean {
  switch (item.kind) {
    case 'connector':
      return distanceToSegment(point, item.from, item.to) <= Math.max(tolerance, 4);
    case 'frame': {
      const b = boxBounds(item);
      const inOuter = within(point, grow(b, tolerance));
      const inInner = within(point, grow(b, -Math.max(tolerance, 6)));
      const onTitle = point.x >= b.minX && point.x <= b.maxX && point.y >= b.minY - 24 && point.y < b.minY;
      return (inOuter && !inInner) || onTitle;
    }
    case 'shape': {
      if (item.shape !== 'ellipse') return within(point, grow(boxBounds(item), tolerance));
      const rx = Math.abs(item.w) / 2 + tolerance;
      const ry = Math.abs(item.h) / 2 + tolerance;
      const cx = item.x + item.w / 2;
      const cy = item.y + item.h / 2;
      return ((point.x - cx) / rx) ** 2 + ((point.y - cy) / ry) ** 2 <= 1;
    }
  }
}

/** The topmost item under the point. `items` must be in paint order (bottom first). */
export function topmostHit(items: readonly DisplayItem[], point: Point, tolerance: number): DisplayItem | undefined {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index] as DisplayItem;
    if (hitsItem(item, point, tolerance)) return item;
  }
  return undefined;
}

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lengthSquared));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function within(p: Point, b: Bounds): boolean {
  return p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
}

function grow(b: Bounds, by: number): Bounds {
  return { minX: b.minX - by, minY: b.minY - by, maxX: b.maxX + by, maxY: b.maxY + by };
}

export function containsBounds(outer: Bounds, inner: Bounds): boolean {
  return inner.minX >= outer.minX && inner.maxX <= outer.maxX && inner.minY >= outer.minY && inner.maxY <= outer.maxY;
}
