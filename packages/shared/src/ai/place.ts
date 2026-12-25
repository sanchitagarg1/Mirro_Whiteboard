import type * as Y from 'yjs';
import { getObjects } from '../board/document';
import type { ViewportBox } from './jobs';

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Where to put a new block of `size` (section 6: "in the free space nearest the requester's viewport"): centred in
 * the view if that area is empty, otherwise the nearest spot around it that overlaps nothing on the board (with
 * `margin` of air). Candidates are tried ring by ring, nearest first, so the answer is deterministic. If the
 * neighbourhood is full, the block goes to the right of everything.
 */
export function findFreeSpot(
  occupied: readonly Box[],
  size: { w: number; h: number },
  view: ViewportBox,
  margin = 60,
): { x: number; y: number } {
  const centre = { x: view.x + view.w / 2 - size.w / 2, y: view.y + view.h / 2 - size.h / 2 };
  const padded = occupied.map((box) => ({
    x: box.x - margin,
    y: box.y - margin,
    w: box.w + margin * 2,
    h: box.h + margin * 2,
  }));
  const free = (x: number, y: number) => !padded.some((box) => overlaps(box, { x, y, w: size.w, h: size.h }));

  const step = Math.max(120, Math.min(size.w, size.h) / 2);
  const rings = 16;
  const candidates: Array<{ x: number; y: number; distance: number }> = [];
  for (let dy = -rings; dy <= rings; dy++) {
    for (let dx = -rings; dx <= rings; dx++) {
      const x = centre.x + dx * step;
      const y = centre.y + dy * step;
      candidates.push({ x, y, distance: Math.hypot(dx * step, dy * step) });
    }
  }
  candidates.sort((a, b) => a.distance - b.distance || a.y - b.y || a.x - b.x);
  for (const candidate of candidates) if (free(candidate.x, candidate.y)) return { x: candidate.x, y: candidate.y };

  const right = Math.max(...occupied.map((box) => box.x + box.w), view.x);
  return { x: right + margin * 2, y: view.y };
}

/** The boxes of everything on the board (connectors included: a line through a spot is in the way too). */
export function occupiedBoxes(doc: Y.Doc): Box[] {
  return getObjects(doc).map((object) => {
    const x = Math.min(object.x, object.x + object.w);
    const y = Math.min(object.y, object.y + object.h);
    return { x, y, w: Math.abs(object.w), h: Math.abs(object.h) };
  });
}
