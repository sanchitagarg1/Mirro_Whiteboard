import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useState } from 'react';
import { preferences } from '../lib/storage';

const WIDTH_KEY = 'mirro.sidebar-width';
const MIN = 320;
const DEFAULT = 400;
const STEP = 24;
/** At most half the window. */
const maxWidth = () => Math.max(MIN, Math.floor(window.innerWidth / 2));
const clamp = (width: number) => Math.min(Math.max(Math.round(width), MIN), maxWidth());

function storedWidth(): number {
  const stored = Number(preferences.get(WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 ? stored : DEFAULT;
}

/**
 * The board's side panel (step 39): AI, comments, notifications, templates, sessions, history and catch-up all open
 * here, docked to the right edge beside the canvas (which narrows, so the minimap and zoom controls move with it)
 * instead of floating over it. Its left edge drags to resize it (and responds to the arrow keys), from 320 px to
 * half the window; the width is remembered in this browser. On phones it is a bottom sheet over the board.
 */
export function Sidebar({ children }: { children: ReactNode }) {
  const [width, setWidth] = useState(() => clamp(storedWidth()));
  const [dragging, setDragging] = useState(false);

  // Keep within half the window when the window shrinks.
  useEffect(() => {
    const onResize = () => setWidth((current) => clamp(current));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const commit = (next: number) => {
    const clamped = clamp(next);
    setWidth(clamped);
    preferences.set(WIDTH_KEY, String(clamped));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setWidth(clamp(window.innerWidth - event.clientX));
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return;
    setDragging(false);
    commit(window.innerWidth - event.clientX);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const change = { ArrowLeft: STEP, ArrowRight: -STEP }[event.key];
    if (change !== undefined) {
      event.preventDefault();
      commit(width + change);
    } else if (event.key === 'Home') {
      event.preventDefault();
      commit(MIN);
    } else if (event.key === 'End') {
      event.preventDefault();
      commit(maxWidth());
    }
  };

  return (
    <div
      className={`sidebar${dragging ? ' resizing' : ''}`}
      style={{ '--sidebar-width': `${width}px` } as CSSProperties}
      data-testid="sidebar"
    >
      {/* A focusable separator is a widget (WAI-ARIA window splitter): it takes the arrow keys. */}
      {/* biome-ignore lint/a11y/useSemanticElements: an <hr> cannot be focused or dragged */}
      <div
        className="sidebar-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the side panel"
        aria-valuemin={MIN}
        aria-valuemax={maxWidth()}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDragging(false)}
        onKeyDown={onKeyDown}
        data-testid="sidebar-resize"
      />
      <div className="sidebar-content">{children}</div>
    </div>
  );
}
