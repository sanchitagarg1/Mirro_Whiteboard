import { type Bounds, itemBounds, type Point, paintFor, unionBounds } from '@mirro/shared';
import { subscribeTheme, themeColor } from '../lib/theme';
import { visibleBounds } from './camera';
import type { CanvasView } from './canvas-view';

const MIN_REDRAW_MS = 100;

/** The board area the minimap shows: everything on the board plus the current view, with a small margin. */
export function minimapArea(content: Bounds | null, visible: Bounds): Bounds {
  const all = content ? (unionBounds([content, visible]) as Bounds) : visible;
  const margin = Math.max(all.maxX - all.minX, all.maxY - all.minY, 1) * 0.05;
  return { minX: all.minX - margin, minY: all.minY - margin, maxX: all.maxX + margin, maxY: all.maxY + margin };
}

/** Maps `area` onto a `width` x `height` minimap: one scale for both axes, centred. */
export function minimapTransform(area: Bounds, width: number, height: number) {
  const areaWidth = Math.max(area.maxX - area.minX, 1);
  const areaHeight = Math.max(area.maxY - area.minY, 1);
  const scale = Math.min(width / areaWidth, height / areaHeight);
  const offsetX = (width - areaWidth * scale) / 2 - area.minX * scale;
  const offsetY = (height - areaHeight * scale) / 2 - area.minY * scale;
  return {
    scale,
    toMap: (point: Point): Point => ({ x: point.x * scale + offsetX, y: point.y * scale + offsetY }),
    toBoard: (point: Point): Point => ({ x: (point.x - offsetX) / scale, y: (point.y - offsetY) / scale }),
  };
}

/**
 * A small overview of the whole board (section 7: minimap): every object as a shape in its colour, and the current
 * view as a rectangle. Press or drag on it to move the view there. Redrawn at most once a frame, only when the board
 * or the camera changed. Framework-free like the canvas: board objects never pass through React.
 */
export class Minimap {
  private scheduled = 0;
  private waiting: ReturnType<typeof setTimeout> | undefined;
  private lastDraw = 0;
  /** While dragging, the shown area stays fixed, so the map does not slide under the pointer. */
  private frozenArea: Bounds | null = null;
  private dragPointer: number | null = null;
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly view: CanvasView,
    private readonly canvas: HTMLCanvasElement,
  ) {
    // Redrawn when the view moves, objects change, or the theme (the top bar's toggle) changes.
    this.cleanups.push(
      view.subscribeCamera(this.schedule),
      view.onObjectsChanged(this.schedule),
      subscribeTheme(this.schedule),
    );
    const listen = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void) => {
      canvas.addEventListener(type, handler);
      this.cleanups.push(() => canvas.removeEventListener(type, handler));
    };
    listen('pointerdown', (event) => {
      event.preventDefault();
      this.frozenArea = this.area();
      this.dragPointer = event.pointerId;
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // a synthetic pointer cannot be captured; dragging still works while over the map
      }
      this.moveViewTo(event);
    });
    listen('pointermove', (event) => {
      if (event.pointerId === this.dragPointer) this.moveViewTo(event);
    });
    const end = (event: PointerEvent) => {
      if (event.pointerId !== this.dragPointer) return;
      this.dragPointer = null;
      this.frozenArea = null;
      this.schedule();
    };
    listen('pointerup', end);
    listen('pointercancel', end);
    const resize = new ResizeObserver(this.schedule);
    resize.observe(canvas);
    this.cleanups.push(() => resize.disconnect());
    this.schedule();
  }

  destroy(): void {
    cancelAnimationFrame(this.scheduled);
    clearTimeout(this.waiting);
    for (const cleanup of this.cleanups) cleanup();
  }

  /**
   * At most about 10 redraws a second (and always one after the last change): the map is a glance, and redrawing
   * every object on every frame of a pan would take time from the board itself.
   */
  private schedule = () => {
    if (this.scheduled || this.waiting) return;
    const wait = Math.max(0, this.lastDraw + MIN_REDRAW_MS - performance.now());
    if (wait > 0) {
      this.waiting = setTimeout(() => {
        this.waiting = undefined;
        this.schedule();
      }, wait);
      return;
    }
    this.scheduled = requestAnimationFrame(() => {
      this.scheduled = 0;
      this.lastDraw = performance.now();
      this.draw();
    });
  };

  private area(): Bounds {
    return (
      this.frozenArea ??
      minimapArea(this.view.contentBounds(), visibleBounds(this.view.getCamera(), this.view.getViewport()))
    );
  }

  private moveViewTo(event: PointerEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const transform = minimapTransform(this.area(), rect.width, rect.height);
    this.view.centerOn(transform.toBoard({ x: event.clientX - rect.left, y: event.clientY - rect.top }));
  }

  private draw(): void {
    const { canvas } = this;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width === 0 || height === 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const theme = this.view.getTheme();
    const transform = minimapTransform(this.area(), width, height);
    // Shapes, frames and lines in the theme's muted text colour, faint; stickies in their own colour.
    const shapeFill = themeColor('--text-muted', '#64748b');
    const faint = (sticky: boolean) => {
      ctx.globalAlpha = sticky ? 1 : 0.55;
    };
    let drawn = 0;
    for (const item of this.view.getItems()) {
      drawn++;
      if (item.kind === 'connector') {
        const a = transform.toMap(item.from);
        const b = transform.toMap(item.to);
        faint(false);
        ctx.strokeStyle = shapeFill;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
        continue;
      }
      const bounds =
        item.kind === 'frame'
          ? { minX: item.x, minY: item.y, maxX: item.x + item.w, maxY: item.y + item.h }
          : itemBounds(item);
      const a = transform.toMap({ x: bounds.minX, y: bounds.minY });
      const b = transform.toMap({ x: bounds.maxX, y: bounds.maxY });
      const w = Math.max(b.x - a.x, 1);
      const h = Math.max(b.y - a.y, 1);
      if (item.kind === 'frame') {
        faint(false);
        ctx.strokeStyle = shapeFill;
        ctx.lineWidth = 1;
        ctx.strokeRect(a.x, a.y, w, h);
      } else {
        faint(item.shape === 'sticky');
        ctx.fillStyle = item.shape === 'sticky' ? paintFor(item.color, 'sticky', theme).fill : shapeFill;
        ctx.fillRect(a.x, a.y, w, h);
      }
    }

    ctx.globalAlpha = 1;

    // The current view.
    const visible = visibleBounds(this.view.getCamera(), this.view.getViewport());
    const a = transform.toMap({ x: visible.minX, y: visible.minY });
    const b = transform.toMap({ x: visible.maxX, y: visible.maxY });
    ctx.fillStyle = themeColor('--accent-primary-soft', 'rgba(99, 102, 241, 0.16)');
    ctx.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
    ctx.strokeStyle = themeColor('--accent-primary', '#6366f1');
    ctx.lineWidth = 1.5;
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
    canvas.dataset.drawn = String(drawn); // a test hook, like the main canvas's data-rendered
  }
}
