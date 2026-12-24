import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BoardSession } from '../board/board-session';
import { BoardEditor } from '../editor/board-editor';
import { Toolbar } from '../editor/Toolbar';
import { createUiStore, type UiStore } from '../editor/ui-store';
import { CanvasView } from './canvas-view';

interface Mounted {
  view: CanvasView;
  ui: UiStore;
  editor: BoardEditor;
}

/** Mounts the framework-free CanvasView and adds the small amount of UI around it. */
export function BoardCanvas({
  session,
  canEdit,
  userId,
}: {
  session: BoardSession;
  canEdit: boolean;
  userId: string | null;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState<Mounted | null>(null);

  useEffect(() => {
    if (!hostRef.current || !textLayerRef.current) return;
    const view = new CanvasView(hostRef.current, session);
    const ui = createUiStore();
    const editor = new BoardEditor(view, session, ui, { canEdit, userId, textLayer: textLayerRef.current });
    setMounted({ view, ui, editor });
    return () => {
      editor.destroy();
      view.destroy();
      setMounted(null);
    };
  }, [session, canEdit, userId]);

  return (
    <div className="canvas-frame">
      <div
        ref={hostRef}
        className="canvas-host"
        role="application"
        aria-label={
          canEdit
            ? 'Board canvas. Tools: V select, N sticky note, R rectangle, O ellipse, T text, C connector, F frame. Scroll to pan, Ctrl and scroll to zoom. Arrow keys move the selection, Enter edits its text. The objects are listed for screen readers after it.'
            : 'Board canvas, view only. Scroll to pan, Ctrl and scroll to zoom. The objects are listed for screen readers after it.'
        }
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the canvas must take focus for keyboard pan and zoom
        tabIndex={0}
        data-testid="canvas"
      />
      {/* Holds the text editor's textarea, above the canvas; outside it, so typing never triggers board shortcuts. */}
      <div ref={textLayerRef} className="text-layer" />
      {mounted && (
        <>
          <Toolbar editor={mounted.editor} ui={mounted.ui} session={session} canEdit={canEdit} />
          <EmptyState view={mounted.view} canEdit={canEdit} />
          <ZoomControls view={mounted.view} />
        </>
      )}
    </div>
  );
}

function ZoomControls({ view }: { view: CanvasView }) {
  const zoom = useSyncExternalStore(view.subscribeCamera, () => view.getCamera().zoom);
  const count = useSyncExternalStore(view.subscribeObjectCount, view.getObjectCount);
  return (
    <div className="canvas-controls">
      <span className="muted object-count" data-testid="object-count">
        {count === 0 ? 'No objects yet.' : `${count} object${count === 1 ? '' : 's'} on this board.`}
      </span>
      <div className="zoom-controls" role="toolbar" aria-label="Zoom">
        <button type="button" onClick={() => view.zoomBy(0.8)} aria-label="Zoom out" title="Zoom out (Ctrl -)">
          −
        </button>
        <button
          type="button"
          onClick={() => view.resetZoom()}
          title="Reset to 100% (Ctrl 0)"
          className="zoom-level"
          data-testid="zoom-level"
        >
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" onClick={() => view.zoomBy(1.25)} aria-label="Zoom in" title="Zoom in (Ctrl +)">
          +
        </button>
        <button
          type="button"
          onClick={() => view.zoomToFit()}
          aria-label="Show everything"
          title="Show everything (Shift 1)"
        >
          Fit
        </button>
      </div>
    </div>
  );
}

const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

function EmptyState({ view, canEdit }: { view: CanvasView; canEdit: boolean }) {
  const count = useSyncExternalStore(view.subscribeObjectCount, view.getObjectCount);
  if (count > 0) return null;
  const touch = coarsePointer();
  let hint = 'You can view this board. Objects appear here as soon as someone adds them.';
  if (canEdit && touch) {
    hint =
      'Tap the sticky note tool above, then tap the board. Double-tap a note to type in it; two fingers pan and zoom.';
  } else if (canEdit) {
    hint =
      'Pick a tool above, or press N and click to add a sticky note. Double-click anywhere adds one too; double-click a note to type in it.';
  }
  return (
    <div className="canvas-empty" aria-live="polite">
      <h2>This board is empty</h2>
      <p className="muted">{hint}</p>
    </div>
  );
}
