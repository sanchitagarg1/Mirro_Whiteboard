/** Object types on a board (section 1 and M2). */
export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];

export function isObjectType(value: unknown): value is ObjectType {
  return typeof value === 'string' && (OBJECT_TYPES as readonly string[]).includes(value);
}

/**
 * A plain snapshot of one board object, read from the Yjs document. Never written back as a whole: every change
 * goes through the typed operations, field by field.
 *
 * Geometry: `x, y` is the top-left corner and `w, h` the size. For a connector, the line runs from `(x, y)` to
 * `(x + w, y + h)` (section 1: "a free line across that box"); when `from` / `to` name existing objects, those
 * ends attach to them instead and the stored box is only the fallback ("last known point").
 */
export interface BoardObject {
  id: string;
  type: ObjectType;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color: string | null;
  /** Fractional index plus a client suffix: plain string order is stacking order. See z-order.ts. */
  z: string;
  /** The frame containing this object, if any. */
  parentId: string | null;
  from: string | null;
  to: string | null;
  createdBy: string | null;
  locked: boolean;
}

export interface Point {
  x: number;
  y: number;
}
