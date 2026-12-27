import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';
import { type CanvasSource, CanvasView } from '../canvas/canvas-view';
import { friendlyError } from '../lib/errors';
import { listVersions, restoreVersion, saveVersion, type Version, versionLabel, versionState } from '../lib/versions';

/** A version shown read-only on a canvas: a document with no connection and no cursors. */
function staticBoard(state: Uint8Array): CanvasSource & { destroy(): void } {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return {
    doc,
    subscribe: () => () => undefined,
    getSnapshot: () => ({ state: 'live' }),
    provider: { awareness: null, setAwarenessField: () => undefined },
    destroy: () => doc.destroy(),
  };
}

/**
 * Version history (section 5): automatic versions, named ones, and the board as it was before each restore. Anyone
 * who can open the board previews them read-only; editors and owners save named versions and restore. A restore is
 * one forward edit everyone sees at once, and the board as it was is kept as a version, so it can be undone.
 */
export function HistoryPanel({
  boardId,
  token,
  canEdit,
  onCatchUp,
  onClose,
}: {
  boardId: string;
  token: string | null;
  canEdit: boolean;
  /** Opens "Catch me up": what changed since this person's last visit, worked out from these versions. */
  onCatchUp: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const previewHost = useRef<HTMLDivElement>(null);
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [selected, setSelected] = useState<Version | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setVersions((await listVersions(boardId, token)).versions);
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }, [boardId, token]);

  useEffect(() => {
    dialog.current?.show(); // in the side panel, beside the board (not modal)
    void load();
  }, [load]);

  // Draws the selected version, read-only, with the same renderer as the board.
  useEffect(() => {
    if (!selected || !previewHost.current) return;
    let cancelled = false;
    let cleanup: () => void = () => undefined;
    versionState(boardId, token, selected.id)
      .then((state) => {
        if (cancelled || !previewHost.current) return;
        const board = staticBoard(state);
        const view = new CanvasView(previewHost.current, board);
        cleanup = () => {
          view.destroy();
          board.destroy();
        };
      })
      .catch((caught: unknown) => setError(friendlyError(caught)));
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [boardId, token, selected]);

  async function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    setError(null);
    try {
      const { version } = await saveVersion(boardId, token, String(new FormData(form).get('name') ?? ''));
      form.reset();
      setNotice(`Saved "${version.name}".`);
      await load();
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }

  async function onRestore(version: Version) {
    if (!window.confirm(`Restore "${versionLabel(version)}"? The board as it is now is kept as a version.`)) return;
    setError(null);
    try {
      await restoreVersion(boardId, token, version.id);
      setNotice(`Restored "${versionLabel(version)}". Everyone on the board sees it now.`);
      setSelected(null);
      await load();
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }

  return (
    <dialog ref={dialog} className="dialog history" aria-labelledby="history-heading" onClose={onClose}>
      <div className="dialog-head">
        <h2 id="history-heading">Version history</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={() => dialog.current?.close()}>
          ✕
        </button>
      </div>
      <p className="history-catch-up">
        <span className="muted">Only what changed since your last visit:</span>
        <button
          type="button"
          className="button compact"
          data-testid="history-catch-up"
          onClick={onCatchUp} // the side panel switches to it
        >
          Catch me up
        </button>
      </p>
      {canEdit && (
        <form className="inline-form" onSubmit={onSave}>
          <label>
            Name this version
            <input name="name" required maxLength={80} placeholder="Before the workshop" />
          </label>
          <button className="button" type="submit">
            Save version
          </button>
        </form>
      )}
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="history-body">
        <ul className="version-list" aria-label="Versions">
          {versions?.length === 0 && <li className="muted">No versions yet. They are saved as the board changes.</li>}
          {versions?.map((version) => (
            <li key={version.id}>
              <button
                type="button"
                className="version"
                aria-pressed={selected?.id === version.id}
                onClick={() => setSelected(version)}
              >
                <strong>{versionLabel(version)}</strong>
                <span className="muted">
                  {new Date(version.createdAt).toLocaleString()}
                  {version.createdByName ? ` · ${version.createdByName}` : ''}
                  {version.objectCount !== null ? ` · ${version.objectCount} objects` : ''}
                </span>
              </button>
            </li>
          ))}
        </ul>
        <section className="version-preview" aria-label="Preview">
          {selected ? (
            <>
              <div className="preview-head">
                <span>
                  Preview of <strong>{versionLabel(selected)}</strong> (read-only)
                </span>
                {canEdit && (
                  <button type="button" className="button primary" onClick={() => void onRestore(selected)}>
                    Restore this version
                  </button>
                )}
              </div>
              <div
                ref={previewHost}
                key={selected.id}
                className="preview-canvas canvas-host"
                data-testid="version-preview"
              />
            </>
          ) : (
            <p className="muted">Choose a version to see it.</p>
          )}
        </section>
      </div>
    </dialog>
  );
}
