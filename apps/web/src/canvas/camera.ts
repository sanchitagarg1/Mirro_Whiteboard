import type { Bounds, Point } from '@mirro/shared';

/**
 * The view onto the infinite board: `x, y` is the board point shown at the top-left corner of the screen and `zoom`
 * is screen pixels per board unit. Pure functions, so pan and zoom maths is unit-tested.
 */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface Viewport {
  width: number;
  height: number;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 8;

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

export function toScreen(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) * camera.zoom, y: (point.y - camera.y) * camera.zoom };
}

export function toWorld(camera: Camera, point: Point): Point {
  return { x: point.x / camera.zoom + camera.x, y: point.y / camera.zoom + camera.y };
}

/** Zooms by `factor` keeping the board point under `screenPoint` where it is (section 7: zoom at the pointer). */
export function zoomAt(camera: Camera, screenPoint: Point, factor: number): Camera {
  const zoom = clampZoom(camera.zoom * factor);
  const anchor = toWorld(camera, screenPoint);
  return { x: anchor.x - screenPoint.x / zoom, y: anchor.y - screenPoint.y / zoom, zoom };
}

/** Moves the view by a distance in screen pixels. */
export function panBy(camera: Camera, dx: number, dy: number): Camera {
  return { ...camera, x: camera.x + dx / camera.zoom, y: camera.y + dy / camera.zoom };
}

/** The board area visible on screen. */
export function visibleBounds(camera: Camera, viewport: Viewport): Bounds {
  return {
    minX: camera.x,
    minY: camera.y,
    maxX: camera.x + viewport.width / camera.zoom,
    maxY: camera.y + viewport.height / camera.zoom,
  };
}

/** A camera showing all of `bounds` with `padding` pixels around it, never zoomed in past `maxZoom`. */
export function fitBounds(bounds: Bounds, viewport: Viewport, padding = 64, maxZoom = 1): Camera {
  const width = Math.max(bounds.maxX - bounds.minX, 1);
  const height = Math.max(bounds.maxY - bounds.minY, 1);
  const zoom = clampZoom(
    Math.min(maxZoom, (viewport.width - padding * 2) / width, (viewport.height - padding * 2) / height),
  );
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  return { x: centerX - viewport.width / 2 / zoom, y: centerY - viewport.height / 2 / zoom, zoom };
}

/** A camera with the board origin in the middle of the screen at 100%. */
export function centeredOnOrigin(viewport: Viewport): Camera {
  return { x: -viewport.width / 2, y: -viewport.height / 2, zoom: 1 };
}
