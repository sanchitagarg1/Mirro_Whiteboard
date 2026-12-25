import { type AlignMode, getObject, OBJECT_COLORS, type ObjectColor, paintFor } from '@mirro/shared';
import { type CSSProperties, type ReactNode, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import type { BoardSession } from '../board/board-session';
import type { BoardEditor } from './board-editor';
import type { Tool, UiStore } from './ui-store';

const ALIGN: Array<{ mode: AlignMode; label: string; keys: string; icon: ReactNode }> = [
  {
    mode: 'left',
    label: 'Align left',
    keys: 'Alt A',
    icon: (
      <>
        <path d="M4 3v14" />
        <rect x="7" y="5" width="9" height="3" rx="1" />
        <rect x="7" y="12" width="5" height="3" rx="1" />
      </>
    ),
  },
  {
    mode: 'center',
    label: 'Align centres',
    keys: 'Alt H',
    icon: (
      <>
        <path d="M10 3v14" />
        <rect x="5" y="5" width="10" height="3" rx="1" />
        <rect x="7" y="12" width="6" height="3" rx="1" />
      </>
    ),
  },
  {
    mode: 'right',
    label: 'Align right',
    keys: 'Alt D',
    icon: (
      <>
        <path d="M16 3v14" />
        <rect x="4" y="5" width="9" height="3" rx="1" />
        <rect x="8" y="12" width="5" height="3" rx="1" />
      </>
    ),
  },
  {
    mode: 'top',
    label: 'Align top',
    keys: 'Alt W',
    icon: (
      <>
        <path d="M3 4h14" />
        <rect x="5" y="7" width="3" height="9" rx="1" />
        <rect x="12" y="7" width="3" height="5" rx="1" />
      </>
    ),
  },
  {
    mode: 'middle',
    label: 'Align middles',
    keys: 'Alt V',
    icon: (
      <>
        <path d="M3 10h14" />
        <rect x="5" y="5" width="3" height="10" rx="1" />
        <rect x="12" y="7" width="3" height="6" rx="1" />
      </>
    ),
  },
  {
    mode: 'bottom',
    label: 'Align bottom',
    keys: 'Alt S',
    icon: (
      <>
        <path d="M3 16h14" />
        <rect x="5" y="4" width="3" height="9" rx="1" />
        <rect x="12" y="8" width="3" height="5" rx="1" />
      </>
    ),
  },
  {
    mode: 'distribute-horizontal',
    label: 'Space evenly across',
    keys: 'Alt Shift H',
    icon: (
      <>
        <path d="M3 3v14M17 3v14" />
        <rect x="8" y="6" width="4" height="8" rx="1" />
      </>
    ),
  },
  {
    mode: 'distribute-vertical',
    label: 'Space evenly down',
    keys: 'Alt Shift V',
    icon: (
      <>
        <path d="M3 3h14M3 17h14" />
        <rect x="6" y="8" width="8" height="4" rx="1" />
      </>
    ),
  },
];

const TOOLS: Array<{ tool: Tool; label: string; key: string; icon: ReactNode; edit: boolean }> = [
  { tool: 'select', label: 'Select', key: 'V', edit: false, icon: <path d="M5 3l12 7-5 1.5L9.5 17z" /> },
  {
    tool: 'hand',
    label: 'Pan',
    key: 'H',
    edit: false,
    icon: (
      <path d="M7 11V5.5a1.5 1.5 0 013 0V10m0-4.5a1.5 1.5 0 013 0V10m0-3a1.5 1.5 0 013 0v5.5a5.5 5.5 0 01-5.5 5.5h-.5a5 5 0 01-4.2-2.3L4 12.4a1.4 1.4 0 012.2-1.7L7 11.5" />
    ),
  },
  { tool: 'sticky', label: 'Sticky note', key: 'N', edit: true, icon: <path d="M4 4h12v8l-4 4H4zM12 16v-4h4" /> },
  {
    tool: 'rect',
    label: 'Rectangle',
    key: 'R',
    edit: true,
    icon: <rect x="3.5" y="5.5" width="13" height="9" rx="1" />,
  },
  { tool: 'ellipse', label: 'Ellipse', key: 'O', edit: true, icon: <ellipse cx="10" cy="10" rx="6.5" ry="4.5" /> },
  { tool: 'text', label: 'Text', key: 'T', edit: true, icon: <path d="M5 5h10M10 5v11M7.5 16h5" /> },
  { tool: 'connector', label: 'Connector', key: 'C', edit: true, icon: <path d="M4.5 15.5L15.5 4.5M11 4.5h4.5V9" /> },
  { tool: 'frame', label: 'Frame', key: 'F', edit: true, icon: <path d="M6 3v14M14 3v14M3 6h14M3 14h14" /> },
];

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </g>
    </svg>
  );
}

function useUndoState(session: BoardSession) {
  const undo = session.undo;
  const subscribe = (notify: () => void) => {
    const events = ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const;
    for (const event of events) undo.on(event, notify);
    return () => {
      for (const event of events) undo.off(event, notify);
    };
  };
  const canUndo = useSyncExternalStore(subscribe, () => undo.canUndo());
  const canRedo = useSyncExternalStore(subscribe, () => undo.canRedo());
  return { canUndo, canRedo };
}

/** The floating toolbar: tools, colours for the selection, undo and redo, z-order and delete (section 7). */
export function Toolbar({
  editor,
  ui,
  session,
  canEdit,
  onCluster,
}: {
  editor: BoardEditor;
  ui: UiStore;
  session: BoardSession;
  canEdit: boolean;
  onCluster?: (stickyIds: string[]) => void;
}) {
  const tool = useStore(ui, (state) => state.tool);
  const color = useStore(ui, (state) => state.color);
  const selected = useStore(ui, (state) => state.selection.length);
  const selectedStickies = useStore(ui, (state) => selectedStickyIds(session, state.selection).length);
  const { canUndo, canRedo } = useUndoState(session);

  return (
    <div
      className="toolbar"
      role="toolbar"
      aria-label="Board tools"
      data-testid="toolbar"
      // A mouse or touch press must not take keyboard focus from the board (Delete, arrows and Ctrl+Z keep working).
      // Keyboard users can still Tab to every button.
      onMouseDown={(event) => event.preventDefault()}
    >
      <div className="toolbar-group">
        {TOOLS.filter((entry) => canEdit || !entry.edit).map((entry) => (
          <button
            key={entry.tool}
            type="button"
            className="tool-button"
            aria-pressed={tool === entry.tool}
            aria-label={`${entry.label} (${entry.key})`}
            title={`${entry.label} (${entry.key})`}
            data-tool={entry.tool}
            onClick={() => ui.setState({ tool: entry.tool })}
          >
            <Icon>{entry.icon}</Icon>
          </button>
        ))}
      </div>
      {canEdit && (
        <>
          <fieldset className="toolbar-group swatches">
            <legend className="visually-hidden">Colour</legend>
            {OBJECT_COLORS.map((name: ObjectColor) => (
              <button
                key={name}
                type="button"
                className="swatch"
                aria-pressed={color === name}
                aria-label={`Colour ${name}`}
                title={selected > 0 ? `Make the selection ${name}` : `New sticky notes: ${name}`}
                // Both theme colours; the stylesheet picks one, so a theme switch needs no re-render.
                style={
                  {
                    '--swatch-light': paintFor(name, 'sticky', 'light').fill,
                    '--swatch-dark': paintFor(name, 'sticky', 'dark').fill,
                  } as CSSProperties
                }
                onClick={() => editor.applyColor(name)}
              />
            ))}
          </fieldset>
          <div className="toolbar-group">
            <button
              type="button"
              className="tool-button"
              disabled={!canUndo}
              onClick={() => editor.undo()}
              aria-label="Undo (Ctrl Z)"
              title="Undo (Ctrl Z)"
            >
              <Icon>
                <path d="M7 5L3.5 8.5 7 12M4 8.5h7.5a4.5 4.5 0 010 9H9" />
              </Icon>
            </button>
            <button
              type="button"
              className="tool-button"
              disabled={!canRedo}
              onClick={() => editor.redo()}
              aria-label="Redo (Ctrl Shift Z)"
              title="Redo (Ctrl Shift Z)"
            >
              <Icon>
                <path d="M13 5l3.5 3.5L13 12M16 8.5H8.5a4.5 4.5 0 000 9H11" />
              </Icon>
            </button>
          </div>
          <div className="toolbar-group">
            <button
              type="button"
              className="tool-button"
              disabled={selected === 0}
              onClick={() => editor.reorder('front')}
              aria-label="Bring to front (])"
              title="Bring to front (])"
            >
              <Icon>
                <rect x="7.5" y="7.5" width="9" height="9" rx="1" fill="currentColor" />
                <path d="M3.5 12.5v-9h9" />
              </Icon>
            </button>
            <button
              type="button"
              className="tool-button"
              disabled={selected === 0}
              onClick={() => editor.reorder('back')}
              aria-label="Send to back ([)"
              title="Send to back ([)"
            >
              <Icon>
                <rect x="3.5" y="3.5" width="9" height="9" rx="1" fill="currentColor" />
                <path d="M16.5 7.5v9h-9" />
              </Icon>
            </button>
            <button
              type="button"
              className="tool-button"
              disabled={selected === 0}
              onClick={() => editor.deleteSelection()}
              aria-label="Delete (Del)"
              title="Delete (Del)"
            >
              <Icon>
                <path d="M4 6h12M8 6V4h4v2M6 6l1 10h6l1-10" />
              </Icon>
            </button>
          </div>
          {onCluster && selectedStickies >= 2 && (
            <div className="toolbar-group">
              <button
                type="button"
                className="tool-button text-button"
                onClick={() => onCluster(selectedStickyIds(session, ui.getState().selection))}
                title={`Group the ${selectedStickies} selected sticky notes into themes with the AI`}
                data-testid="cluster-selection"
              >
                Cluster with AI
              </button>
            </div>
          )}
          {selected >= 2 && (
            // Shown only for a multiple selection, so the toolbar stays short the rest of the time.
            <div className="toolbar-group" data-testid="align-tools">
              {ALIGN.map((entry) => {
                const distribute = entry.mode.startsWith('distribute');
                return (
                  <button
                    key={entry.mode}
                    type="button"
                    className="tool-button"
                    disabled={distribute && selected < 3}
                    onClick={() => editor.align(entry.mode)}
                    aria-label={`${entry.label} (${entry.keys})`}
                    title={`${entry.label} (${entry.keys})${distribute ? ', three or more objects' : ''}`}
                  >
                    <Icon>{entry.icon}</Icon>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The sticky notes among the selected objects (the AI clusters stickies only). */
export function selectedStickyIds(session: BoardSession, selection: readonly string[]): string[] {
  return selection.filter((id) => getObject(session.doc, id)?.type === 'sticky');
}
