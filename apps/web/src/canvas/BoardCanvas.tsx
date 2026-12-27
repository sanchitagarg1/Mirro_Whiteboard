import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BoardSession } from '../board/board-session';
import { BoardEditor } from '../editor/board-editor';
import { Toolbar } from '../editor/Toolbar';
import { createUiStore, type UiStore } from '../editor/ui-store';
import { preferences } from '../lib/storage';
import { CanvasView } from './canvas-view';
import { Minimap } from './minimap';

const MINIMAP_KEY = 'mirro.minimap';

/** The minimap starts on, except on phone-sized screens where the board needs the room; the choice is remembered. */
function initialMinimap(): boolean {
  const saved = preferences.get(MINIMAP_KEY);
  if (saved === 'on' || saved === 'off') return saved === 'on';
  return typeof window === 'undefined' || window.innerWidth >= 640;
}

interface Mounted {
  view: CanvasView;
  ui: UiStore;
  editor: BoardEditor;
}

/** What the page around the canvas may use: the camera and the selection (the AI panel, step 26). */
export interface CanvasHandle {
  view: CanvasView;
  ui: UiStore;
}

/** Mounts the framework-free CanvasView and adds the small amount of UI around it. */
export function BoardCanvas({
  session,
  canEdit,
  userId,
  onReady,
  onCluster,
  onTemplates,
}: {
  session: BoardSession;
  canEdit: boolean;
  userId: string | null;
  /** Called with the mounted canvas, and with null when it goes away. */
  onReady?: (handle: CanvasHandle | null) => void;
  /** Asks the AI to cluster these stickies (the toolbar's button for a selection of stickies). */
  onCluster?: (stickyIds: string[]) => void;
  /** Opens the templates (offered on an empty board to people who can edit). */
  onTemplates?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState<Mounted | null>(null);
  const [minimap, setMinimap] = useState(initialMinimap);
  const toggleMinimap = () => {
    setMinimap((shown) => {
      preferences.set(MINIMAP_KEY, shown ? 'off' : 'on');
      return !shown;
    });
  };

  useEffect(() => {
    if (!hostRef.current || !textLayerRef.current) return;
    const view = new CanvasView(hostRef.current, session);
    const ui = createUiStore();
    const editor = new BoardEditor(view, session, ui, { canEdit, userId, textLayer: textLayerRef.current });
    setMounted({ view, ui, editor });
    onReady?.({ view, ui });
    return () => {
      onReady?.(null);
      editor.destroy();
      view.destroy();
      setMounted(null);
    };
  }, [session, canEdit, userId, onReady]);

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
          <Toolbar editor={mounted.editor} ui={mounted.ui} session={session} canEdit={canEdit} onCluster={onCluster} />
          <EmptyState view={mounted.view} canEdit={canEdit} onTemplates={onTemplates} />
          {minimap && <MinimapPanel view={mounted.view} />}
          <ZoomControls view={mounted.view} minimap={minimap} onToggleMinimap={toggleMinimap} />
        </>
      )}
    </div>
  );
}

function MinimapPanel({ view }: { view: CanvasView }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const created = new Minimap(view, ref.current);
    return () => created.destroy();
  }, [view]);
  // Hidden from screen readers: a visual shortcut only; Fit and the zoom buttons do the same from the keyboard.
  return (
    <div className="minimap" aria-hidden="true">
      <canvas ref={ref} data-testid="minimap" />
    </div>
  );
}

function ZoomControls({
  view,
  minimap,
  onToggleMinimap,
}: {
  view: CanvasView;
  minimap: boolean;
  onToggleMinimap: () => void;
}) {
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
        <button
          type="button"
          onClick={onToggleMinimap}
          aria-pressed={minimap}
          aria-label="Minimap"
          title={minimap ? 'Hide the minimap' : 'Show the minimap'}
        >
          Map
        </button>
      </div>
    </div>
  );
}

const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

function EmptyState({ view, canEdit, onTemplates }: { view: CanvasView; canEdit: boolean; onTemplates?: () => void }) {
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
      {canEdit && onTemplates && (
        <button
          type="button"
          className="button primary empty-templates"
          onClick={onTemplates}
          data-testid="empty-templates"
        >
          Start from a template
        </button>
      )}
    </div>
  );
}
