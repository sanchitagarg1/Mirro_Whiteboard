import { SHARE_LINK_ROLES, type ShareLinkRole } from '@mirro/shared';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { copyText } from '../lib/clipboard';
import { friendlyError } from '../lib/errors';
import { useQrCode } from '../lib/qr';
import {
  createShareLink,
  listShareLinks,
  ROLE_LABELS,
  revokeShareLink,
  type ShareLink,
  setShareLinkRole,
} from '../lib/workspaces';

const EXPIRY_CHOICES: Array<{ days: number | null; label: string }> = [
  { days: null, label: 'Never expires' },
  { days: 1, label: 'Expires in 1 day' },
  { days: 7, label: 'Expires in 7 days' },
  { days: 30, label: 'Expires in 30 days' },
];

/**
 * Share links (section 5): anyone with one opens the board with its role, signed in or as a guest who types a name.
 * Only a fingerprint of the token is stored, so a new link is shown once; changing a link's role or revoking it
 * applies at once to everyone who joined through it.
 */
export function ShareLinks({ boardId }: { boardId: string }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const qr = useQrCode(fresh);

  const load = useCallback(async () => {
    try {
      setLinks((await listShareLinks(boardId)).links);
    } catch (caught) {
      setError(friendlyError(caught));
    }
  }, [boardId]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (change: () => Promise<unknown>) => {
    setError(null);
    try {
      await change();
    } catch (caught) {
      setError(friendlyError(caught));
    }
    await load();
  };

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const days = String(fields.get('expiry') ?? '');
    await run(async () => {
      const { url } = await createShareLink(boardId, fields.get('role') as ShareLinkRole, days ? Number(days) : null);
      setFresh(`${window.location.origin}${url}`); // relative from the server: this page's own host (section 3)
      setCopied(null);
    });
  }

  const live = links?.filter((link) => !link.revokedAt) ?? [];

  return (
    <section aria-labelledby="links-heading">
      <h3 id="links-heading">Share links</h3>
      <form className="inline-form" onSubmit={onCreate}>
        <label>
          Anyone with the link
          <select name="role" defaultValue="editor">
            {SHARE_LINK_ROLES.map((role) => (
              <option key={role} value={role}>
                {ROLE_LABELS[role].toLowerCase()}
              </option>
            ))}
          </select>
        </label>
        <label>
          Expiry
          <select name="expiry" defaultValue="">
            {EXPIRY_CHOICES.map((choice) => (
              <option key={choice.label} value={choice.days ?? ''}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        <button className="button" type="submit">
          Create link
        </button>
      </form>

      {fresh && (
        <div className="fresh-link" data-testid="new-share-link">
          <p className="muted">
            Copy it now: for safety only a fingerprint is kept, so this link cannot be shown again.
          </p>
          <div className="fresh-link-row">
            <input readOnly value={fresh} aria-label="New share link" onFocus={(event) => event.target.select()} />
            <button
              type="button"
              className="button primary"
              onClick={async () => setCopied((await copyText(fresh)) ? 'yes' : 'failed')}
            >
              {copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Select and copy it' : 'Copy'}
            </button>
          </div>
          {qr && <img className="qr" src={qr} alt="QR code to open this link on a phone" width={140} height={140} />}
        </div>
      )}

      {live.length > 0 && (
        <ul className="member-list" aria-label="Active share links">
          {live.map((link) => (
            <li key={link.id} className="member-row">
              <span className="member-name">
                <span>
                  {link.joined} joined{link.createdBy ? ` · made by ${link.createdBy}` : ''}
                </span>
                <span className="muted member-email">
                  {link.expiresAt ? `Expires ${new Date(link.expiresAt).toLocaleString()}` : 'Never expires'}
                </span>
              </span>
              <select
                aria-label="Role for people with this link"
                value={link.role}
                onChange={(event) =>
                  void run(() => setShareLinkRole(boardId, link.id, event.target.value as ShareLinkRole))
                }
              >
                {SHARE_LINK_ROLES.map((role) => (
                  <option key={role} value={role}>
                    {ROLE_LABELS[role]}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="button subtle"
                onClick={() => void run(() => revokeShareLink(boardId, link.id))}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
