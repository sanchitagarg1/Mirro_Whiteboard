import { describe, expect, it } from 'vitest';
import { handlePoints, MIN_SIZE, resizeBox } from './resize';

const box = { x: 100, y: 100, w: 200, h: 100 };

describe('resizeBox', () => {
  it('moves only the dragged edges; the opposite edge stays put', () => {
    expect(resizeBox(box, 'e', { x: 400, y: 999 })).toEqual({ x: 100, y: 100, w: 300, h: 100 });
    expect(resizeBox(box, 'n', { x: 999, y: 50 })).toEqual({ x: 100, y: 50, w: 200, h: 150 });
    expect(resizeBox(box, 'sw', { x: 50, y: 250 })).toEqual({ x: 50, y: 100, w: 250, h: 150 });
  });

  it('flips instead of going negative when dragged past the opposite edge', () => {
    expect(resizeBox(box, 'e', { x: 40, y: 0 })).toEqual({ x: 40, y: 100, w: 60, h: 100 });
  });

  it('never gets smaller than the minimum size', () => {
    expect(resizeBox(box, 'se', { x: 101, y: 101 })).toMatchObject({ w: MIN_SIZE, h: MIN_SIZE });
  });

  it('keeps proportions on corners with Shift, anchored at the opposite corner', () => {
    const resized = resizeBox(box, 'se', { x: 500, y: 150 }, true);
    expect(resized.w / resized.h).toBeCloseTo(2);
    expect(resized).toMatchObject({ x: 100, y: 100, w: 400, h: 200 });
    const fromTopLeft = resizeBox(box, 'nw', { x: 0, y: 90 }, true);
    expect(fromTopLeft.x + fromTopLeft.w).toBe(300); // right edge fixed
    expect(fromTopLeft.y + fromTopLeft.h).toBe(200); // bottom edge fixed
  });

  it('places the eight handles on corners and edge midpoints', () => {
    expect(handlePoints(box)).toMatchObject({ nw: { x: 100, y: 100 }, e: { x: 300, y: 150 }, s: { x: 200, y: 200 } });
  });
});
