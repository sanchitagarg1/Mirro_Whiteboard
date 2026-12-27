import { TEMPLATES, type TemplateId } from '@mirro/shared';
import { useEffect, useRef } from 'react';

/** Templates (section 2, good to have): a retrospective and a user journey, added near the view. */
export function TemplatesDialog({ onApply, onClose }: { onApply: (id: TemplateId) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.show(), []); // in the side panel, beside the board (not modal)
  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby="templates-heading"
      onClose={onClose}
      data-testid="templates-dialog"
    >
      <div className="dialog-head">
        <h2 id="templates-heading">Templates</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={() => dialog.current?.close()}>
          ✕
        </button>
      </div>
      <p className="muted">Added next to what you are looking at, as one change: Ctrl+Z removes it.</p>
      <ul className="templates">
        {TEMPLATES.map((template) => (
          <li key={template.id} className="template">
            <div>
              <strong>{template.name}</strong>
              <p className="muted template-description">{template.description}</p>
            </div>
            <button
              type="button"
              className="button primary compact"
              data-testid={`template-${template.id}`}
              onClick={() => {
                onApply(template.id);
                dialog.current?.close();
              }}
            >
              Add to board
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
