import { getObjects, type Theme } from '@mirro/shared';
import { useEffect, useRef, useState } from 'react';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import { download, type ExportFormat, exportBoard, exportFileName } from '../canvas/export';
import type { BoardSession } from './board-session';

const FORMATS: Array<{ format: ExportFormat; label: string; hint: string }> = [
  { format: 'png', label: 'PNG', hint: 'An image, sharp at twice the size on screen.' },
  { format: 'svg', label: 'SVG', hint: 'Vector: scales without blurring, text stays text.' },
  { format: 'pdf', label: 'PDF', hint: 'One page, ready to print or attach.' },
];

/**
 * Export (section 2, good to have; section 7): PNG, SVG or PDF of the whole board or the selection, in the light or
 * dark theme. Anyone who can open the board can export it.
 */
export function ExportDialog({
  session,
  canvas,
  boardName,
  onClose,
}: {
  session: BoardSession;
  canvas: CanvasHandle;
  boardName: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selection = canvas.ui.getState().selection;
  const [format, setFormat] = useState<ExportFormat>('png');
  const [scope, setScope] = useState<'board' | 'selection'>(selection.length > 0 ? 'selection' : 'board');
  const [theme, setTheme] = useState<Theme>(canvas.view.getTheme());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const empty = getObjects(session.doc).length === 0;

  useEffect(() => dialog.current?.showModal(), []);

  async function onExport() {
    setBusy(true);
    setError(null);
    try {
      const blob = await exportBoard(getObjects(session.doc), scope === 'selection' ? selection : null, format, theme);
      download(blob, exportFileName(scope === 'selection' ? `${boardName} selection` : boardName, format));
      dialog.current?.close();
    } catch (caught) {
      setError(caught instanceof Error ? `The export failed: ${caught.message}.` : 'The export failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby="export-heading"
      onClose={onClose}
      data-testid="export-dialog"
    >
      <div className="dialog-head">
        <h2 id="export-heading">Export</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={() => dialog.current?.close()}>
          ✕
        </button>
      </div>
      {empty ? (
        <p className="muted">The board is empty: there is nothing to export yet.</p>
      ) : (
        <form
          className="export-form"
          onSubmit={(event) => {
            event.preventDefault();
            void onExport();
          }}
        >
          <fieldset>
            <legend>Format</legend>
            {FORMATS.map((entry) => (
              <label key={entry.format} className="choice">
                <input
                  type="radio"
                  name="format"
                  value={entry.format}
                  checked={format === entry.format}
                  onChange={() => setFormat(entry.format)}
                />
                <span>
                  <strong>{entry.label}</strong> <span className="muted">{entry.hint}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend>What</legend>
            <label className="choice">
              <input type="radio" name="scope" checked={scope === 'board'} onChange={() => setScope('board')} />
              <span>The whole board</span>
            </label>
            <label className="choice">
              <input
                type="radio"
                name="scope"
                checked={scope === 'selection'}
                disabled={selection.length === 0}
                onChange={() => setScope('selection')}
              />
              <span>
                The selection{' '}
                <span className="muted">
                  {selection.length === 0
                    ? '(select objects first)'
                    : `(${selection.length} ${selection.length === 1 ? 'object' : 'objects'}, with what is inside frames)`}
                </span>
              </span>
            </label>
          </fieldset>
          <fieldset>
            <legend>Theme</legend>
            {(['light', 'dark'] as const).map((value) => (
              <label key={value} className="choice">
                <input type="radio" name="theme" checked={theme === value} onChange={() => setTheme(value)} />
                <span>{value === 'light' ? 'Light' : 'Dark'}</span>
              </label>
            ))}
          </fieldset>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="button primary" disabled={busy} data-testid="export-download">
            {busy ? 'Preparing…' : `Download ${format.toUpperCase()}`}
          </button>
        </form>
      )}
    </dialog>
  );
}
