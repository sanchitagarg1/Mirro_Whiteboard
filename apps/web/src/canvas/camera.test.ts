import { describe, expect, it } from 'vitest';
import { type Camera, fitBounds, MAX_ZOOM, MIN_ZOOM, panBy, toScreen, toWorld, visibleBounds, zoomAt } from './camera';

const camera: Camera = { x: 100, y: 50, zoom: 2 };

describe('camera', () => {
  it('converts between board and screen coordinates both ways', () => {
    expect(toScreen(camera, { x: 110, y: 60 })).toEqual({ x: 20, y: 20 });
    expect(toWorld(camera, { x: 20, y: 20 })).toEqual({ x: 110, y: 60 });
  });

  it('zooming at the pointer keeps the board point under the pointer fixed', () => {
    const pointer = { x: 300, y: 200 };
    const before = toWorld(camera, pointer);
    const zoomed = zoomAt(camera, pointer, 1.5);
    expect(zoomed.zoom).toBe(3);
    const after = toWorld(zoomed, pointer);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it('clamps zoom', () => {
    expect(zoomAt(camera, { x: 0, y: 0 }, 1000).zoom).toBe(MAX_ZOOM);
    expect(zoomAt(camera, { x: 0, y: 0 }, 0.00001).zoom).toBe(MIN_ZOOM);
  });

  it('pans by screen pixels, whatever the zoom', () => {
    expect(panBy(camera, 20, -10)).toEqual({ x: 110, y: 45, zoom: 2 });
  });

  it('knows the visible board area', () => {
    expect(visibleBounds(camera, { width: 400, height: 200 })).toEqual({ minX: 100, minY: 50, maxX: 300, maxY: 150 });
  });

  it('fits content in the viewport, centred, never zooming in past 100%', () => {
    const fitted = fitBounds({ minX: 0, minY: 0, maxX: 2000, maxY: 1000 }, { width: 1064, height: 628 });
    expect(fitted.zoom).toBeCloseTo(0.468);
    const center = toWorld(fitted, { x: 532, y: 314 });
    expect(center.x).toBeCloseTo(1000);
    expect(center.y).toBeCloseTo(500);
    expect(fitBounds({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { width: 1000, height: 1000 }).zoom).toBe(1);
  });
});
