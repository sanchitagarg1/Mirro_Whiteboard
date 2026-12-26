import {
  bodySegments,
  CATEGORY_LABELS,
  type CommentInfo,
  getAiBatch,
  getObject,
  mentionText,
  type NotificationInfo,
  type PersonInfo,
  type ThreadInfo,
} from '@mirro/shared';
import { type KeyboardEvent, useEffect, useId, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from 'zustand';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import { friendlyError } from '../lib/errors';
import type { BoardSession } from './board-session';
import type { CommentsStore } from './comments-store';

const timeOf = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
const snippet = (text: string, max = 40) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What a thread is about, in words. */
function targetLabel(session: BoardSession, thread: Pick<ThreadInfo, 'objectId'>): string {
  if (!thread.objectId) return 'On the board';
  const object = getObject(session.doc, thread.objectId);
  if (!object) return 'On a deleted object';
  return object.text.trim() ? `On “${snippet(object.text.trim())}”` : `On a ${object.type}`;
}

/**
 * Comments (section 2, M5): threads pinned to objects or to a spot on the board, replies, @mentions with
 * autocomplete, resolve and reopen. Everyone on the board reads them live; commenters, editors and owners write.
 * Not modal, like the AI panel.
 */
export function CommentsPanel({
  store,
  session,
  canvas,
  me,
  canComment,
  canModerate,
  canEdit,
  focusThreadId,
  onShowThread,
  onFixApplied,
  onUndoFix,
  onClose,
}: {
  store: CommentsStore;
  session: BoardSession;
  canvas: CanvasHandle | null;
  me: { id: string };
  canComment: boolean;
  canModerate: boolean;
  /** Editors and owners may apply an AI finding's fix (it edits the board). */
  canEdit: boolean;
  focusThreadId: string | null;
  onShowThread: (thread: ThreadInfo) => void;
  /** After "Apply fix": the AI batch it made. */
  onFixApplied: (batchId: string, label: string) => void;
  /** "Undo fix": undoes that batch for everyone. */
  onUndoFix: (batchId: string) => void;
  onClose: () => void;
}) {
  const { threads, people } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [view, setView] = useState<'open' | 'resolved'>('open');
  const [error, setError] = useState<string | null>(null);
  const focused = threads.find((thread) => thread.id === focusThreadId);
  useEffect(() => {
    if (focused) setView(focused.resolvedAt ? 'resolved' : 'open');
  }, [focused]);
  const shown = threads.filter((thread) => (view === 'open' ? !thread.resolvedAt : thread.resolvedAt));
  const open = threads.filter((thread) => !thread.resolvedAt).length;

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      return true;
    } catch (caught) {
      setError(friendlyError(caught));
      return false;
    }
  };

  return (
    <aside className="side-panel comments-panel" aria-labelledby="comments-heading" data-testid="comments-panel">
      <div className="dialog-head">
        <h2 id="comments-heading">Comments</h2>
        <button type="button" className="button subtle" aria-label="Close the comments" onClick={onClose}>
          ✕
        </button>
      </div>
      {canComment && canvas ? (
        <NewThread store={store} session={session} canvas={canvas} people={people} onError={setError} />
      ) : (
        !canComment && <p className="muted">Only commenters, editors and owners can comment. You can read along.</p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {canComment && open > 0 && view === 'open' && (
        <button
          type="button"
          className="button compact resolve-all"
          data-testid="resolve-all"
          onClick={() => void act(() => store.resolveAll())}
        >
          Resolve all ({open})
        </button>
      )}
      <fieldset className="ai-tabs">
        <legend className="visually-hidden">Which threads</legend>
        <button type="button" className="button compact" aria-pressed={view === 'open'} onClick={() => setView('open')}>
          Open ({open})
        </button>
        <button
          type="button"
          className="button compact"
          aria-pressed={view === 'resolved'}
          onClick={() => setView('resolved')}
        >
          Resolved ({threads.length - open})
        </button>
      </fieldset>
      {shown.length === 0 ? (
        <p className="muted">{view === 'open' ? 'No open threads.' : 'No resolved threads.'}</p>
      ) : (
        <ul className="threads" aria-label={view === 'open' ? 'Open threads' : 'Resolved threads'}>
          {shown.map((thread) => (
            <Thread
              key={thread.id}
              thread={thread}
              session={session}
              people={people}
              me={me}
              canComment={canComment}
              canModerate={canModerate}
              focused={thread.id === focusThreadId}
              onShow={() => onShowThread(thread)}
              act={act}
              store={store}
              canEdit={canEdit}
              onFixApplied={onFixApplied}
              onUndoFix={onUndoFix}
            />
          ))}
        </ul>
      )}
    </aside>
  );
}

/** A new thread on the selected object, or on the middle of the view when nothing is selected. */
function NewThread({
  store,
  session,
  canvas,
  people,
  onError,
}: {
  store: CommentsStore;
  session: BoardSession;
  canvas: CanvasHandle;
  people: PersonInfo[];
  onError: (error: string | null) => void;
}) {
  const selectedId = useStore(canvas.ui, (state) => state.selection[0] ?? null);
  const selected = selectedId ? getObject(session.doc, selectedId) : undefined;
  const target = selected && selected.type !== 'connector' ? selected : undefined;
  return (
    <section className="new-thread" aria-label="New comment">
      <p className="muted" data-testid="comment-target">
        {target
          ? targetLabel(session, { objectId: target.id })
          : 'On the board. Select an object first to comment on it.'}
      </p>
      <MentionComposer
        people={people}
        placeholder="Write a comment. Type @ to mention someone."
        submitLabel="Comment"
        testId="new-comment"
        onSubmit={async (body, mentions) => {
          onError(null);
          const view = canvas.view.visibleWorld();
          const spot = target
            ? { objectId: target.id, x: target.x + target.w, y: target.y }
            : { objectId: null, x: view.x + view.w / 2, y: view.y + view.h / 2 };
          try {
            await store.create({ ...spot, body, mentions });
            return true;
          } catch (caught) {
            onError(friendlyError(caught));
            return false;
          }
        }}
      />
    </section>
  );
}

function Thread({
  thread,
  session,
  people,
  me,
  canComment,
  canModerate,
  focused,
  onShow,
  act,
  store,
  canEdit,
  onFixApplied,
  onUndoFix,
}: {
  canEdit: boolean;
  onFixApplied: (batchId: string, label: string) => void;
  onUndoFix: (batchId: string) => void;
  thread: ThreadInfo;
  session: BoardSession;
  people: PersonInfo[];
  me: { id: string };
  canComment: boolean;
  canModerate: boolean;
  focused: boolean;
  onShow: () => void;
  act: (action: () => Promise<unknown>) => Promise<boolean>;
  store: CommentsStore;
}) {
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [focused]);
  return (
    <li
      ref={ref}
      className={`thread${focused ? ' focused' : ''}`}
      data-testid="comment-thread"
      data-thread-id={thread.id}
      data-resolved={thread.resolvedAt ? 'true' : 'false'}
    >
      {thread.ai && (
        <p className="finding-badges">
          <span className={`badge severity-${thread.ai.severity}`} data-testid="finding-severity">
            {thread.ai.severity}
          </span>
          <span className="badge">{CATEGORY_LABELS[thread.ai.category]}</span>
          <span className="muted">AI finding</span>
        </p>
      )}
      <button type="button" className="thread-target" onClick={onShow}>
        {targetLabel(session, thread)}
      </button>
      <ol className="thread-comments">
        {thread.comments.map((comment) => (
          <Comment
            key={comment.id}
            comment={comment}
            people={people}
            canDelete={canComment && (comment.authorId === me.id || canModerate)}
            onDelete={() => void act(() => store.remove(thread.id, comment.id))}
          />
        ))}
      </ol>
      {thread.resolvedAt && <p className="muted">Resolved by {thread.resolvedByName ?? 'someone'}.</p>}
      {canEdit && thread.ai?.addComponent && !thread.ai.fixBatchId && (
        <button
          type="button"
          className="button primary compact"
          data-testid="apply-fix"
          onClick={() =>
            void act(async () => {
              const label = thread.ai?.addComponent?.label ?? '';
              onFixApplied(await store.applyFix(thread.id), label);
            })
          }
        >
          Apply fix: add “{thread.ai.addComponent.label}”
        </button>
      )}
      {canEdit && thread.ai?.fixBatchId && getAiBatch(session.doc, thread.ai.fixBatchId)?.status === 'applied' && (
        <button
          type="button"
          className="button compact"
          data-testid="undo-fix"
          onClick={() => onUndoFix(thread.ai?.fixBatchId as string)}
        >
          Undo fix
        </button>
      )}
      {canComment && (
        <>
          {!thread.resolvedAt && (
            <MentionComposer
              people={people}
              placeholder="Reply…"
              submitLabel="Reply"
              testId="reply"
              onSubmit={(body, mentions) => act(() => store.reply(thread.id, { body, mentions }))}
            />
          )}
          <button
            type="button"
            className="button compact"
            onClick={() => void act(() => store.resolve(thread.id, !thread.resolvedAt))}
          >
            {thread.resolvedAt ? 'Reopen' : 'Resolve'}
          </button>
        </>
      )}
    </li>
  );
}

function Comment({
  comment,
  people,
  canDelete,
  onDelete,
}: {
  comment: CommentInfo;
  people: PersonInfo[];
  canDelete: boolean;
  onDelete: () => void;
}) {
  const mentioned = people.filter((person) => comment.mentions.includes(person.id));
  return (
    <li className="comment" data-testid="comment">
      <div className="comment-head">
        <strong>{comment.authorName}</strong>
        <span className="muted">
          {timeOf(comment.createdAt)}
          {comment.editedAt ? ' (edited)' : ''}
        </span>
        {canDelete && (
          <button type="button" className="link-button" onClick={onDelete} aria-label="Delete this comment">
            Delete
          </button>
        )}
      </div>
      <p className="comment-body">
        {bodySegments(comment.body, mentioned).map((segment, index) =>
          segment.kind === 'mention' ? (
            // biome-ignore lint/suspicious/noArrayIndexKey: segments of one immutable text, in order
            <span key={index} className="mention" data-person-id={segment.personId}>
              {segment.text}
            </span>
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: segments of one immutable text, in order
            <span key={index}>{segment.text}</span>
          ),
        )}
      </p>
    </li>
  );
}

/**
 * A comment box with @mention autocomplete. Typing "@" and the start of a name lists the people who can open the
 * board; choosing one (click, Enter or Tab) writes "@Name" and records them as mentioned. Ctrl+Enter sends.
 */
export function MentionComposer({
  people,
  placeholder,
  submitLabel,
  testId,
  onSubmit,
}: {
  people: PersonInfo[];
  placeholder: string;
  submitLabel: string;
  testId: string;
  onSubmit: (body: string, mentions: string[]) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<PersonInfo[]>([]);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const matches =
    query === null
      ? []
      : people.filter((person) => person.name.toLowerCase().startsWith(query.toLowerCase())).slice(0, 6);

  const readQuery = (value: string, caret: number) => {
    const before = value.slice(0, caret);
    const found = /(?:^|\s)@([^@\n]{0,40})$/u.exec(before);
    setQuery(found ? (found[1] ?? '') : null);
    setActive(0);
  };

  const choose = (person: PersonInfo) => {
    const area = ref.current;
    const caret = area?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@([^@\n]{0,40})$/u, `${mentionText(person.name)} `);
    const next = before + text.slice(caret);
    setText(next);
    setPicked((list) => (list.some((p) => p.id === person.id) ? list : [...list, person]));
    setQuery(null);
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(before.length, before.length);
    });
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    const mentions = picked.filter((person) => body.includes(mentionText(person.name))).map((person) => person.id);
    const ok = await onSubmit(body, mentions);
    setSending(false);
    if (ok) {
      setText('');
      setPicked([]);
      setQuery(null);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (matches.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setActive((index) => (index + (event.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const person = matches[active];
        if (person) choose(person);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setQuery(null);
        return;
      }
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <div className="composer-field">
        <textarea
          ref={ref}
          rows={2}
          value={text}
          maxLength={4000}
          placeholder={placeholder}
          aria-label={placeholder}
          data-testid={`${testId}-input`}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={matches.length > 0}
          aria-controls={listId}
          aria-activedescendant={matches.length > 0 ? `${listId}-${active}` : undefined}
          onChange={(event) => {
            setText(event.target.value);
            readQuery(event.target.value, event.target.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => setTimeout(() => setQuery(null), 150)}
        />
        {matches.length > 0 && (
          <div className="mention-list" role="listbox" id={listId} aria-label="People to mention">
            {matches.map((person, index) => (
              // The textarea keeps focus (aria-activedescendant points here); a press picks without blurring it.
              <div
                key={person.id}
                id={`${listId}-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                data-testid="mention-option"
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(person);
                }}
              >
                <span className="avatar small" style={{ background: person.color }} aria-hidden="true" />
                {person.name}
              </div>
            ))}
          </div>
        )}
      </div>
      <button
        type="submit"
        className="button primary compact"
        disabled={!text.trim() || sending}
        data-testid={`${testId}-send`}
      >
        {submitLabel}
      </button>
    </form>
  );
}

/**
 * A pin on the canvas for each open thread: at its object's top-right corner (or its spot on the board), following
 * pans, zooms and moves. Clicking one opens the thread.
 */
export function CommentPins({
  store,
  session,
  canvas,
  onOpen,
}: {
  store: CommentsStore;
  session: BoardSession;
  canvas: CanvasHandle;
  onOpen: (threadId: string) => void;
}) {
  const { threads } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useSyncExternalStore(canvas.view.subscribeCamera, canvas.view.getCamera);
  const [, objectsChanged] = useReducer((n: number) => n + 1, 0);
  useEffect(() => canvas.view.onObjectsChanged(() => objectsChanged()), [canvas]);
  const viewport = canvas.view.getViewport();
  return (
    <div className="comment-pins">
      {threads
        .filter((thread) => !thread.resolvedAt)
        .map((thread, _index, open) => {
          const box = thread.objectId ? canvas.view.screenBoxOf(thread.objectId) : undefined;
          const sameShape = open.filter((other) => other.objectId === thread.objectId && thread.objectId);
          const offset = Math.max(0, sameShape.indexOf(thread)) * 30;
          const at = box
            ? { x: box.x + box.w - 8 - offset, y: box.y - 16 }
            : canvas.view.toScreenPoint({ x: thread.x, y: thread.y });
          if (at.x < -40 || at.y < -40 || at.x > viewport.width + 40 || at.y > viewport.height + 40) return null;
          return (
            <button
              key={thread.id}
              type="button"
              className="comment-pin"
              style={{ left: at.x, top: at.y }}
              data-testid="comment-pin"
              data-thread-id={thread.id}
              aria-label={`${targetLabel(session, thread)}: ${thread.comments.length} ${thread.comments.length === 1 ? 'comment' : 'comments'}`}
              onClick={() => onOpen(thread.id)}
            >
              {thread.comments.length}
            </button>
          );
        })}
    </div>
  );
}

/** The bell: this person's notifications, unread first counted. */
export function NotificationsButton({
  store,
  boardId,
  onOpen,
}: {
  store: CommentsStore;
  boardId: string;
  onOpen: (notification: NotificationInfo) => void;
}) {
  const { notifications, unread } = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [open, setOpen] = useState(false);
  return (
    <div className="notifications">
      <button
        type="button"
        className="button compact"
        aria-expanded={open}
        aria-label={unread ? `Notifications, ${unread} unread` : 'Notifications'}
        data-testid="notifications-button"
        title="Notifications"
        data-unread={unread}
        onClick={() => setOpen((shown) => !shown)}
      >
        {/* A bell keeps the top bar to one row; the button is named for screen readers and has a tooltip. */}
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
          <g fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 8.5a5 5 0 0 1 10 0c0 4 2 5.5 2 5.5H3s2-1.5 2-5.5" />
            <path d="M8.3 16.5a1.8 1.8 0 0 0 3.4 0" />
          </g>
        </svg>
        {unread > 0 && <span className="count-badge">{unread}</span>}
      </button>
      {open && (
        <div className="notifications-list" role="dialog" aria-label="Notifications" data-testid="notifications-list">
          <div className="dialog-head">
            <strong>Notifications</strong>
            {unread > 0 && (
              <button type="button" className="link-button" onClick={() => void store.markRead()}>
                Mark all read
              </button>
            )}
          </div>
          {notifications.length === 0 ? (
            <p className="muted">Nothing yet. You are notified when someone mentions you or replies in your threads.</p>
          ) : (
            <ul>
              {notifications.map((notification) => (
                <li key={notification.id}>
                  <button
                    type="button"
                    className={`notification${notification.readAt ? '' : ' unread'}`}
                    data-testid="notification"
                    onClick={() => {
                      setOpen(false);
                      void store.markRead([notification.id]);
                      onOpen(notification);
                    }}
                  >
                    <strong>{describeNotification(notification, boardId)}</strong>
                    <span>{notification.excerpt}</span>
                    <span className="muted">{timeOf(notification.createdAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

function describeNotification(notification: NotificationInfo, boardId: string): string {
  const where = notification.boardId === boardId ? '' : ` on ${notification.boardName}`;
  return notification.kind === 'mention'
    ? `${notification.actorName} mentioned you${where}`
    : `${notification.actorName} replied in your thread${where}`;
}

/** A notification arriving live, as a toast with "Open". */
export function NotificationToast({
  store,
  boardId,
  onOpen,
}: {
  store: CommentsStore;
  boardId: string;
  onOpen: (notification: NotificationInfo) => void;
}) {
  const [notification, setNotification] = useState<NotificationInfo | null>(null);
  useEffect(() => store.onNotification(setNotification), [store]);
  useEffect(() => {
    if (!notification) return;
    const timer = setTimeout(() => setNotification(null), 15_000);
    return () => clearTimeout(timer);
  }, [notification]);
  if (!notification) return null;
  return (
    <div className="ai-toast" role="status" data-testid="notification-toast">
      <p>
        <strong>{describeNotification(notification, boardId)}:</strong> {notification.excerpt}
      </p>
      <div className="button-row">
        <button
          type="button"
          className="button compact"
          onClick={() => {
            void store.markRead([notification.id]);
            onOpen(notification);
            setNotification(null);
          }}
        >
          Open
        </button>
        <button
          type="button"
          className="button subtle compact"
          aria-label="Dismiss"
          onClick={() => setNotification(null)}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
