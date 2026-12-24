import type { Point } from './types';

export interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A box's bounds; negative sizes (a connector pointing up or left) are normalised. */
export function boxBounds({ x, y, w, h }: Box): Bounds {
  return { minX: Math.min(x, x + w), minY: Math.min(y, y + h), maxX: Math.max(x, x + w), maxY: Math.max(y, y + h) };
}

export function segmentBounds(a: Point, b: Point, padding = 0): Bounds {
  return {
    minX: Math.min(a.x, b.x) - padding,
    minY: Math.min(a.y, b.y) - padding,
    maxX: Math.max(a.x, b.x) + padding,
    maxY: Math.max(a.y, b.y) + padding,
  };
}

export function unionBounds(items: Iterable<Bounds>): Bounds | null {
  let result: Bounds | null = null;
  for (const b of items) {
    result = result
      ? {
          minX: Math.min(result.minX, b.minX),
          minY: Math.min(result.minY, b.minY),
          maxX: Math.max(result.maxX, b.maxX),
          maxY: Math.max(result.maxY, b.maxY),
        }
      : { ...b };
  }
  return result;
}

export function boundsIntersect(a: Bounds, b: Bounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function boxCenter({ x, y, w, h }: Box): Point {
  return { x: x + w / 2, y: y + h / 2 };
}

/**
 * Where the ray from the shape's centre towards `towards` crosses its border. Connector ends attached to an object
 * stop here, so arrows touch the edge instead of disappearing under the shape.
 */
export function borderPoint(shape: Box & { round: boolean }, towards: Point): Point {
  const center = boxCenter(shape);
  const dx = towards.x - center.x;
  const dy = towards.y - center.y;
  const hw = Math.abs(shape.w) / 2;
  const hh = Math.abs(shape.h) / 2;
  if ((dx === 0 && dy === 0) || hw === 0 || hh === 0) return center;
  const t = shape.round
    ? 1 / Math.sqrt((dx / hw) ** 2 + (dy / hh) ** 2) // ellipse
    : Math.min(
        dx === 0 ? Number.POSITIVE_INFINITY : hw / Math.abs(dx),
        dy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(dy),
      );
  return { x: center.x + dx * t, y: center.y + dy * t };
}
