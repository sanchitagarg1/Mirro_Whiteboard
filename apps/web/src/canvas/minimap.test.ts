import { describe, expect, it } from 'vitest';
import { minimapArea, minimapTransform } from './minimap';

describe('minimap geometry', () => {
  it('shows all content and the current view, with a 5% margin', () => {
    const area = minimapArea(
      { minX: 0, minY: 0, maxX: 1000, maxY: 500 },
      { minX: 900, minY: -100, maxX: 1100, maxY: 100 },
    );
    expect(area).toEqual({ minX: -55, minY: -155, maxX: 1155, maxY: 555 }); // 1100 wide, so a 55 margin
    expect(minimapArea(null, { minX: 0, minY: 0, maxX: 200, maxY: 100 })).toEqual({
      minX: -10,
      minY: -10,
      maxX: 210,
      maxY: 110,
    });
  });

  it('maps the area onto the map with one scale, centred, and back again', () => {
    const transform = minimapTransform({ minX: 0, minY: 0, maxX: 1000, maxY: 500 }, 200, 130);
    expect(transform.scale).toBe(0.2); // width-limited
    expect(transform.toMap({ x: 0, y: 0 })).toEqual({ x: 0, y: 15 }); // centred vertically: (130 - 100) / 2
    expect(transform.toMap({ x: 1000, y: 500 })).toEqual({ x: 200, y: 115 });
    const point = { x: 321, y: 123 };
    const back = transform.toBoard(transform.toMap(point));
    expect(back.x).toBeCloseTo(point.x);
    expect(back.y).toBeCloseTo(point.y);
  });
});
