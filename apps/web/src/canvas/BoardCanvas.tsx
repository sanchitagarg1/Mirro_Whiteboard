import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { BoardSession } from '../board/board-session';
import { CanvasView } from './canvas-view';

/** Mounts the framework-free CanvasView and adds the small amount of UI around it. */
export function BoardCanvas({ session, canEdit }: { session: BoardSession; canEdit: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<CanvasView | null>(null);

  useEffect(() => {
    if (!hostRef.current) return;
    const created = new CanvasView(hostRef.current, session);
    setView(created);
    return () => created.destroy();
  }, [session]);

  return (
    <div className="canvas-frame">
      <div
        ref={hostRef}
        className="canvas-host"
        role="application"
        aria-label="Board canvas. Scroll to pan, Ctrl and scroll to zoom. The objects are listed for screen readers after it."
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the canvas must take focus for keyboard pan and zoom
        tabIndex={0}
        data-testid="canvas"
      />
      {view && <EmptyState view={view} canEdit={canEdit} />}
      {view && <ZoomControls view={view} />}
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

function EmptyState({ view, canEdit }: { view: CanvasView; canEdit: boolean }) {
  const count = useSyncExternalStore(view.subscribeObjectCount, view.getObjectCount);
  if (count > 0) return null;
  return (
    <div className="canvas-empty" aria-live="polite">
      <h2>This board is empty</h2>
      <p className="muted">
        {canEdit
          ? 'Drawing tools arrive in the next build step. Objects added through the API appear here live.'
          : 'Objects appear here as soon as someone adds them.'}
      </p>
    </div>
  );
}
