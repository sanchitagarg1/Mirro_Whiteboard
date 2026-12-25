import {
  type BoardObject,
  bindTextCursor,
  deleteObjects,
  editText,
  FONT_SIZES,
  getObject,
  LIMITS,
  OperationError,
  paintFor,
  resizeObject,
  setText,
  type TextCursor,
  textEdit,
} from '@mirro/shared';
import type { BoardSession } from '../board/board-session';
import type { CanvasView } from '../canvas/canvas-view';
import { LINE_HEIGHT, TEXT_PADDING } from '../canvas/painter';

type EditableType = Exclude<BoardObject['type'], 'connector'>;

/** iOS zooms the whole page into a text field whose font is smaller than this; the editor scales instead. */
const MIN_CSS_FONT_PX = 16;

const LABELS: Record<EditableType, string> = {
  sticky: 'Sticky note text',
  rect: 'Rectangle text',
  ellipse: 'Ellipse text',
  text: 'Text',
  frame: 'Frame title',
};

interface Composition {
  /** The text when the composition started, and the caret then. */
  value: string;
  caret: number;
  /** The caret as a position in the shared text, so it can be found again after other people's edits. */
  anchor: TextCursor;
}

/**
 * Edits one object's text in place (section 7): a plain textarea laid exactly over the object, with the canvas's
 * font, size, padding and alignment, scaled with the zoom. Each keystroke becomes a minimal character-level change
 * to the object's Y.Text, placed at the caret, so two people can type in the same note. Remote edits update the
 * textarea at once and the caret stays on the same character. Ctrl+Z is the board's per-user undo.
 *
 * Framework-free and always in the DOM, so `open()` can focus it synchronously inside the tap or click that asked
 * for it: phones only show the keyboard for a focus that happens during the user's gesture.
 */
export class TextEditor {
  readonly element: HTMLTextAreaElement;
  private id: string | null = null;
  private type: EditableType | null = null;
  private cursor: TextCursor | null = null;
  private composition: Composition | null = null;
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly view: CanvasView,
    private readonly session: BoardSession,
    layer: HTMLElement,
    /** Asks the owner to stop editing (the owner then calls `close()`). */
    private readonly done: (refocusBoard: boolean) => void,
  ) {
    const element = document.createElement('textarea');
    element.className = 'text-editor';
    element.hidden = true;
    element.maxLength = LIMITS.text;
    element.dataset.testid = 'text-editor';
    element.setAttribute('aria-description', 'Escape or Ctrl+Enter to finish');
    layer.append(element);
    this.element = element;

    const listen = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void) => {
      element.addEventListener(type, handler);
      this.cleanups.push(() => element.removeEventListener(type, handler));
    };
    listen('input', (event) => {
      if (this.composition || (event as InputEvent).isComposing) return; // written when the composition ends
      this.writeLocal();
    });
    listen('beforeinput', (event) => {
      // Undo from the browser's menu or a phone gesture goes to the board's undo, like Ctrl+Z.
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault();
        if (event.inputType === 'historyUndo') this.session.history.undoStep();
        else this.session.history.redoStep();
      }
    });
    listen('keydown', (event) => this.onKeyDown(event));
    listen('compositionstart', () => this.startComposition());
    listen('compositionend', () => this.finishComposition());
    listen('blur', () => {
      if (this.id) this.done(false);
    });
    for (const type of ['keyup', 'pointerup', 'select', 'focus'] as const) listen(type, () => this.capture());

    this.cleanups.push(
      view.onObjectsChanged((ids) => {
        if (this.id && ids.has(this.id)) this.syncFromDoc();
      }),
      view.subscribeCamera(() => this.position()),
    );
  }

  get editingId(): string | null {
    return this.id;
  }

  /** Starts editing `id`; false if it cannot be edited (deleted, or a connector). */
  open(id: string): boolean {
    if (this.id === id) return true;
    if (this.id) this.close();
    const object = getObject(this.session.doc, id);
    if (!object || object.type === 'connector') return false;
    this.session.undo.stopCapturing(); // typing is its own undo step, apart from what came before
    this.id = id;
    this.type = object.type;
    this.cursor = bindTextCursor(this.session.doc, id);
    const element = this.element;
    element.value = object.text;
    element.dataset.type = object.type;
    element.setAttribute('aria-label', LABELS[object.type]);
    element.hidden = false;
    this.view.showForEditing(id);
    this.position();
    element.focus({ preventScroll: true });
    if (object.type === 'frame')
      element.select(); // a frame title is usually replaced
    else element.setSelectionRange(element.value.length, element.value.length);
    this.capture();
    return true;
  }

  /** Stops editing. An emptied text object disappears; a text object's height follows its content. */
  close(): void {
    const id = this.id;
    if (!id) return;
    if (this.composition) this.finishComposition();
    this.session.undo.stopCapturing();
    const contentHeight = this.type === 'text' ? this.measureContentHeight() : null;
    this.id = null;
    this.type = null;
    this.cursor = null;
    const element = this.element;
    element.hidden = true;
    if (document.activeElement === element) element.blur();

    const object = getObject(this.session.doc, id);
    if (object?.type !== 'text') return;
    const origin = { origin: this.session.localOrigin };
    if (object.text.trim() === '') {
      deleteObjects(this.session.doc, [id], origin);
    } else if (contentHeight !== null && Math.abs(contentHeight - object.h) > 1) {
      this.attempt(() =>
        resizeObject(this.session.doc, id, { x: object.x, y: object.y, w: object.w, h: contentHeight }, origin),
      );
    }
  }

  destroy(): void {
    this.id = null;
    for (const cleanup of this.cleanups) cleanup();
    this.element.remove();
  }

  // --- local edits -----------------------------------------------------------------------------------------------

  private onKeyDown(event: KeyboardEvent): void {
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (event.key === 'Escape' || (event.key === 'Enter' && (mod || this.type === 'frame'))) {
      event.preventDefault();
      this.done(true);
      return;
    }
    if (mod && !event.altKey && (key === 'z' || key === 'y')) {
      event.preventDefault(); // the browser's own textarea undo would fight the shared text
      if (this.composition) return;
      if (key === 'y' || event.shiftKey) this.session.history.redoStep();
      else this.session.history.undoStep();
    }
  }

  /** Writes the textarea's text to the shared text as one minimal change at the caret. */
  private writeLocal(): void {
    const id = this.id;
    if (!id) return;
    const element = this.element;
    const current = getObject(this.session.doc, id)?.text;
    if (current === undefined) return; // deleted meanwhile; syncFromDoc ends editing
    if (current !== element.value) {
      this.attempt(() =>
        setText(this.session.doc, id, element.value, { origin: this.session.localOrigin }, element.selectionEnd),
      );
    }
    this.capture();
    this.position();
  }

  private capture(): void {
    if (this.id && !this.composition) this.cursor?.capture(this.element.selectionStart, this.element.selectionEnd);
  }

  /**
   * Phone keyboards and Chinese or Japanese input compose a word before committing it. Changing the textarea during
   * a composition breaks it, so remote edits wait, and the word is written when the composition ends.
   */
  private startComposition(): void {
    const id = this.id;
    if (!id) return;
    const element = this.element;
    const anchor = bindTextCursor(this.session.doc, id);
    anchor.capture(element.selectionStart, element.selectionEnd);
    this.composition = { value: element.value, caret: element.selectionStart, anchor };
  }

  private finishComposition(): void {
    const composition = this.composition;
    this.composition = null;
    const id = this.id;
    if (!id) return;
    const current = getObject(this.session.doc, id)?.text;
    if (!composition || current === undefined || current === composition.value) {
      this.writeLocal(); // the usual case: nobody else changed this text meanwhile
      return;
    }
    // Someone else changed this text during the composition. Apply only this person's edit, shifted by whatever
    // they inserted or removed before it, so their change survives.
    const element = this.element;
    const edit = textEdit(composition.value, element.value, element.selectionEnd);
    let caret = element.selectionEnd;
    if (edit) {
      const shift = (composition.anchor.resolve()?.start ?? composition.caret) - composition.caret;
      const start = edit.start + shift;
      this.attempt(() => editText(this.session.doc, id, { ...edit, start }, { origin: this.session.localOrigin }));
      caret = start + edit.insert.length;
    }
    element.value = getObject(this.session.doc, id)?.text ?? element.value;
    element.setSelectionRange(caret, caret);
    this.capture();
    this.position();
  }

  // --- remote edits ----------------------------------------------------------------------------------------------

  /** The object changed (any source, including undo): show its text, keep the caret on its character. */
  private syncFromDoc(): void {
    const id = this.id;
    if (!id) return;
    const object = getObject(this.session.doc, id);
    if (!object) {
      this.done(document.activeElement === this.element); // deleted by someone else, or undone
      return;
    }
    if (!this.composition && object.text !== this.element.value) {
      const element = this.element;
      element.value = object.text;
      const selection = this.cursor?.resolve();
      if (selection && document.activeElement === element) element.setSelectionRange(selection.start, selection.end);
      this.capture();
    }
    this.position();
  }

  // --- layout ------------------------------------------------------------------------------------------------------

  /**
   * Lays the textarea over the object the way the painter draws its text. The textarea is sized in board units
   * (times `k`, see below) and scaled by the zoom, so it wraps exactly like the canvas at any zoom.
   */
  private position(): void {
    const id = this.id;
    const object = id ? getObject(this.session.doc, id) : undefined;
    const screen = id ? this.view.screenBoxOf(id) : undefined;
    if (!object || object.type === 'connector' || !screen) return;
    const zoom = this.view.getZoom();
    const fontSize = FONT_SIZES[object.type];
    const k = Math.max(1, MIN_CSS_FONT_PX / fontSize); // CSS pixels per board unit inside the editor
    const lineHeight = fontSize * LINE_HEIGHT;
    const isFrame = object.type === 'frame';
    const centred = object.type === 'rect' || object.type === 'ellipse';
    const padding = object.type === 'text' || isFrame ? 0 : TEXT_PADDING;
    // The frame title sits above the frame (painted with its bottom 6 units above the top edge).
    const box = isFrame
      ? { dx: 2, dy: -6 - lineHeight, w: Math.max(object.w - 4, 120), h: lineHeight }
      : { dx: 0, dy: 0, w: object.w, h: object.h };
    const role = object.type === 'sticky' ? 'sticky' : isFrame ? 'frame' : 'shape';

    const style = this.element.style;
    style.fontSize = `${fontSize * k}px`;
    style.fontWeight = isFrame ? '600' : '400';
    style.lineHeight = `${lineHeight * k}px`;
    style.width = `${box.w * k}px`;
    style.padding = `${padding * k}px`;
    style.textAlign = centred ? 'center' : 'left';
    style.whiteSpace = isFrame ? 'nowrap' : 'pre-wrap';
    style.color = paintFor(object.color, role, this.view.getTheme()).text;
    style.transform = `translate(${screen.x + box.dx * zoom}px, ${screen.y + box.dy * zoom}px) scale(${zoom / k})`;

    if (object.type === 'text') {
      style.height = `${Math.max(box.h, this.measureContentHeight()) * k}px`; // grows with its text
    } else if (centred) {
      // Centre the text block vertically, as the canvas does.
      style.paddingTop = '0px';
      style.paddingBottom = '0px';
      style.height = '0px';
      const content = this.element.scrollHeight;
      style.height = `${box.h * k}px`;
      style.paddingTop = `${Math.max(padding * k, (box.h * k - content) / 2)}px`;
      style.paddingBottom = `${padding * k}px`;
    } else {
      style.height = `${box.h * k}px`;
    }
  }

  /** The height of the current text in board units (at least one line). */
  private measureContentHeight(): number {
    const type = this.type;
    if (!type || this.element.hidden) return 0;
    const fontSize = FONT_SIZES[type];
    const k = Math.max(1, MIN_CSS_FONT_PX / fontSize);
    const style = this.element.style;
    const previous = style.height;
    style.height = '0px';
    const content = this.element.scrollHeight / k;
    style.height = previous;
    return Math.max(fontSize * LINE_HEIGHT, content);
  }

  private attempt(operation: () => unknown): void {
    try {
      operation();
    } catch (error) {
      if (!(error instanceof OperationError)) throw error; // e.g. deleted by someone else a moment ago
    }
  }
}
