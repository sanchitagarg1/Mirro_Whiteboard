import {
  type AlignMode,
  alignObjects,
  asOneUndoStep,
  type BoardObject,
  type Box,
  boxBounds,
  bringToFront,
  CLIPBOARD_MIME,
  type ClipboardPayload,
  copyObjects,
  createObject,
  deleteObjects,
  isClipboardPayload,
  itemBounds,
  moveObjects,
  type ObjectColor,
  type ObjectType,
  OperationError,
  type Point,
  type PresenceUser,
  pasteObjects,
  resizeObject,
  sendToBack,
  startUndoGroup,
  unionBounds,
  updateObject,
} from '@mirro/shared';
import type { BoardSession } from '../board/board-session';
import type { Camera } from '../canvas/camera';
import { toScreen } from '../canvas/camera';
import type { CanvasView, InputHandler } from '../canvas/canvas-view';
import { HANDLES, type Handle, handleCursor, handlePoints, resizeBox } from './resize';
import { TextEditor } from './text-editor';
import { TOOL_KEYS, type Tool, type UiStore } from './ui-store';

type CreateTool = Extract<Tool, 'sticky' | 'rect' | 'ellipse' | 'text' | 'frame'>;

type Gesture =
  | { kind: 'idle' }
  | {
      kind: 'move';
      ids: string[];
      /** The moved objects plus everything inside moved frames (they move along). */
      shown: Set<string>;
      start: Point;
      startScreen: Point;
      started: boolean;
      committed: Point;
      latest: Point;
      endUndo: (() => void) | null;
    }
  | { kind: 'marquee'; start: Point; current: Point; base: string[] }
  | { kind: 'resize'; id: string; handle: Handle; startBox: Box; box: Box; keepAspect: boolean; endUndo: () => void }
  | { kind: 'create'; tool: CreateTool; start: Point; current: Point; startScreen: Point }
  | { kind: 'connect'; from: string | null; start: Point; current: Point; hover: string | null };

/** Alt + key aligns the selection (by physical key, so it also works where Alt types a special character). */
const ALIGN_KEYS: Record<string, AlignMode> = {
  KeyA: 'left',
  KeyH: 'center',
  KeyD: 'right',
  KeyW: 'top',
  KeyV: 'middle',
  KeyS: 'bottom',
};

const COMMIT_MS = 50; // section 4: at most about 20 updates per second during a drag
const DRAG_THRESHOLD_PX = 3;
const NUDGE = 1;
const NUDGE_FAR = 10;

const DEFAULT_SIZE: Record<CreateTool, { w: number; h: number }> = {
  sticky: { w: 160, h: 160 },
  rect: { w: 160, h: 100 },
  ellipse: { w: 160, h: 100 },
  text: { w: 240, h: 48 },
  frame: { w: 480, h: 320 },
};

/**
 * Turns pointer, keyboard and clipboard input into typed operations (section 7: tools, select, marquee, move,
 * 8-handle resize, connectors, copy, paste, duplicate, delete, nudge, z-order, colours, undo and redo).
 *
 * Every change uses this tab's local origin, so per-user undo covers exactly this person's edits. Drags preview
 * locally at full speed but commit at most every 50 ms, and a whole drag is one undo step (section 4).
 */
export class BoardEditor implements InputHandler {
  private gesture: Gesture = { kind: 'idle' };
  private commitTimer: ReturnType<typeof setTimeout> | undefined;
  private lastPointer: Point | null = null;
  private lastTap: { at: number; point: Point } | null = null;
  private selectionTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly cleanups: Array<() => void> = [];

  private readonly canEdit: boolean;
  /** Recorded as each new object's author (the facilitator later knows who wrote what). */
  private readonly userId: string | null;
  private readonly text: TextEditor;

  constructor(
    private readonly view: CanvasView,
    private readonly session: BoardSession,
    private readonly ui: UiStore,
    options: { canEdit: boolean; userId: string | null; textLayer: HTMLElement },
  ) {
    this.canEdit = options.canEdit;
    this.userId = options.userId;
    this.text = new TextEditor(view, session, options.textLayer, (refocusBoard) => {
      this.ui.setState({ editingId: null });
      if (refocusBoard) view.focus();
    });
    view.setInputHandler(this);
    view.setOverlayPainter((ctx, camera) => this.paintOverlay(ctx, camera));
    this.cleanups.push(
      ui.subscribe((state, previous) => {
        if (state.editingId !== previous.editingId) {
          // Synchronous, so the textarea gets focus inside the tap or click (phones then show the keyboard).
          if (state.editingId && !this.text.open(state.editingId)) {
            this.ui.setState({ editingId: null });
            return;
          }
          if (!state.editingId) this.text.close();
          view.setEditingId(state.editingId);
        }
        if (state.selection !== previous.selection) {
          view.requestOverlay();
          this.publishSelection();
        }
        if (state.tool !== previous.tool) {
          this.cancelGesture();
          view.setCursorStyle(state.tool === 'hand' ? 'grab' : state.tool === 'select' ? '' : 'crosshair');
        }
      }),
    );
    // Objects deleted by someone else leave the selection.
    this.cleanups.push(
      view.onObjectsChanged(() => {
        const { selection } = this.ui.getState();
        const alive = selection.filter((id) => view.getObject(id));
        if (alive.length !== selection.length) this.select(alive);
      }),
    );
    const awareness = session.provider.awareness;
    const onAwareness = () => view.requestOverlay();
    awareness?.on('change', onAwareness);
    this.cleanups.push(() => awareness?.off('change', onAwareness));
    for (const type of ['copy', 'cut', 'paste'] as const) {
      const handler = (event: ClipboardEvent) => this.onClipboard(type, event);
      window.addEventListener(type, handler);
      this.cleanups.push(() => window.removeEventListener(type, handler));
    }
  }

  destroy(): void {
    this.cancelGesture();
    this.text.destroy();
    for (const cleanup of this.cleanups) cleanup();
    clearTimeout(this.selectionTimer);
    this.view.setInputHandler(null);
    this.view.setOverlayPainter(null);
  }

  // --- public actions (toolbar and shortcuts) -------------------------------------------------------------

  get origin() {
    return { origin: this.session.localOrigin };
  }

  select(ids: string[]): void {
    this.ui.setState({ selection: ids });
  }

  deleteSelection(): void {
    const { selection } = this.ui.getState();
    if (!this.canEdit || selection.length === 0) return;
    this.step(() => deleteObjects(this.session.doc, selection, this.origin));
    this.select([]);
  }

  applyColor(color: ObjectColor): void {
    this.ui.setState({ color });
    const { selection } = this.ui.getState();
    if (!this.canEdit || selection.length === 0) return;
    this.step(() =>
      this.session.doc.transact(() => {
        for (const id of selection) this.tryOperation(() => updateObject(this.session.doc, id, { color }, this.origin));
      }, this.session.localOrigin),
    );
  }

  reorder(where: 'front' | 'back'): void {
    const { selection } = this.ui.getState();
    if (!this.canEdit || selection.length === 0) return;
    this.step(() => (where === 'front' ? bringToFront : sendToBack)(this.session.doc, selection, this.origin));
  }

  /** Aligns or distributes the selection (two objects to align, three to distribute). */
  align(mode: AlignMode): void {
    const { selection } = this.ui.getState();
    if (!this.canEdit || selection.length < 2) return;
    this.step(() => alignObjects(this.session.doc, selection, mode, this.origin));
  }

  undo(): void {
    if (this.canEdit) this.session.history.undoStep();
  }

  redo(): void {
    if (this.canEdit) this.session.history.redoStep();
  }

  duplicate(): void {
    const { selection } = this.ui.getState();
    if (!this.canEdit || selection.length === 0) return;
    this.paste(copyObjects(this.session.doc, selection), { x: 24, y: 24 });
  }

  startEditing(id: string): void {
    const object = this.view.getObject(id);
    if (!this.canEdit || !object || object.type === 'connector') return;
    this.select([id]);
    this.ui.setState({ editingId: id });
  }

  // --- InputHandler: pointer ------------------------------------------------------------------------------------

  pointerDown(event: PointerEvent, world: Point): boolean {
    this.lastPointer = world;
    const { tool, selection } = this.ui.getState();
    if (this.ui.getState().editingId) this.ui.setState({ editingId: null }); // a click elsewhere ends text editing
    if (tool === 'hand') return false; // the view pans
    const touch = event.pointerType === 'touch';

    if (
      this.canEdit &&
      (tool === 'sticky' || tool === 'rect' || tool === 'ellipse' || tool === 'text' || tool === 'frame')
    ) {
      this.gesture = {
        kind: 'create',
        tool,
        start: world,
        current: world,
        startScreen: { x: event.clientX, y: event.clientY },
      };
      return true;
    }
    if (this.canEdit && tool === 'connector') {
      const from = this.connectableAt(world, null);
      const start = from ? this.centerOf(from) : world;
      this.gesture = { kind: 'connect', from, start, current: world, hover: null };
      return true;
    }

    // Select tool. A handle of the single selected object starts a resize.
    if (this.canEdit && selection.length === 1) {
      const handle = this.handleAt(selection[0] as string, event, touch ? 14 : 7);
      if (handle) {
        const object = this.view.getObject(selection[0] as string) as BoardObject;
        const startBox = { x: object.x, y: object.y, w: object.w, h: object.h };
        this.gesture = {
          kind: 'resize',
          id: object.id,
          handle,
          startBox,
          box: startBox,
          keepAspect: event.shiftKey,
          endUndo: startUndoGroup(this.session.undo),
        };
        return true;
      }
    }

    const hit = this.view.hitTest(world, touch ? 12 : 6);
    if (hit) {
      let next = selection;
      if (event.shiftKey) {
        next = selection.includes(hit) ? selection.filter((id) => id !== hit) : [...selection, hit];
        this.select(next);
        if (!next.includes(hit)) return true;
      } else if (!selection.includes(hit)) {
        next = [hit];
        this.select(next);
      }
      if (!this.canEdit) return true;
      const ids = this.topLevel(next);
      this.gesture = {
        kind: 'move',
        ids,
        shown: this.view.withDescendants(ids),
        start: world,
        startScreen: { x: event.clientX, y: event.clientY },
        started: false,
        committed: { x: 0, y: 0 },
        latest: { x: 0, y: 0 },
        endUndo: null,
      };
      return true;
    }

    // Empty space: one finger on a touch screen pans (a selection box is awkward with a finger).
    if (!event.shiftKey) this.select([]);
    if (touch) return false;
    this.gesture = { kind: 'marquee', start: world, current: world, base: event.shiftKey ? selection : [] };
    return true;
  }

  pointerMove(event: PointerEvent, world: Point): void {
    this.lastPointer = world;
    const g = this.gesture;
    switch (g.kind) {
      case 'idle':
        this.updateHoverCursor(event, world);
        return;
      case 'move': {
        if (!g.started) {
          if (Math.hypot(event.clientX - g.startScreen.x, event.clientY - g.startScreen.y) < DRAG_THRESHOLD_PX) return;
          g.started = true;
          g.endUndo = startUndoGroup(this.session.undo);
        }
        g.latest = { x: world.x - g.start.x, y: world.y - g.start.y };
        this.showMovePreview(g);
        this.scheduleCommit();
        return;
      }
      case 'marquee': {
        g.current = world;
        const inside = this.view.objectsInside(rectBounds(g.start, g.current));
        this.select([...new Set([...g.base, ...inside])]);
        return;
      }
      case 'resize':
        g.keepAspect = event.shiftKey;
        g.box = resizeBox(g.startBox, g.handle, world, g.keepAspect);
        this.view.setPreview({ kind: 'resize', id: g.id, box: g.box });
        this.scheduleCommit();
        return;
      case 'create':
        g.current = world;
        this.view.requestOverlay();
        return;
      case 'connect':
        g.current = world;
        g.hover = this.connectableAt(world, g.from);
        this.view.requestOverlay();
        return;
    }
  }

  pointerUp(event: PointerEvent, world: Point): void {
    const g = this.gesture;
    this.gesture = { kind: 'idle' };
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    switch (g.kind) {
      case 'move':
        if (g.started) {
          this.commitMove(g);
          this.reparent(g.ids);
          g.endUndo?.();
          this.view.setPreview(null);
        } else if (event.pointerType === 'touch') {
          this.detectDoubleTap(event, world);
        }
        break;
      case 'resize':
        this.commitResize(g);
        g.endUndo();
        this.view.setPreview(null);
        break;
      case 'create':
        this.finishCreate(g, event);
        break;
      case 'connect':
        this.finishConnect(g);
        break;
      default:
        break;
    }
    this.view.requestOverlay();
  }

  doubleClick(_event: MouseEvent, world: Point): void {
    if (!this.canEdit) return;
    const hit = this.view.hitTest(world, 6);
    if (hit) this.startEditing(hit);
    else if (this.ui.getState().tool === 'select') this.createAt('sticky', world); // double-click empty space: new sticky
  }

  cancelGesture(): void {
    const g = this.gesture;
    this.gesture = { kind: 'idle' };
    clearTimeout(this.commitTimer);
    this.commitTimer = undefined;
    if (g.kind === 'move') {
      if (g.started) this.commitMove(g); // keep what was already shared; just stop here
      g.endUndo?.();
    }
    if (g.kind === 'resize') g.endUndo();
    this.view.setPreview(null);
    this.view.requestOverlay();
  }

  // --- InputHandler: keyboard ------------------------------------------------------------------------------------

  keyDown(event: KeyboardEvent): boolean {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const { selection } = this.ui.getState();
    const done = () => {
      event.preventDefault();
      return true;
    };

    if (!mod && !event.altKey && TOOL_KEYS[key]) {
      const tool = TOOL_KEYS[key] as Tool;
      if (!this.canEdit && tool !== 'select' && tool !== 'hand') return false;
      this.ui.setState({ tool });
      return done();
    }
    if (event.key === 'Escape') {
      if (this.gesture.kind !== 'idle') this.cancelGesture();
      else if (selection.length > 0) this.select([]);
      else this.ui.setState({ tool: 'select' });
      return done();
    }
    if (mod && key === 'a') {
      this.select(this.view.objectIds());
      return done();
    }
    if (!this.canEdit) return false;

    if (event.altKey && !mod) {
      if (event.shiftKey && (event.code === 'KeyH' || event.code === 'KeyV')) {
        this.align(event.code === 'KeyH' ? 'distribute-horizontal' : 'distribute-vertical');
        return done();
      }
      const mode = ALIGN_KEYS[event.code];
      if (mode && !event.shiftKey) {
        this.align(mode);
        return done();
      }
    }

    if (event.key === 'Delete' || event.key === 'Backspace') {
      this.deleteSelection();
      return done();
    }
    if (event.key === 'Enter' && selection.length === 1) {
      this.startEditing(selection[0] as string);
      return done();
    }
    if (event.key.startsWith('Arrow') && selection.length > 0) {
      const step = event.shiftKey ? NUDGE_FAR : NUDGE;
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      moveObjects(this.session.doc, this.topLevel(selection), dx, dy, this.origin);
      return done();
    }
    if (mod && key === 'z' && !event.shiftKey) {
      this.undo();
      return done();
    }
    if ((mod && key === 'z' && event.shiftKey) || (mod && key === 'y')) {
      this.redo();
      return done();
    }
    if (mod && key === 'd') {
      this.duplicate();
      return done();
    }
    if (!mod && event.key === ']') {
      this.reorder('front');
      return done();
    }
    if (!mod && event.key === '[') {
      this.reorder('back');
      return done();
    }
    return false;
  }

  // --- clipboard -------------------------------------------------------------------------------------------------

  private onClipboard(type: 'copy' | 'cut' | 'paste', event: ClipboardEvent): void {
    if (!this.view.hasFocus() || !event.clipboardData) return; // only while the board has focus
    const { selection } = this.ui.getState();
    if (type === 'copy' || type === 'cut') {
      if (selection.length === 0) return;
      const payload = copyObjects(this.session.doc, selection);
      event.clipboardData.setData(CLIPBOARD_MIME, JSON.stringify(payload));
      event.clipboardData.setData(
        'text/plain',
        payload.objects
          .map((object) => object.text)
          .filter(Boolean)
          .join('\n'),
      );
      event.preventDefault();
      if (type === 'cut') this.deleteSelection();
      return;
    }
    if (!this.canEdit) return;
    event.preventDefault();
    const raw = event.clipboardData.getData(CLIPBOARD_MIME);
    let payload: unknown;
    try {
      payload = raw ? JSON.parse(raw) : undefined;
    } catch {
      payload = undefined;
    }
    if (isClipboardPayload(payload)) {
      this.paste(payload);
    } else {
      const text = event.clipboardData.getData('text/plain').trim().slice(0, 2_000);
      if (text) this.createAt('sticky', this.lastPointer ?? this.viewCenter(), text);
    }
  }

  private paste(payload: ClipboardPayload, fixedOffset?: Point): void {
    const bounds = unionBounds(payload.objects.map((object) => boxBounds(object)));
    let offset = fixedOffset ?? { x: 24, y: 24 };
    if (!fixedOffset && bounds && this.lastPointer) {
      offset = {
        x: this.lastPointer.x - (bounds.minX + bounds.maxX) / 2,
        y: this.lastPointer.y - (bounds.minY + bounds.maxY) / 2,
      };
    }
    const ids = this.step(() =>
      pasteObjects(this.session.doc, payload, { ...this.origin, offset, createdBy: this.userId }),
    );
    this.select(ids);
  }

  // --- gestures in detail ----------------------------------------------------------------------------------------

  private scheduleCommit(): void {
    if (this.commitTimer) return;
    this.commitTimer = setTimeout(() => {
      this.commitTimer = undefined;
      const g = this.gesture;
      if (g.kind === 'move') this.commitMove(g);
      if (g.kind === 'resize') this.commitResize(g);
    }, COMMIT_MS);
  }

  private commitMove(g: Extract<Gesture, { kind: 'move' }>): void {
    const dx = g.latest.x - g.committed.x;
    const dy = g.latest.y - g.committed.y;
    if (dx !== 0 || dy !== 0) {
      moveObjects(this.session.doc, g.ids, dx, dy, this.origin);
      g.committed = { ...g.latest };
    }
    this.showMovePreview(g);
  }

  private showMovePreview(g: Extract<Gesture, { kind: 'move' }>): void {
    this.view.setPreview({
      kind: 'move',
      ids: g.shown,
      dx: g.latest.x - g.committed.x,
      dy: g.latest.y - g.committed.y,
    });
  }

  private commitResize(g: Extract<Gesture, { kind: 'resize' }>): void {
    this.tryOperation(() => resizeObject(this.session.doc, g.id, g.box, this.origin));
  }

  /** After a move, objects dropped into a frame join it, and objects dragged out of their frame leave it. */
  private reparent(ids: string[]): void {
    this.session.doc.transact(() => {
      for (const id of ids) {
        const object = this.view.getObject(id);
        if (!object || object.type === 'connector') continue;
        const center = { x: object.x + object.w / 2, y: object.y + object.h / 2 };
        const frame = this.view.frameAt(center, this.view.withDescendants([id]));
        if (frame !== object.parentId)
          this.tryOperation(() => updateObject(this.session.doc, id, { parentId: frame }, this.origin));
      }
    }, this.session.localOrigin);
  }

  private finishCreate(g: Extract<Gesture, { kind: 'create' }>, event: PointerEvent): void {
    const dragged =
      Math.hypot(event.clientX - g.startScreen.x, event.clientY - g.startScreen.y) >= DRAG_THRESHOLD_PX * 2;
    const box = dragged ? rectBounds(g.start, g.current) : null;
    const useBox = box && box.maxX - box.minX >= 24 && box.maxY - box.minY >= 16;
    this.createAt(
      g.tool,
      g.start,
      '',
      useBox ? { x: box.minX, y: box.minY, w: box.maxX - box.minX, h: box.maxY - box.minY } : undefined,
    );
  }

  /** Creates an object (centred on `point` at its default size, or in `box`), selects it, and for text starts editing. */
  private createAt(tool: CreateTool, point: Point, text = '', box?: Box): void {
    if (!this.canEdit) return;
    const size = DEFAULT_SIZE[tool];
    const geometry = box ?? { x: point.x - size.w / 2, y: point.y - size.h / 2, w: size.w, h: size.h };
    const center = { x: geometry.x + geometry.w / 2, y: geometry.y + geometry.h / 2 };
    const type: ObjectType = tool;
    const id = this.step(() =>
      this.tryOperation(() =>
        createObject(
          this.session.doc,
          {
            type,
            ...geometry,
            text: tool === 'frame' && text === '' ? 'Frame' : text,
            color: tool === 'sticky' ? this.ui.getState().color : null,
            parentId: tool === 'frame' ? null : this.view.frameAt(center),
          },
          { ...this.origin, createdBy: this.userId },
        ),
      ),
    ); // creating is its own undo step, apart from typing into it
    if (!id) return;
    this.ui.setState({ tool: 'select', selection: [id] });
    if (tool === 'sticky' || tool === 'text') this.startEditing(id);
  }

  private finishConnect(g: Extract<Gesture, { kind: 'connect' }>): void {
    const to = this.connectableAt(g.current, g.from);
    const end = to ? this.centerOf(to) : g.current;
    if (Math.hypot(end.x - g.start.x, end.y - g.start.y) * this.view.getZoom() < 8 && !to) return; // a click, not a line
    const id = this.step(() =>
      this.tryOperation(() =>
        createObject(
          this.session.doc,
          {
            type: 'connector',
            x: g.start.x,
            y: g.start.y,
            w: end.x - g.start.x,
            h: end.y - g.start.y,
            text: '',
            from: g.from,
            to,
          },
          { ...this.origin, createdBy: this.userId },
        ),
      ),
    );
    if (id) this.ui.setState({ tool: 'select', selection: [id] });
  }

  private detectDoubleTap(event: PointerEvent, world: Point): void {
    const now = performance.now();
    const previous = this.lastTap;
    this.lastTap = { at: now, point: { x: event.clientX, y: event.clientY } };
    if (
      previous &&
      now - previous.at < 350 &&
      Math.hypot(event.clientX - previous.point.x, event.clientY - previous.point.y) < 24
    ) {
      this.lastTap = null;
      this.doubleClick(event, world);
    }
  }

  // --- helpers ---------------------------------------------------------------------------------------------------

  /** Drops ids nested inside another selected frame: moving the frame already moves them. */
  private topLevel(ids: string[]): string[] {
    const selected = new Set(ids);
    return ids.filter((id) => {
      const seen = new Set<string>();
      let parent = this.view.getObject(id)?.parentId ?? null;
      while (parent !== null && !seen.has(parent)) {
        if (selected.has(parent)) return false;
        seen.add(parent);
        parent = this.view.getObject(parent)?.parentId ?? null;
      }
      return true;
    });
  }

  private connectableAt(world: Point, exclude: string | null): string | null {
    const hit = this.view.hitTest(world, 8);
    if (!hit || hit === exclude) return null;
    return this.view.getObject(hit)?.type === 'connector' ? null : hit;
  }

  private centerOf(id: string): Point {
    const object = this.view.getObject(id) as BoardObject;
    return { x: object.x + object.w / 2, y: object.y + object.h / 2 };
  }

  private viewCenter(): Point {
    return this.view.toWorldPoint({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  }

  private handleAt(id: string, event: PointerEvent, radiusPx: number): Handle | null {
    const object = this.view.getObject(id);
    if (!object || object.type === 'connector') return null;
    const world = this.view.worldAt(event);
    const radius = radiusPx / this.view.getZoom();
    const points = handlePoints(object);
    return (
      HANDLES.find((handle) => Math.hypot(points[handle].x - world.x, points[handle].y - world.y) <= radius) ?? null
    );
  }

  private updateHoverCursor(event: PointerEvent, world: Point): void {
    const { tool, selection } = this.ui.getState();
    if (tool !== 'select') return;
    if (this.canEdit && selection.length === 1) {
      const handle = this.handleAt(selection[0] as string, event, 7);
      if (handle) {
        this.view.setCursorStyle(handleCursor(handle));
        return;
      }
    }
    this.view.setCursorStyle(this.view.hitTest(world, 6) ? 'move' : '');
  }

  /**
   * A discrete action (delete, colour, z-order, align, paste, create) is one undo step of its own, even right after
   * another one; only continuous input (typing, holding an arrow key) merges within the capture timeout.
   */
  private step<T>(work: () => T): T {
    return asOneUndoStep(this.session.undo, work);
  }

  private tryOperation<T>(operation: () => T): T | undefined {
    try {
      return operation();
    } catch (error) {
      if (error instanceof OperationError) return undefined; // e.g. the object was deleted by someone meanwhile
      throw error;
    }
  }

  /** Others see what this person has selected (outlined in their colour). At most 10 updates a second. */
  private publishSelection(): void {
    clearTimeout(this.selectionTimer);
    this.selectionTimer = setTimeout(() => {
      this.session.provider.setAwarenessField('selection', this.ui.getState().selection.slice(0, 200));
    }, 100);
  }

  // --- overlay -----------------------------------------------------------------------------------------------------

  private paintOverlay(ctx: CanvasRenderingContext2D, camera: Camera): void {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1f7a5c';
    const screenRect = (b: { minX: number; minY: number; maxX: number; maxY: number }) => {
      const a = toScreen(camera, { x: b.minX, y: b.minY });
      const c = toScreen(camera, { x: b.maxX, y: b.maxY });
      return { x: a.x, y: a.y, w: c.x - a.x, h: c.y - a.y };
    };
    const g = this.gesture;
    const moveOffset =
      g.kind === 'move' ? { x: g.latest.x - g.committed.x, y: g.latest.y - g.committed.y } : { x: 0, y: 0 };
    const boundsOf = (id: string) => {
      const item = this.view.getItem(id);
      if (!item) return null;
      let b = itemBounds(item);
      if (item.kind === 'frame') b = boxBounds(item); // outline the frame, not its title
      if (g.kind === 'resize' && g.id === id) b = boxBounds(g.box);
      const shift = g.kind === 'move' && g.shown.has(id) ? moveOffset : { x: 0, y: 0 };
      return { minX: b.minX + shift.x, minY: b.minY + shift.y, maxX: b.maxX + shift.x, maxY: b.maxY + shift.y };
    };

    // Other people's selections, dashed, in their colour.
    const awareness = this.session.provider.awareness;
    awareness?.getStates().forEach((state, clientId) => {
      if (clientId === awareness.clientID) return;
      const user = state.user as PresenceUser | undefined;
      const ids = Array.isArray(state.selection) ? (state.selection as unknown[]) : [];
      if (!user) return;
      ctx.strokeStyle = user.color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      for (const id of ids) {
        const b = typeof id === 'string' ? boundsOf(id) : null;
        if (!b) continue;
        const r = screenRect(b);
        ctx.strokeRect(r.x - 3, r.y - 3, r.w + 6, r.h + 6);
      }
      ctx.setLineDash([]);
    });

    // My selection.
    const { selection } = this.ui.getState();
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    const selected = selection.map(boundsOf).filter((b): b is NonNullable<typeof b> => b !== null);
    for (const b of selected) {
      const r = screenRect(b);
      ctx.strokeRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2);
    }
    if (selected.length > 1) {
      const all = unionBounds(selected);
      if (all) {
        const r = screenRect(all);
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(r.x - 6, r.y - 6, r.w + 12, r.h + 12);
        ctx.setLineDash([]);
      }
    }
    if (this.canEdit && selection.length === 1) {
      const object = this.view.getObject(selection[0] as string);
      const b = boundsOf(selection[0] as string);
      if (object && object.type !== 'connector' && b) {
        const box = { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
        const points = handlePoints(box);
        ctx.fillStyle = '#ffffff';
        for (const handle of HANDLES) {
          const p = toScreen(camera, points[handle]);
          ctx.fillRect(p.x - 4, p.y - 4, 8, 8);
          ctx.strokeRect(p.x - 4, p.y - 4, 8, 8);
        }
      }
    }

    if (g.kind === 'marquee') {
      const r = screenRect(rectBounds(g.start, g.current));
      ctx.fillStyle = `${accent}1a`;
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
    }
    if (g.kind === 'create') {
      const r = screenRect(rectBounds(g.start, g.current));
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.setLineDash([]);
    }
    if (g.kind === 'connect') {
      const a = toScreen(camera, g.start);
      const target = g.hover ? this.centerOf(g.hover) : g.current;
      const b = toScreen(camera, target);
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (g.hover) {
        const hb = boundsOf(g.hover);
        if (hb) {
          const r = screenRect(hb);
          ctx.strokeRect(r.x - 4, r.y - 4, r.w + 8, r.h + 8);
        }
      }
    }
  }
}

function rectBounds(a: Point, b: Point) {
  return { minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y), maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) };
}
