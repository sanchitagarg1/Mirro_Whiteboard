import { type Bounds, borderPoint, boxBounds, segmentBounds } from './geometry';
import { endPoint } from './operations';
import type { BoardObject, ObjectType, Point } from './types';

/**
 * The display list: what to draw, independent of how. The canvas paints it on screen and the exporters (P8) turn
 * the same list into SVG, PNG and PDF, so exports match the screen exactly (section 7).
 */
export type ShapeKind = 'sticky' | 'rect' | 'ellipse' | 'text';

export type DisplayItem =
  | {
      kind: 'shape';
      id: string;
      z: string;
      shape: ShapeKind;
      x: number;
      y: number;
      w: number;
      h: number;
      color: string | null;
      text: string;
      fontSize: number;
      align: 'start' | 'center';
    }
  | {
      kind: 'frame';
      id: string;
      z: string;
      /** How many frames this frame is inside: outer frames are painted first. */
      depth: number;
      x: number;
      y: number;
      w: number;
      h: number;
      color: string | null;
      title: string;
    }
  | {
      kind: 'connector';
      id: string;
      z: string;
      from: Point;
      to: Point;
      color: string | null;
      text: string;
      fontSize: number;
    };

export const FONT_SIZES: Record<Exclude<ObjectType, 'connector' | 'frame'>, number> & {
  frame: number;
  connector: number;
} = {
  sticky: 16,
  rect: 16,
  ellipse: 16,
  text: 20,
  frame: 14,
  connector: 14,
};

function frameDepth(object: BoardObject, byId: ReadonlyMap<string, BoardObject>): number {
  let depth = 0;
  const seen = new Set<string>([object.id]);
  let parent = object.parentId;
  while (parent !== null && !seen.has(parent)) {
    seen.add(parent);
    const next = byId.get(parent);
    if (!next) break;
    depth += 1;
    parent = next.parentId;
  }
  return depth;
}

/**
 * One object's display item. Connector ends attached to an object stop at its border; an end whose object was
 * deleted uses the connector's stored point (section 4: "draw from its last known point").
 */
export function buildDisplayItem(object: BoardObject, byId: ReadonlyMap<string, BoardObject>): DisplayItem {
  const { id, z, x, y, w, h, color, text } = object;
  switch (object.type) {
    case 'frame':
      return { kind: 'frame', id, z, depth: frameDepth(object, byId), x, y, w, h, color, title: text };
    case 'connector': {
      let from = endPoint(object, 'from', byId);
      let to = endPoint(object, 'to', byId);
      const source = object.from === null ? undefined : byId.get(object.from);
      const target = object.to === null ? undefined : byId.get(object.to);
      if (source) from = borderPoint({ ...source, round: source.type === 'ellipse' }, to);
      if (target) to = borderPoint({ ...target, round: target.type === 'ellipse' }, from);
      return { kind: 'connector', id, z, from, to, color, text, fontSize: FONT_SIZES.connector };
    }
    default:
      return {
        kind: 'shape',
        id,
        z,
        shape: object.type,
        x,
        y,
        w,
        h,
        color,
        text,
        fontSize: FONT_SIZES[object.type],
        align: object.type === 'rect' || object.type === 'ellipse' ? 'center' : 'start',
      };
  }
}

/**
 * Paint order: frames first (outer before inner, then by z), so a frame never hides the objects inside it even if it
 * was created after them (an AI cluster frame, for example); then everything else by z.
 */
export function comparePaintOrder(a: DisplayItem, b: DisplayItem): number {
  const aFrame = a.kind === 'frame';
  const bFrame = b.kind === 'frame';
  if (aFrame !== bFrame) return aFrame ? -1 : 1;
  if (a.kind === 'frame' && b.kind === 'frame' && a.depth !== b.depth) return a.depth - b.depth;
  if (a.z !== b.z) return a.z < b.z ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function buildDisplayList(objects: readonly BoardObject[]): DisplayItem[] {
  const byId = new Map(objects.map((object) => [object.id, object]));
  return objects.map((object) => buildDisplayItem(object, byId)).sort(comparePaintOrder);
}

/** Space an item covers, including a frame's title above it and a connector's arrowhead. */
export function itemBounds(item: DisplayItem): Bounds {
  if (item.kind === 'connector') return segmentBounds(item.from, item.to, 12);
  const bounds = boxBounds(item);
  return item.kind === 'frame' ? { ...bounds, minY: bounds.minY - 24 } : bounds;
}
