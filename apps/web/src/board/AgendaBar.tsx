import {
  getObject,
  SESSION_KIND_INFO,
  SESSION_KINDS,
  SESSION_LIMITS,
  type SessionKind,
  type SessionState,
  sessionStickies,
} from '@mirro/shared';
import { type FormEvent, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import { friendlyError } from '../lib/errors';
import type { BoardSession } from './board-session';
import type { GuidedSession } from './guided-session';

/** The agenda's chips. "Reveal" is the move from writing to grouping. */
const AGENDA = [
  { key: 'write', label: 'Write privately' },
  { key: 'reveal', label: 'Reveal' },
  { key: 'group', label: 'Group' },
  { key: 'vote', label: 'Vote' },
  { key: 'summary', label: 'Summary' },
] as const;
const POSITION: Record<SessionState['step'], number> = { write: 0, group: 2, vote: 3, summary: 4 };
const TIMER_PRESETS = [1, 3, 5, 10];

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/** Starts a guided session (section 6, extra): pick the kind and how many votes each person gets. */
export function StartSessionDialog({
  onStart,
  onClose,
}: {
  onStart: (kind: SessionKind, voteLimit: number) => Promise<void>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [votes, setVotes] = useState<number>(SESSION_LIMITS.votes.default);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => dialog.current?.show(), []); // in the side panel, beside the board (not modal)
  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby="session-heading"
      onClose={onClose}
      data-testid="session-dialog"
    >
      <div className="dialog-head">
        <h2 id="session-heading">Guided session</h2>
        <button type="button" className="button subtle" aria-label="Close" onClick={() => dialog.current?.close()}>
          ✕
        </button>
      </div>
      <p className="muted">
        Everyone writes privately with a timer, then the notes are revealed together, grouped with AI, voted on and
        summarised with AI. Notes stay private, on the server, until you reveal them.
      </p>
      <label className="field session-votes">
        Votes per person
        <select value={votes} onChange={(event) => setVotes(Number(event.target.value))}>
          {Array.from({ length: SESSION_LIMITS.votes.max }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </label>
      <ul className="templates">
        {SESSION_KINDS.map((kind) => (
          <li key={kind} className="template">
            <div>
              <strong>{SESSION_KIND_INFO[kind].name}</strong>
              <p className="muted template-description">{SESSION_KIND_INFO[kind].description}</p>
            </div>
            <button
              type="button"
              className="button primary compact"
              data-testid={`start-${kind}`}
              onClick={() =>
                onStart(kind, votes).then(
                  () => dialog.current?.close(),
                  (caught: unknown) => setError(friendlyError(caught)),
                )
              }
            >
              Start
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </dialog>
  );
}

/** The time left, by the server's clock; "Time's up" when it has run out. Ticks only while a timer runs. */
function Timer({ endsAt, offset }: { endsAt: number; offset: number }) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const interval = setInterval(tick, 250);
    return () => clearInterval(interval);
  }, []);
  const left = endsAt - (Date.now() + offset);
  return (
    <span className={`session-timer${left <= 0 ? ' done' : ''}`} data-testid="session-timer" role="timer">
      {left <= 0 ? "Time's up" : clock(left)}
    </span>
  );
}

/**
 * The agenda bar: the session's steps, the timer and what to do now. People who can edit run it; everyone else
 * follows along. Below the board's top bar while a session runs.
 */
export function AgendaBar({
  store,
  session,
  canEdit,
  notesOpen,
  onToggleNotes,
  revealViewport,
  onGroup,
  onSummary,
}: {
  store: GuidedSession;
  session: BoardSession;
  canEdit: boolean;
  notesOpen: boolean;
  onToggleNotes: () => void;
  revealViewport: () => { x: number; y: number; w: number; h: number };
  onGroup: (stickyIds: string[]) => void;
  onSummary: (objectIds: string[]) => void;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const state = snapshot.session;
  if (!state) return null;
  const info = SESSION_KIND_INFO[state.kind];
  const at = POSITION[state.step];
  const run = (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    work()
      .catch((caught: unknown) => setError(friendlyError(caught)))
      .finally(() => setBusy(false));
  };
  const stickies = () => sessionStickies(session.doc, state);
  const left = state.timer ? state.timer.endsAt - (Date.now() + snapshot.offset) : 0;
  const votesLeft = state.voteLimit - snapshot.myVotes.size;

  return (
    <section className="agenda-bar" aria-label={`${info.name} session`} data-testid="agenda-bar" data-step={state.step}>
      <strong className="agenda-name">{info.name}</strong>
      <ol className="agenda-steps">
        {AGENDA.map((step, index) => (
          <li
            key={step.key}
            className={`agenda-step${index === at ? ' current' : index < at ? ' done' : ''}`}
            aria-current={index === at ? 'step' : undefined}
          >
            {index < at ? '✓ ' : `${index + 1}. `}
            {step.label}
          </li>
        ))}
      </ol>

      <span className="agenda-timer">
        {state.timer && <Timer endsAt={state.timer.endsAt} offset={snapshot.offset} />}
        {canEdit &&
          (state.timer ? (
            <>
              <button
                type="button"
                className="button compact"
                disabled={busy}
                onClick={() => run(() => store.timer(Math.round(Math.max(left, 0) / 1000) + 60))}
              >
                +1 min
              </button>
              <button
                type="button"
                className="button compact"
                disabled={busy}
                onClick={() => run(() => store.timer(0))}
              >
                Stop timer
              </button>
            </>
          ) : (
            <select
              className="agenda-presets"
              aria-label="Start a timer"
              value=""
              disabled={busy}
              data-testid="timer-select"
              onChange={(event) => {
                const minutes = Number(event.target.value);
                if (minutes > 0) run(() => store.timer(minutes * 60));
              }}
            >
              <option value="">Timer…</option>
              {TIMER_PRESETS.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes} min
                </option>
              ))}
            </select>
          ))}
      </span>

      <span className="agenda-now">
        {state.step === 'write' && (
          <>
            <span data-testid="notes-count">
              {snapshot.count} {snapshot.count === 1 ? 'note' : 'notes'} written
            </span>
            {canEdit && (
              <>
                <button type="button" className="button compact" aria-pressed={notesOpen} onClick={onToggleNotes}>
                  My notes ({snapshot.notes.length})
                </button>
                <button
                  type="button"
                  className="button primary compact"
                  disabled={busy}
                  data-testid="reveal"
                  onClick={() => run(() => store.reveal(revealViewport()))}
                >
                  Reveal
                </button>
              </>
            )}
          </>
        )}
        {state.step === 'group' && canEdit && (
          <>
            <button
              type="button"
              className="button compact"
              disabled={stickies().length < 2}
              title={stickies().length < 2 ? 'Needs at least two notes' : undefined}
              data-testid="session-group"
              onClick={() => onGroup(stickies())}
            >
              Group with AI
            </button>
            <button
              type="button"
              className="button primary compact"
              disabled={busy}
              onClick={() => run(() => store.step('vote'))}
            >
              Next: vote
            </button>
          </>
        )}
        {state.step === 'vote' && (
          <>
            {canEdit ? (
              <span data-testid="votes-left">
                {votesLeft} of {state.voteLimit} votes left
              </span>
            ) : (
              <span>Voting</span>
            )}
            {canEdit && (
              <button
                type="button"
                className="button primary compact"
                disabled={busy}
                onClick={() => run(() => store.step('summary'))}
              >
                Next: summary
              </button>
            )}
          </>
        )}
        {state.step === 'summary' && canEdit && (
          <button
            type="button"
            className="button primary compact"
            disabled={stickies().length === 0}
            data-testid="session-summary"
            onClick={() => onSummary(stickies())}
          >
            Summarise with AI
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            className="button compact"
            disabled={busy}
            data-testid="end-session"
            onClick={() => run(() => store.end())}
          >
            End session
          </button>
        )}
      </span>
      {error && (
        <p className="error agenda-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/**
 * Writing privately: this person's notes, kept on the server where only they can read them, until the reveal. Not in
 * the board document, so nobody else's tab ever receives them.
 */
export function PrivateNotes({ store, onClose }: { store: GuidedSession; onClose: () => void }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [text, setText] = useState('');
  const [column, setColumn] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const state = snapshot.session;
  if (state?.step !== 'write') return null;
  const columns = SESSION_KIND_INFO[state.kind].columns;
  const chosen = columns[Math.min(column, columns.length - 1)] ?? columns[0];
  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const note = text.trim();
    if (!note) return;
    setError(null);
    // Cleared at once, so the next note can be typed while this one saves; given back only if saving failed and the
    // field is still empty (clearing on success instead would wipe whatever was typed meanwhile).
    setText('');
    store.addNote(note, Math.min(column, columns.length - 1)).catch((caught: unknown) => {
      setText((current) => current || note);
      setError(friendlyError(caught));
    });
  };
  return (
    <aside className="private-notes" aria-label="Your private notes" data-testid="private-notes">
      <div className="dialog-head">
        <h2>Your private notes</h2>
        <button type="button" className="button subtle" aria-label="Hide your notes" onClick={onClose}>
          ✕
        </button>
      </div>
      <p className="muted private-hint">🔒 Only you can see these until they are revealed.</p>
      <form onSubmit={submit}>
        {columns.length > 1 && (
          <fieldset className="note-columns">
            <legend className="visually-hidden">Column</legend>
            {columns.map((option, index) => (
              <label key={option.label} className={`note-column color-${option.color}`}>
                <input type="radio" name="note-column" checked={index === column} onChange={() => setColumn(index)} />
                {option.label}
              </label>
            ))}
          </fieldset>
        )}
        <textarea
          value={text}
          maxLength={SESSION_LIMITS.note}
          placeholder={chosen?.prompt}
          aria-label="Your note"
          data-testid="note-input"
          rows={3}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) submit(event);
          }}
        />
        <button type="submit" className="button primary compact" data-testid="add-note" disabled={!text.trim()}>
          Add privately
        </button>
      </form>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {columns.map((option, index) => {
        const notes = snapshot.notes.filter((note) => note.column === index);
        if (notes.length === 0) return null;
        return (
          <section key={option.label} className="note-group">
            {columns.length > 1 && <h3>{option.label}</h3>}
            <ul>
              {notes.map((note) => (
                <li key={note.id} className={`private-note color-${option.color}`} data-testid="private-note">
                  <span>{note.text}</span>
                  <button
                    type="button"
                    className="button subtle compact"
                    aria-label="Delete note"
                    onClick={() =>
                      store.deleteNote(note.id).catch((caught: unknown) => setError(friendlyError(caught)))
                    }
                  >
                    ✕
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </aside>
  );
}

/**
 * Voting: a chip on each revealed note with its votes; people who can edit click it to vote or take the vote back,
 * at most the session's number of votes each. Shown while voting and during the summary.
 */
export function VoteChips({
  store,
  session,
  canvas,
  canVote,
}: {
  store: GuidedSession;
  session: BoardSession;
  canvas: CanvasHandle;
  canVote: boolean;
}) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useSyncExternalStore(canvas.view.subscribeCamera, canvas.view.getCamera);
  const [, objectsChanged] = useReducer((n: number) => n + 1, 0);
  useEffect(() => canvas.view.onObjectsChanged(() => objectsChanged()), [canvas]);
  const [limitHit, setLimitHit] = useState(false);
  const state = snapshot.session;
  if (!state || (state.step !== 'vote' && state.step !== 'summary')) return null;
  const voting = state.step === 'vote' && canVote;
  const viewport = canvas.view.getViewport();
  return (
    <div className="vote-chips">
      {limitHit && (
        <p className="vote-limit" role="status">
          {state.voteLimit === 1 ? 'You have used your vote.' : `You have used all ${state.voteLimit} of your votes.`}{' '}
          Click one of yours (★) to take it back.
        </p>
      )}
      {sessionStickies(session.doc, state).map((id) => {
        const box = canvas.view.screenBoxOf(id);
        if (!box) return null;
        const at = { x: box.x + box.w - 6, y: box.y + box.h - 6 };
        if (at.x < -40 || at.y < -40 || at.x > viewport.width + 40 || at.y > viewport.height + 40) return null;
        const count = snapshot.counts.get(id) ?? 0;
        const mine = snapshot.myVotes.has(id);
        const text = getObject(session.doc, id)?.text.slice(0, 40) ?? 'note';
        return (
          <button
            key={id}
            type="button"
            className={`vote-chip${mine ? ' mine' : ''}`}
            style={{ left: at.x, top: at.y }}
            disabled={!voting}
            aria-pressed={voting ? mine : undefined}
            aria-label={`${mine ? 'Take back your vote for' : 'Vote for'} “${text}”: ${count} ${count === 1 ? 'vote' : 'votes'}`}
            data-testid="vote-chip"
            data-object-id={id}
            data-votes={count}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setLimitHit(store.vote(id) === 'limit')}
          >
            {mine ? '★' : '☆'} {count}
          </button>
        );
      })}
    </div>
  );
}
