import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  type BoardObject,
  type Bounds,
  type Box,
  boxBounds,
  buildDisplayItem,
  comparePaintOrder,
  containsBounds,
  type DisplayItem,
  getObject,
  getObjects,
  itemBounds,
  observeObjects,
  type Point,
  type PresenceUser,
  type Theme,
  topmostHit,
  unionBounds,
} from '@mirro/shared';
import RBush from 'rbush';
import type * as Y from 'yjs';
import { currentTheme, subscribeTheme, themeColor } from '../lib/theme';
import {
  type Camera,
  centeredOnOrigin,
  fitBounds,
  panBy,
  toScreen,
  toWorld,
  type Viewport,
  visibleBounds,
  zoomAt,
} from './camera';
import { paintItem } from './painter';
import { TextCache } from './text-cache';

type Layer = 'scene' | 'overlay' | 'cursors';
interface IndexEntry {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  id: string;
}

const CURSOR_SEND_MS = 50; // at most 20 cursor updates per second
const GRID_SPACING = 32;

/** What an in-progress drag looks like before it is committed (drags commit at most 20 times a second). */
export type Preview =
  | { kind: 'move'; ids: ReadonlySet<string>; dx: number; dy: number }
  | { kind: 'resize'; id: string; box: Box }
  | null;

/** The editor (selection, tools) plugs in here; the view keeps rendering and navigation. */
export interface InputHandler {
  /** Return true to take the pointer (it is then captured until pointerup). */
  pointerDown(event: PointerEvent, world: Point): boolean;
  pointerMove(event: PointerEvent, world: Point): void;
  pointerUp(event: PointerEvent, world: Point): void;
  doubleClick(event: MouseEvent, world: Point): void;
  /** A second finger arrived: abandon the one-finger gesture (it becomes a pinch). */
  cancelGesture(): void;
  /** Return true when the key was handled. */
  keyDown(event: KeyboardEvent): boolean;
}

export type OverlayPainter = (ctx: CanvasRenderingContext2D, camera: Camera) => void;

/**
 * The board canvas (section 7). Framework-free: React only mounts it. Board objects and cursors live here, never in
 * React state.
 *
 * - Three stacked canvases: scene (objects), overlay (selection and interaction, used from step 12), cursors.
 * - Display items are rebuilt only for objects that changed (plus connectors attached to them) and kept in an
 *   R-tree (rbush); a frame paints only what intersects the visible area.
 * - Nothing is drawn unless something changed: each layer has a dirty flag and frames are scheduled on demand.
 */
/**
 * What the canvas needs from a board: its document, when it is first in sync (to fit the view), and presence for
 * cursors. A live BoardSession provides it; so does a read-only version preview (no connection, no cursors).
 */
export interface CanvasSource {
  doc: Y.Doc;
  subscribe(listener: () => void): () => void;
  getSnapshot(): { state: string };
  provider: Pick<HocuspocusProvider, 'awareness' | 'setAwarenessField'>;
}

export class CanvasView {
  private camera: Camera = { x: 0, y: 0, zoom: 1 };
  private viewport: Viewport = { width: 0, height: 0 };
  private dpr = 1;
  private theme: Theme = 'light';
  private readonly canvases: Record<Layer, HTMLCanvasElement>;
  private readonly contexts: Record<Layer, CanvasRenderingContext2D>;
  private readonly dirty = new Set<Layer>();
  private frameRequested = false;

  private readonly objects = new Map<string, BoardObject>();
  private readonly items = new Map<string, DisplayItem>();
  private readonly entries = new Map<string, IndexEntry>();
  private readonly tree = new RBush<IndexEntry>();
  /** Object id -> connectors attached to it, so moving an object re-lays-out its connectors. */
  private readonly attached = new Map<string, Set<string>>();
  private readonly textCache = new TextCache();
  private gridPattern: CanvasPattern | null = null;

  private hasFittedOnce = false;
  /**
   * The objects around the view, drawn once and reused while the camera only pans (see paintScene). Any change to
   * what objects look like bumps `sceneVersion`, which makes it stale.
   */
  private sceneCache: {
    canvas: HTMLCanvasElement;
    zoom: number;
    dpr: number;
    version: number;
    px: number;
    py: number;
    bounds: Bounds;
  } | null = null;
  private sceneVersion = 0;
  private spaceHeld = false;
  private panning: { pointerId: number; last: Point } | null = null;
  private lastCursorSent = 0;
  private pendingCursor: Point | null | undefined;
  private cursorTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly cameraListeners = new Set<() => void>();
  private readonly countListeners = new Set<() => void>();
  private readonly cleanups: Array<() => void> = [];
  private input: InputHandler | null = null;
  private overlayPainter: OverlayPainter | null = null;
  private preview: Preview = null;
  private editingId: string | null = null;
  /** Touch pointers currently down (screen positions), for two-finger pinch. */
  private readonly touches = new Map<number, Point>();
  private pinch: { distance: number; mid: Point } | null = null;
  /** The pointer the editor took on pointerdown, if any. */
  private editorPointer: number | null = null;
  private readonly changeListeners = new Set<(ids: ReadonlySet<string>) => void>();

  constructor(
    private readonly host: HTMLElement,
    private readonly session: CanvasSource,
  ) {
    this.canvases = {
      scene: this.addCanvas('scene'),
      overlay: this.addCanvas('overlay'),
      cursors: this.addCanvas('cursors'),
    };
    this.contexts = {
      scene: this.context('scene'),
      overlay: this.context('overlay'),
      cursors: this.context('cursors'),
    };

    // The app's theme (the toggle in the top bar), not the system's: the canvas matches the page around it.
    this.theme = currentTheme();
    this.cleanups.push(
      subscribeTheme(() => {
        this.theme = currentTheme();
        this.gridPattern = null;
        this.invalidate('scene', 'cursors');
      }),
    );

    // Objects first, then the size: a document that is already complete (a version preview) fits its content at once.
    this.loadAll();
    const resize = new ResizeObserver(() => this.resize());
    resize.observe(host);
    this.cleanups.push(() => resize.disconnect());
    this.resize();

    this.cleanups.push(observeObjects(session.doc, (ids) => this.applyChanges(ids)));
    this.cleanups.push(session.subscribe(() => this.fitOnFirstSync()));
    const awareness = session.provider.awareness;
    const onAwareness = () => this.invalidate('cursors');
    awareness?.on('change', onAwareness);
    this.cleanups.push(() => awareness?.off('change', onAwareness));

    this.listen(host, 'wheel', this.onWheel, { passive: false });
    this.listen(host, 'pointerdown', this.onPointerDown);
    this.listen(host, 'pointermove', this.onPointerMove);
    this.listen(host, 'pointerup', this.onPointerUp);
    this.listen(host, 'pointercancel', this.onPointerUp);
    this.listen(host, 'pointerleave', () => this.sendCursor(null));
    this.listen(host, 'dblclick', (event: MouseEvent) => this.input?.doubleClick(event, this.worldAt(event)));
    this.listen(host, 'keydown', this.onKeyDown);
    this.listen(host, 'keyup', this.onKeyUp);
    this.listen(host, 'blur', () => delete host.dataset.pointerFocus);
    this.listen(window, 'blur', () => {
      this.spaceHeld = false;
      this.updateCursorStyle();
    });
    this.fitOnFirstSync();
  }

  // --- public API -------------------------------------------------------------------------------------------

  getCamera = (): Camera => this.camera;
  subscribeCamera = (listener: () => void) => this.subscribeTo(this.cameraListeners, listener);
  getObjectCount = (): number => this.objects.size;
  subscribeObjectCount = (listener: () => void) => this.subscribeTo(this.countListeners, listener);

  zoomBy(factor: number): void {
    this.setCamera(zoomAt(this.camera, { x: this.viewport.width / 2, y: this.viewport.height / 2 }, factor));
  }

  resetZoom(): void {
    this.zoomBy(1 / this.camera.zoom);
  }

  /** Shows every object (or the origin of an empty board). */
  zoomToFit(): void {
    const bounds = this.contentBounds();
    this.setCamera(bounds ? fitBounds(bounds, this.viewport) : centeredOnOrigin(this.viewport));
  }

  /** Whether the last camera move was this person's own or came from following someone (P8: follow stops on your own move). */
  lastCameraSource: 'person' | 'follow' = 'person';

  /** The middle of the view and the zoom: what others see of where this person is looking (follow, P8). */
  getViewState(): { cx: number; cy: number; zoom: number } {
    const { zoom } = this.camera;
    return {
      cx: this.camera.x + this.viewport.width / (2 * zoom),
      cy: this.camera.y + this.viewport.height / (2 * zoom),
      zoom,
    };
  }

  /** Looks where someone else is looking: the same middle and zoom (following, P8). */
  followView(state: { cx: number; cy: number; zoom: number }): void {
    const zoom = Math.min(Math.max(state.zoom, 0.05), 8);
    this.setCamera(
      { zoom, x: state.cx - this.viewport.width / (2 * zoom), y: state.cy - this.viewport.height / (2 * zoom) },
      'follow',
    );
  }

  /** The part of the board in view, in board coordinates (where an AI diagram or summary should land). */
  visibleWorld(): { x: number; y: number; w: number; h: number } {
    const { minX, minY, maxX, maxY } = visibleBounds(this.camera, this.viewport);
    return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
  }

  /**
   * Shows an area of the board (an AI result), zooming out as needed but never in past 100%. `covered`: pixels on
   * the right or at the bottom of the canvas hidden by a panel, so the area lands in the part people can see.
   */
  showBounds(bounds: Bounds, covered: { right?: number; bottom?: number } = {}): void {
    const width = Math.max(this.viewport.width - (covered.right ?? 0), this.viewport.width / 3);
    const height = Math.max(this.viewport.height - (covered.bottom ?? 0), this.viewport.height / 3);
    this.setCamera(fitBounds(bounds, { width, height }, 64, 1));
  }

  // --- hooks for the editor -------------------------------------------------------------------------------------

  setInputHandler(handler: InputHandler | null): void {
    this.input = handler;
  }

  setOverlayPainter(painter: OverlayPainter | null): void {
    this.overlayPainter = painter;
    this.invalidate('overlay');
  }

  requestOverlay(): void {
    this.invalidate('overlay');
  }

  /** Shows a drag or resize before it is committed, so it follows the pointer smoothly. */
  setPreview(preview: Preview): void {
    this.preview = preview;
    this.invalidate('scene', 'overlay');
  }

  /** The object whose text is being edited in the textarea overlay: its canvas text is hidden meanwhile. */
  setEditingId(id: string | null): void {
    this.editingId = id;
    this.invalidate('scene');
  }

  /** Called after each change to the board with the ids touched (after the view has updated). */
  onObjectsChanged(listener: (ids: ReadonlySet<string>) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  getViewport(): Viewport {
    return this.viewport;
  }

  /** Every display item (for the minimap; read-only). */
  getItems(): IterableIterator<DisplayItem> {
    return this.items.values();
  }

  /** The bounds of everything on the board, or null when it is empty. */
  contentBounds(): Bounds | null {
    return unionBounds([...this.items.values()].map(itemBounds));
  }

  /** Moves the camera so that `point` is in the middle of the view, at the current zoom. */
  centerOn(point: Point): void {
    const zoom = this.camera.zoom;
    this.setCamera({
      zoom,
      x: point.x - this.viewport.width / (2 * zoom),
      y: point.y - this.viewport.height / (2 * zoom),
    });
  }

  getTheme(): Theme {
    return this.theme;
  }

  /**
   * Before editing an object's text: zooms in (up to 100%) if its text would be too small to read, or pans so the
   * object is fully visible. Leaves the camera alone when the object is already readable and in view.
   */
  showForEditing(id: string, minZoom = 0.6): void {
    const item = this.items.get(id);
    if (!item || item.kind === 'connector') return;
    const bounds = boxBounds(item);
    if (this.camera.zoom < minZoom) {
      this.setCamera(fitBounds(bounds, this.viewport, 48, 1));
      return;
    }
    if (!containsBounds(visibleBounds(this.camera, this.viewport), bounds)) {
      const zoom = this.camera.zoom;
      this.setCamera({
        zoom,
        x: (bounds.minX + bounds.maxX) / 2 - this.viewport.width / (2 * zoom),
        y: (bounds.minY + bounds.maxY) / 2 - this.viewport.height / (2 * zoom),
      });
    }
  }

  getZoom(): number {
    return this.camera.zoom;
  }

  getObject(id: string): BoardObject | undefined {
    return this.objects.get(id);
  }

  getItem(id: string): DisplayItem | undefined {
    return this.items.get(id);
  }

  objectIds(): string[] {
    return [...this.objects.keys()];
  }

  /** The topmost object under a board point, with a tolerance of a few screen pixels. */
  hitTest(world: Point, tolerancePx = 6): string | undefined {
    const tolerance = tolerancePx / this.camera.zoom;
    const near = this.tree
      .search({
        minX: world.x - tolerance,
        minY: world.y - tolerance,
        maxX: world.x + tolerance,
        maxY: world.y + tolerance,
      })
      .map((entry) => this.items.get(entry.id))
      .filter((item): item is DisplayItem => item !== undefined)
      .sort(comparePaintOrder);
    return topmostHit(near, world, tolerance)?.id;
  }

  /** Objects lying completely inside `bounds` (a selection box). */
  objectsInside(bounds: Bounds): string[] {
    return this.tree
      .search(bounds)
      .filter((entry) => containsBounds(bounds, entry))
      .map((entry) => entry.id);
  }

  /** The innermost frame containing `point`, ignoring `excluded` (an object never goes into itself). */
  frameAt(point: Point, excluded: ReadonlySet<string> = new Set()): string | null {
    let best: Extract<DisplayItem, { kind: 'frame' }> | null = null;
    for (const entry of this.tree.search({ minX: point.x, minY: point.y, maxX: point.x, maxY: point.y })) {
      const item = this.items.get(entry.id);
      if (item?.kind !== 'frame' || excluded.has(item.id)) continue;
      const b = boxBounds(item);
      if (point.x < b.minX || point.x > b.maxX || point.y < b.minY || point.y > b.maxY) continue;
      if (!best || comparePaintOrder(best, item) < 0) best = item;
    }
    return best?.id ?? null;
  }

  /** The ids and everything nested inside them (frames carry their contents). */
  withDescendants(ids: Iterable<string>): Set<string> {
    const children = new Map<string, string[]>();
    for (const object of this.objects.values()) {
      if (object.parentId === null) continue;
      const list = children.get(object.parentId) ?? [];
      list.push(object.id);
      children.set(object.parentId, list);
    }
    const result = new Set<string>();
    const stack = [...ids];
    while (stack.length > 0) {
      const id = stack.pop() as string;
      if (result.has(id)) continue;
      result.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    return result;
  }

  /** An object's box in screen pixels relative to the canvas (for the text editor overlay). */
  screenBoxOf(id: string): Box | undefined {
    const item = this.items.get(id);
    if (!item || item.kind === 'connector') return undefined;
    const topLeft = toScreen(this.camera, { x: item.x, y: item.y });
    return { x: topLeft.x, y: topLeft.y, w: item.w * this.camera.zoom, h: item.h * this.camera.zoom };
  }

  /** Where a board point is on the canvas, in CSS pixels (comment pins). */
  toScreenPoint(world: Point): Point {
    return toScreen(this.camera, world);
  }

  toWorldPoint(screen: Point): Point {
    return toWorld(this.camera, screen);
  }

  worldAt(event: { clientX: number; clientY: number }): Point {
    return toWorld(this.camera, this.pointerPosition(event));
  }

  focus(): void {
    this.host.focus({ preventScroll: true });
  }

  hasFocus(): boolean {
    return document.activeElement === this.host;
  }

  setCursorStyle(cursor: string): void {
    if (!this.panning && !this.spaceHeld) this.host.style.cursor = cursor;
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup();
    clearTimeout(this.cursorTimer);
    this.sendCursor(null);
    for (const canvas of Object.values(this.canvases)) canvas.remove();
  }

  // --- document -> display items -----------------------------------------------------------------------------

  private loadAll(): void {
    for (const object of getObjects(this.session.doc)) this.objects.set(object.id, object);
    for (const object of this.objects.values()) this.trackAttachments(object, undefined);
    const fresh: IndexEntry[] = [];
    for (const object of this.objects.values()) {
      const item = buildDisplayItem(object, this.objects);
      this.items.set(object.id, item);
      const entry = { ...itemBounds(item), id: object.id };
      this.entries.set(object.id, entry);
      fresh.push(entry);
    }
    this.tree.load(fresh); // bulk-load: much faster than inserting one by one
    this.emit(this.countListeners);
    this.invalidate('scene');
  }

  private applyChanges(ids: ReadonlySet<string>): void {
    const relayout = new Set<string>();
    let framesChanged = false;
    for (const id of ids) {
      const before = this.objects.get(id);
      const after = getObject(this.session.doc, id);
      if (after) this.objects.set(id, after);
      else this.objects.delete(id);
      this.trackAttachments(after, before);
      relayout.add(id);
      for (const connector of this.attached.get(id) ?? []) relayout.add(connector);
      if (before?.type === 'frame' || after?.type === 'frame' || before?.parentId !== after?.parentId)
        framesChanged = true;
    }
    // A frame's depth depends on its parents: re-lay-out all frames when the frame tree may have changed.
    if (framesChanged) for (const object of this.objects.values()) if (object.type === 'frame') relayout.add(object.id);

    for (const id of relayout) {
      const old = this.entries.get(id);
      if (old) this.tree.remove(old);
      this.entries.delete(id);
      this.items.delete(id);
      const object = this.objects.get(id);
      if (!object) continue;
      const item = buildDisplayItem(object, this.objects);
      this.items.set(id, item);
      const entry = { ...itemBounds(item), id };
      this.entries.set(id, entry);
      this.tree.insert(entry);
    }
    this.emit(this.countListeners);
    this.invalidate('scene', 'overlay');
    for (const listener of this.changeListeners) listener(ids);
  }

  private trackAttachments(after: BoardObject | undefined, before: BoardObject | undefined): void {
    const detach = (target: string | null, connector: string) => {
      if (target) this.attached.get(target)?.delete(connector);
    };
    const attach = (target: string | null, connector: string) => {
      if (!target) return;
      let set = this.attached.get(target);
      if (!set) {
        set = new Set();
        this.attached.set(target, set);
      }
      set.add(connector);
    };
    if (before?.type === 'connector') {
      detach(before.from, before.id);
      detach(before.to, before.id);
    }
    if (after?.type === 'connector') {
      attach(after.from, after.id);
      attach(after.to, after.id);
    }
  }

  private fitOnFirstSync(): void {
    if (this.hasFittedOnce || this.session.getSnapshot().state !== 'live' || this.viewport.width === 0) return;
    this.hasFittedOnce = true;
    this.zoomToFit();
  }

  // --- painting ------------------------------------------------------------------------------------------------

  /** Something changed what is drawn (objects, theme, a drag preview, editing): repaint, and the scene cache is stale. */
  private invalidate(...layers: Layer[]): void {
    if (layers.includes('scene')) this.sceneVersion++;
    this.repaint(...layers);
  }

  /** Only the view moved or resized: repaint, reusing the scene cache where it still covers the view. */
  private repaint(...layers: Layer[]): void {
    for (const layer of layers) this.dirty.add(layer);
    if (this.frameRequested) return;
    this.frameRequested = true;
    requestAnimationFrame(() => this.frame());
  }

  private frame(): void {
    this.frameRequested = false;
    const started = performance.now();
    if (this.dirty.has('scene')) this.paintScene();
    if (this.dirty.has('overlay')) this.paintOverlay();
    if (this.dirty.has('cursors')) this.paintCursors();
    this.dirty.clear();
    this.host.dataset.frameMs = (performance.now() - started).toFixed(2);
    // Section 8's load time: navigation start to the first frame painted with the board in sync (fitted to it).
    if (this.hasFittedOnce && this.host.dataset.firstDrawMs === undefined) {
      this.host.dataset.firstDrawMs = String(Math.round(performance.now()));
    }
  }

  /**
   * Paints the scene. Panning with many objects in view is the expensive case (P4's performance target), and a pan
   * does not change how anything looks: so the objects around the view are drawn once into a cache, and each frame
   * of a pan only copies that image at the new offset. The cache is redrawn when the view leaves it, the zoom
   * changes, or anything about the objects changes; during a drag preview the scene is painted directly.
   */
  private paintScene(): void {
    const ctx = this.contexts.scene;
    this.clear('scene');
    this.paintGrid(ctx);
    if (!this.preview && this.paintFromCache(ctx)) return;
    this.paintSceneDirectly(ctx);
  }

  /** Copies the cached scene to the screen, redrawing the cache first if it does not cover the view. */
  private paintFromCache(ctx: CanvasRenderingContext2D): boolean {
    const { zoom } = this.camera;
    const view = visibleBounds(this.camera, this.viewport);
    const content = this.contentBounds();
    if (!content) {
      this.host.dataset.rendered = '0';
      return true;
    }
    // What must be in the cache: the content that is (nearly) in view.
    const pad = 32 / zoom;
    const needed = {
      minX: Math.max(view.minX - pad, content.minX),
      minY: Math.max(view.minY - pad, content.minY),
      maxX: Math.min(view.maxX + pad, content.maxX),
      maxY: Math.min(view.maxY + pad, content.maxY),
    };
    let cache = this.sceneCache;
    const fresh = cache?.zoom === zoom && cache.dpr === this.dpr && cache.version === this.sceneVersion;
    const covers =
      needed.minX >= needed.maxX || needed.minY >= needed.maxY || (cache && containsBounds(cache.bounds, needed));
    if (!fresh || !covers) {
      cache = this.drawSceneCache(view, content);
      if (!cache) return false;
    }
    if (!cache) return false;
    const x = Math.round(cache.px - this.camera.x * zoom * this.dpr);
    const y = Math.round(cache.py - this.camera.y * zoom * this.dpr);
    ctx.drawImage(cache.canvas, x, y);
    this.host.dataset.rendered = String(
      this.tree.search({ minX: view.minX - pad, minY: view.minY - pad, maxX: view.maxX + pad, maxY: view.maxY + pad })
        .length,
    );
    return true;
  }

  /** Draws the objects around the view (half a screen of margin, never beyond the content) into the scene cache. */
  private drawSceneCache(view: Bounds, content: Bounds) {
    const { zoom } = this.camera;
    const marginX = (view.maxX - view.minX) / 2;
    const marginY = (view.maxY - view.minY) / 2;
    const bleed = 24 / zoom; // shadows and strokes reach a little beyond an item's bounds
    const area = {
      minX: Math.max(view.minX - marginX, content.minX - bleed),
      minY: Math.max(view.minY - marginY, content.minY - bleed),
      maxX: Math.min(view.maxX + marginX, content.maxX + bleed),
      maxY: Math.min(view.maxY + marginY, content.maxY + bleed),
    };
    const scale = zoom * this.dpr;
    const px = Math.floor(area.minX * scale);
    const py = Math.floor(area.minY * scale);
    const width = Math.ceil(area.maxX * scale) - px;
    const height = Math.ceil(area.maxY * scale) - py;
    if (width <= 0 || height <= 0 || width * height > 16_000_000 || width > 8192 || height > 8192) return null;
    const canvas = this.sceneCache?.canvas ?? document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(scale, 0, 0, scale, -px, -py);
    const bounds = { minX: px / scale, minY: py / scale, maxX: (px + width) / scale, maxY: (py + height) / scale };
    const items = this.tree
      .search(bounds)
      .map((entry) => this.items.get(entry.id))
      .filter((item): item is DisplayItem => item !== undefined)
      .sort(comparePaintOrder);
    const pc = { ctx, zoom, theme: this.theme, text: this.textCache };
    for (const item of items) paintItem(pc, this.presented(item));
    this.sceneCache = { canvas, zoom, dpr: this.dpr, version: this.sceneVersion, px, py, bounds };
    return this.sceneCache;
  }

  /** Paints every visible object straight onto the screen (used during drag previews, and if no cache fits). */
  private paintSceneDirectly(ctx: CanvasRenderingContext2D): void {
    const { zoom } = this.camera;
    ctx.setTransform(
      this.dpr * zoom,
      0,
      0,
      this.dpr * zoom,
      -this.camera.x * zoom * this.dpr,
      -this.camera.y * zoom * this.dpr,
    );

    const view = visibleBounds(this.camera, this.viewport);
    const margin = 32 / zoom;
    const visible = this.tree
      .search({
        minX: view.minX - margin,
        minY: view.minY - margin,
        maxX: view.maxX + margin,
        maxY: view.maxY + margin,
      })
      .map((entry) => this.items.get(entry.id))
      .filter((item): item is DisplayItem => item !== undefined)
      .sort(comparePaintOrder);
    const pc = { ctx, zoom, theme: this.theme, text: this.textCache };
    const move = this.preview?.kind === 'move' ? this.preview : null;
    for (const item of visible) {
      const shown = this.presented(item);
      if (move?.ids.has(item.id)) {
        ctx.save();
        ctx.translate(move.dx, move.dy);
        paintItem(pc, shown);
        ctx.restore();
      } else {
        paintItem(pc, shown);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.host.dataset.rendered = String(visible.length);
  }

  /** An item as it should look right now: with an uncommitted resize applied, without text that is being edited. */
  private presented(item: DisplayItem): DisplayItem {
    let shown = item;
    if (this.preview?.kind === 'resize' && this.preview.id === item.id && item.kind !== 'connector') {
      shown = { ...shown, ...this.preview.box } as DisplayItem;
    }
    if (this.editingId === item.id) {
      if (shown.kind === 'frame') shown = { ...shown, title: '' };
      else shown = { ...shown, text: '' };
    }
    return shown;
  }

  private paintOverlay(): void {
    const ctx = this.contexts.overlay;
    this.clear('overlay');
    if (!this.overlayPainter) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    this.overlayPainter(ctx, this.camera);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** A dot grid drawn with one pattern fill, cheap at any zoom. Dots thin out as you zoom out. */
  private paintGrid(ctx: CanvasRenderingContext2D): void {
    let spacing = GRID_SPACING * this.camera.zoom;
    while (spacing < 14) spacing *= 2;
    const tile = Math.max(1, Math.round(spacing * this.dpr));
    if (!this.gridPattern || this.gridPattern.tileSize !== tile) {
      const canvas = document.createElement('canvas');
      canvas.width = tile;
      canvas.height = tile;
      const tileCtx = canvas.getContext('2d');
      if (!tileCtx) return;
      // A round dot in the theme's dot colour (--canvas-dot).
      tileCtx.fillStyle = themeColor('--canvas-dot', 'rgba(148, 163, 184, 0.16)');
      const radius = Math.max(0.75, this.dpr * 0.95);
      tileCtx.beginPath();
      tileCtx.arc(radius, radius, radius, 0, Math.PI * 2);
      tileCtx.fill();
      const pattern = ctx.createPattern(canvas, 'repeat');
      if (!pattern) return;
      this.gridPattern = Object.assign(pattern, { tileSize: tile });
    }
    const offsetX = (-this.camera.x * this.camera.zoom * this.dpr) % tile;
    const offsetY = (-this.camera.y * this.camera.zoom * this.dpr) % tile;
    this.gridPattern.setTransform(new DOMMatrix([1, 0, 0, 1, offsetX, offsetY]));
    ctx.fillStyle = this.gridPattern;
    ctx.fillRect(0, 0, this.canvases.scene.width, this.canvases.scene.height);
  }

  /** Other people's cursors, with their name in their colour (identity set by the server). */
  private paintCursors(): void {
    const ctx = this.contexts.cursors;
    this.clear('cursors');
    const awareness = this.session.provider.awareness;
    if (!awareness) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    let drawn = 0;
    awareness.getStates().forEach((state, clientId) => {
      if (clientId === awareness.clientID) return;
      const cursor = state.cursor as Point | null | undefined;
      const user = state.user as PresenceUser | undefined;
      if (!cursor || !user || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) return;
      const p = toScreen(this.camera, cursor);
      if (p.x < -50 || p.y < -50 || p.x > this.viewport.width + 50 || p.y > this.viewport.height + 50) return;
      drawn += 1;
      ctx.fillStyle = user.color;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x + 3, p.y + 16);
      ctx.lineTo(p.x + 7.5, p.y + 11);
      ctx.lineTo(p.x + 14, p.y + 11);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.font = `600 12px system-ui, -apple-system, "Segoe UI", sans-serif`;
      const width = ctx.measureText(user.name).width;
      ctx.beginPath();
      ctx.roundRect(p.x + 12, p.y + 16, width + 12, 20, 6);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      ctx.fillText(user.name, p.x + 18, p.y + 26);
    });
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.host.dataset.cursors = String(drawn);
  }

  private clear(layer: Layer): void {
    const canvas = this.canvases[layer];
    const ctx = this.contexts[layer];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  // --- camera and input --------------------------------------------------------------------------------------

  private setCamera(camera: Camera, source: 'person' | 'follow' = 'person'): void {
    this.lastCameraSource = source;
    this.camera = camera;
    this.host.dataset.zoom = camera.zoom.toFixed(4);
    this.host.dataset.cameraX = camera.x.toFixed(2);
    this.host.dataset.cameraY = camera.y.toFixed(2);
    this.emit(this.cameraListeners);
    this.repaint('scene', 'cursors');
  }

  private resize(): void {
    const rect = this.host.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.viewport = { width: rect.width, height: rect.height };
    for (const canvas of Object.values(this.canvases)) {
      canvas.width = Math.max(1, Math.round(rect.width * this.dpr));
      canvas.height = Math.max(1, Math.round(rect.height * this.dpr));
    }
    this.gridPattern = null;
    if (!this.hasFittedOnce) this.setCamera(centeredOnOrigin(this.viewport));
    this.fitOnFirstSync();
    this.repaint('scene', 'overlay', 'cursors');
  }

  private pointerPosition(event: { clientX: number; clientY: number }): Point {
    const rect = this.host.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  /** Wheel pans; Ctrl/Cmd + wheel (and trackpad pinch, which browsers report that way) zooms at the pointer. */
  private onWheel = (event: WheelEvent) => {
    event.preventDefault(); // keep the page itself from scrolling or zooming
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.viewport.height : 1;
    if (event.ctrlKey || event.metaKey) {
      const delta = Math.max(-50, Math.min(50, event.deltaY * scale));
      this.setCamera(zoomAt(this.camera, this.pointerPosition(event), Math.exp(-delta * 0.01)));
    } else {
      this.setCamera(panBy(this.camera, event.deltaX * scale, event.deltaY * scale));
    }
  };

  /**
   * Pointer routing. Middle button or space + drag pans. Two fingers pinch-zoom and pan (and cancel whatever one
   * finger had started). Everything else goes to the editor; if it declines (hand tool, an empty spot touched with
   * one finger), the pointer pans the board.
   */
  private onPointerDown = (event: PointerEvent) => {
    // Focus for the shortcuts, but no keyboard focus ring for a mouse or finger (it returns on Tab).
    this.host.dataset.pointerFocus = '';
    this.focus();
    // No compatibility mouse events after a touch: their mousedown would move focus back here and close the text
    // editor (and the phone keyboard) that a double-tap just opened. Focus is handled above.
    event.preventDefault();
    if (event.pointerType === 'touch') {
      this.touches.set(event.pointerId, this.pointerPosition(event));
      if (this.touches.size === 2) {
        if (this.editorPointer !== null) this.input?.cancelGesture();
        this.editorPointer = null;
        this.panning = null;
        this.pinch = this.pinchState();
        return;
      }
      if (this.touches.size > 2) return;
    }
    const wantsPan = event.button === 1 || (event.button === 0 && this.spaceHeld);
    if (!wantsPan && event.button === 0 && this.input?.pointerDown(event, this.worldAt(event))) {
      this.capture(event.pointerId);
      this.editorPointer = event.pointerId;
      return;
    }
    if (event.button === 0 || event.button === 1) {
      event.preventDefault();
      this.capture(event.pointerId);
      this.panning = { pointerId: event.pointerId, last: { x: event.clientX, y: event.clientY } };
      this.updateCursorStyle();
    }
  };

  private onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === 'touch' && this.touches.has(event.pointerId)) {
      this.touches.set(event.pointerId, this.pointerPosition(event));
      if (this.pinch) {
        this.updatePinch();
        return;
      }
    }
    if (this.panning && event.pointerId === this.panning.pointerId) {
      const dx = event.clientX - this.panning.last.x;
      const dy = event.clientY - this.panning.last.y;
      this.panning.last = { x: event.clientX, y: event.clientY };
      this.setCamera(panBy(this.camera, -dx, -dy));
    } else if (this.editorPointer === null || this.editorPointer === event.pointerId) {
      this.input?.pointerMove(event, this.worldAt(event)); // also hover, with no button pressed
    }
    if (event.pointerType !== 'touch') this.sendCursor(toWorld(this.camera, this.pointerPosition(event)));
  };

  private onPointerUp = (event: PointerEvent) => {
    this.touches.delete(event.pointerId);
    if (this.touches.size < 2) this.pinch = null;
    if (this.panning?.pointerId === event.pointerId) {
      this.panning = null;
      this.updateCursorStyle();
    }
    if (this.editorPointer === event.pointerId) {
      this.editorPointer = null;
      this.input?.pointerUp(event, this.worldAt(event));
    }
  };

  private pinchState(): { distance: number; mid: Point } | null {
    const [a, b] = [...this.touches.values()];
    if (!a || !b) return null;
    return { distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }

  /** Two-finger pinch: zoom by the change in finger distance around their midpoint, and pan as the midpoint moves. */
  private updatePinch(): void {
    const before = this.pinch;
    const now = this.pinchState();
    if (!before || !now) return;
    const zoomed = zoomAt(this.camera, now.mid, now.distance / before.distance);
    this.setCamera(panBy(zoomed, before.mid.x - now.mid.x, before.mid.y - now.mid.y));
    this.pinch = now;
  }

  private capture(pointerId: number): void {
    try {
      this.host.setPointerCapture(pointerId);
    } catch {
      // synthetic or already-released pointers cannot be captured; the gesture still works
    }
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (this.input?.keyDown(event)) return;
    if (event.code === 'Space' && !event.repeat) {
      event.preventDefault();
      this.spaceHeld = true;
      this.updateCursorStyle();
    }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && (event.key === '=' || event.key === '+')) {
      event.preventDefault();
      this.zoomBy(1.25);
    } else if (mod && event.key === '-') {
      event.preventDefault();
      this.zoomBy(0.8);
    } else if (mod && event.key === '0') {
      event.preventDefault();
      this.resetZoom();
    } else if (event.shiftKey && event.code === 'Digit1') {
      event.preventDefault();
      this.zoomToFit();
    }
  };

  private onKeyUp = (event: KeyboardEvent) => {
    if (event.code === 'Space') {
      this.spaceHeld = false;
      this.updateCursorStyle();
    }
  };

  private updateCursorStyle(): void {
    this.host.style.cursor = this.panning ? 'grabbing' : this.spaceHeld ? 'grab' : '';
  }

  /** Publishes our cursor in board coordinates, at most every 50 ms; the last position is always sent. */
  private sendCursor(point: Point | null): void {
    this.pendingCursor = point;
    const wait = CURSOR_SEND_MS - (performance.now() - this.lastCursorSent);
    if (wait > 0) {
      this.cursorTimer ??= setTimeout(() => {
        this.cursorTimer = undefined;
        this.flushCursor();
      }, wait);
      return;
    }
    this.flushCursor();
  }

  private flushCursor(): void {
    if (this.pendingCursor === undefined) return;
    const point = this.pendingCursor;
    this.pendingCursor = undefined;
    this.lastCursorSent = performance.now();
    this.session.provider.setAwarenessField('cursor', point && { x: Math.round(point.x), y: Math.round(point.y) });
  }

  // --- plumbing ------------------------------------------------------------------------------------------------

  private addCanvas(layer: Layer): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.className = `layer layer-${layer}`;
    canvas.setAttribute('aria-hidden', 'true'); // the hidden object list describes the board for assistive tech
    this.host.append(canvas);
    return canvas;
  }

  private context(layer: Layer): CanvasRenderingContext2D {
    const ctx = this.canvases[layer].getContext('2d', { alpha: true });
    if (!ctx) throw new Error('This browser cannot draw on a canvas.');
    return ctx;
  }

  private listen<K extends string>(
    target: EventTarget,
    type: K,
    handler: (event: never) => void,
    options?: AddEventListenerOptions,
  ): void {
    target.addEventListener(type, handler as EventListener, options);
    this.cleanups.push(() => target.removeEventListener(type, handler as EventListener, options));
  }

  private subscribeTo(set: Set<() => void>, listener: () => void): () => void {
    set.add(listener);
    return () => set.delete(listener);
  }

  private emit(set: Set<() => void>): void {
    for (const listener of set) listener();
  }
}

declare global {
  interface CanvasPattern {
    tileSize?: number;
  }
}
