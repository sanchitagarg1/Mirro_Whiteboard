import type { CatchUpChange, CatchUpInfo, CatchUpItem, ObjectChange } from '@mirro/shared';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { BoardSession } from './board-session';

/**
 * "Catch me up" (section 6, extra): what changed on the board since this person last left it, worked out by the
 * server from the version history. Read once when the board first goes live (and again when the panel opens); a
 * toast offers it when something changed, and the panel lists it with links that show each object.
 */
export function useCatchUp(session: BoardSession | null, boardId: string, token: string | null) {
  const [info, setInfo] = useState<CatchUpInfo | null>(null);
  const refresh = useCallback(
    () =>
      api<CatchUpInfo>(`/api/boards/${boardId}/catch-up`, { token })
        .then(setInfo)
        .catch(() => undefined), // nothing to show; the board works without it
    [boardId, token],
  );
  useEffect(() => {
    if (!session) return;
    let asked = false;
    const check = () => {
      if (asked || session.getSnapshot().state !== 'live') return;
      asked = true;
      void refresh();
    };
    check();
    return session.subscribe(check);
  }, [session, refresh]);
  return { info, refresh };
}

const total = (info: CatchUpInfo) => info.counts.added + info.counts.changed + info.counts.removed;

const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });

const KIND: Record<CatchUpItem['type'], [string, string]> = {
  sticky: ['sticky', 'stickies'],
  rect: ['rectangle', 'rectangles'],
  ellipse: ['ellipse', 'ellipses'],
  text: ['text', 'texts'],
  connector: ['connector', 'connectors'],
  frame: ['frame', 'frames'],
};
const counted = (n: number, type: CatchUpItem['type']) => `${n} ${KIND[type][n === 1 ? 0 : 1]}`;

const CHANGE: Record<ObjectChange, string> = {
  text: 'text edited',
  moved: 'moved',
  resized: 'resized',
  color: 'colour changed',
  frame: 'moved to another frame',
  connection: 'reconnected',
  locked: 'locked or unlocked',
  type: 'changed kind',
};

/** One plain sentence: who added what, and how much changed or went. */
export function catchUpSentence(info: CatchUpInfo): string {
  if (!info.since) return 'This is your first visit to this board.';
  if (total(info) === 0) return `Nothing has changed since you left (${when(info.since)}).`;
  const byPerson = new Map<string, Map<CatchUpItem['type'], number>>();
  for (const item of info.added) {
    const person = item.by ?? 'Someone';
    const kinds = byPerson.get(person) ?? new Map();
    kinds.set(item.type, (kinds.get(item.type) ?? 0) + 1);
    byPerson.set(person, kinds);
  }
  const parts = [...byPerson].map(
    ([person, kinds]) => `${person} added ${[...kinds].map(([type, n]) => counted(n, type)).join(' and ')}`,
  );
  const more = info.counts.added - info.added.length;
  if (more > 0) parts.push(`${more} more were added`);
  if (info.counts.changed > 0)
    parts.push(`${info.counts.changed} ${info.counts.changed === 1 ? 'object was' : 'objects were'} changed`);
  if (info.counts.removed > 0)
    parts.push(`${info.counts.removed} ${info.counts.removed === 1 ? 'was' : 'were'} removed`);
  return `Since you left (${when(info.since)}): ${parts.join('; ')}.`;
}

/** Offered when the board opens and something changed while this person was away. */
export function CatchUpToast({
  info,
  onOpen,
  onDismiss,
}: {
  info: CatchUpInfo;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  if (!info.since || total(info) === 0) return null;
  const { added, changed, removed } = info.counts;
  return (
    <div className="ai-toast" role="status" data-testid="catch-up-toast">
      <p>
        Since your last visit ({when(info.since)}): {added} added, {changed} changed, {removed} removed.
      </p>
      <button type="button" className="button primary compact" onClick={onOpen}>
        Catch me up
      </button>
      <button type="button" className="button subtle compact" aria-label="Dismiss" onClick={onDismiss}>
        ✕
      </button>
    </div>
  );
}

const label = (item: CatchUpItem) => {
  const kind = KIND[item.type][0];
  const text = item.text.replace(/\s+/g, ' ').trim();
  return text
    ? `${kind[0]?.toUpperCase()}${kind.slice(1)} “${text.length > 60 ? `${text.slice(0, 60)}…` : text}”`
    : kind;
};

/** The list, grouped; every entry shows its object (a removed one, where it was). */
export function CatchUpPanel({
  info,
  onShowObject,
  onShowArea,
  onClose,
}: {
  info: CatchUpInfo | null;
  onShowObject: (id: string) => void;
  onShowArea: (item: CatchUpItem) => void;
  onClose: () => void;
}) {
  const section = (
    title: string,
    items: Array<CatchUpItem | CatchUpChange>,
    count: number,
    detail: (item: CatchUpItem | CatchUpChange) => string,
    show: (item: CatchUpItem) => void,
  ) =>
    count > 0 && (
      <section className="catch-up-section">
        <h3>
          {title} ({count})
        </h3>
        <ul>
          {items.map((item) => (
            <li key={item.id}>
              <button type="button" className="catch-up-item" onClick={() => show(item)} data-testid="catch-up-item">
                <span>{label(item)}</span>
                <span className="muted">{detail(item)}</span>
              </button>
            </li>
          ))}
        </ul>
        {count > items.length && <p className="muted">And {count - items.length} more.</p>}
      </section>
    );
  return (
    <aside className="side-panel catch-up-panel" aria-label="Catch me up" data-testid="catch-up-panel">
      <div className="dialog-head">
        <h2>Catch me up</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={onClose}>
          ✕
        </button>
      </div>
      {!info ? (
        <p className="muted">Loading…</p>
      ) : (
        <>
          <p data-testid="catch-up-summary">{catchUpSentence(info)}</p>
          {info.since && !info.exact && info.baselineAt && (
            <p className="muted">
              The saved versions from your last visit are no longer kept, so this compares the board with how it was on{' '}
              {when(info.baselineAt)}.
            </p>
          )}
          {section(
            'Added',
            info.added,
            info.counts.added,
            (item) => (item.by ? `by ${item.by}` : ''),
            (item) => onShowObject(item.id),
          )}
          {section(
            'Changed',
            info.changed,
            info.counts.changed,
            (item) => {
              const change = item as CatchUpChange;
              const what = change.changes.map((c) => CHANGE[c]).join(', ');
              return change.textBefore !== null ? `${what}; was “${change.textBefore.slice(0, 60)}”` : what;
            },
            (item) => onShowObject(item.id),
          )}
          {section('Removed', info.removed, info.counts.removed, () => 'show where it was', onShowArea)}
        </>
      )}
    </aside>
  );
}
