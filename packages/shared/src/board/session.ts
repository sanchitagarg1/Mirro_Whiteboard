import * as Y from 'yjs';
import { z } from 'zod';
import { findFreeSpot, occupiedBoxes } from '../ai/place';
import type { ObjectColor } from './colors';
import { getObject, getObjects, metaMap } from './document';
import { createObject, type OperationContext } from './operations';

/**
 * Guided session (section 6, extra): an agenda for a retro, a brainstorm or a design review that joins features the
 * board already has into one flow: write privately (with a timer), reveal, group with AI, vote, summarise with AI.
 *
 * - The session's state (kind, step, timer, what was revealed) is in the document's `meta`, so everyone on the board
 *   sees the same agenda live (section 4: "meta: session state (timer, voting)"). The server writes it.
 * - Private notes are NOT in the document: they are rows in Postgres that only their author can read, until the
 *   reveal, when the server turns them into stickies. Hiding them in the UI would not be private (section 6).
 * - Votes are in the document's `votes` map, one key per person and object, so counts are derived and two people
 *   voting at once never lose a vote (section 4).
 */
export const SESSION_KINDS = ['retro', 'brainstorm', 'design-review'] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

/** Steps in order. Leaving "write" is the reveal; there is no going back to it. */
export const SESSION_STEPS = ['write', 'group', 'vote', 'summary'] as const;
export type SessionStep = (typeof SESSION_STEPS)[number];

export interface SessionColumn {
  label: string;
  color: ObjectColor;
  /** A hint for what to write. */
  prompt: string;
}

export interface SessionKindInfo {
  id: SessionKind;
  name: string;
  description: string;
  /** Where notes go: each note is written for one column, and each column becomes a frame on the reveal. */
  columns: SessionColumn[];
}

export const SESSION_KIND_INFO: Record<SessionKind, SessionKindInfo> = {
  retro: {
    id: 'retro',
    name: 'Retrospective',
    description: 'Look back together: what went well, what could be better, and what to try next.',
    columns: [
      { label: 'What went well', color: 'green', prompt: 'Something that helped us' },
      { label: 'What could be better', color: 'orange', prompt: 'Something that slowed us down' },
      { label: 'Actions', color: 'blue', prompt: 'One change to try next time' },
    ],
  },
  brainstorm: {
    id: 'brainstorm',
    name: 'Brainstorm',
    description: 'Everyone writes ideas alone first, so the first idea said aloud does not steer the rest.',
    columns: [{ label: 'Ideas', color: 'yellow', prompt: 'One idea per note' }],
  },
  'design-review': {
    id: 'design-review',
    name: 'Design review',
    description: 'Review a design: what works, what could go wrong, and what is still unclear.',
    columns: [
      { label: 'Strengths', color: 'green', prompt: 'What works well in this design' },
      { label: 'Risks', color: 'red', prompt: 'What could fail, be slow, or be costly' },
      { label: 'Questions', color: 'purple', prompt: 'What is unclear or undecided' },
    ],
  },
};

export const SESSION_LIMITS = { note: 500, notesPerPerson: 50, votes: { min: 1, max: 10, default: 3 } } as const;
/** The longest timer, in seconds. */
export const SESSION_TIMER_MAX = 3600;

export interface SessionState {
  id: string;
  kind: SessionKind;
  step: SessionStep;
  startedBy: string;
  startedByName: string;
  /** Server clock, ms. */
  startedAt: number;
  /** Votes each person has. */
  voteLimit: number;
  /** When the timer runs out (server clock, ms), and how long it was set for; null when no timer runs. */
  timer: { endsAt: number; durationMs: number } | null;
  /** What the reveal made: one frame per column, and the notes. Empty before the reveal. */
  frameIds: string[];
  stickyIds: string[];
}

/** @internal */
function votesMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>('votes');
}

function sessionMap(doc: Y.Doc): Y.Map<unknown> | undefined {
  const value = metaMap(doc).get('session');
  return value instanceof Y.Map ? (value as Y.Map<unknown>) : undefined;
}

const isKind = (value: unknown): value is SessionKind => SESSION_KINDS.includes(value as SessionKind);
const isStep = (value: unknown): value is SessionStep => SESSION_STEPS.includes(value as SessionStep);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** The running session, read defensively (an editor's modified client could write anything), or null. */
export function getSession(doc: Y.Doc): SessionState | null {
  const map = sessionMap(doc);
  if (!map) return null;
  const id = map.get('id');
  const kind = map.get('kind');
  const step = map.get('step');
  if (typeof id !== 'string' || !isKind(kind) || !isStep(step)) return null;
  const endsAt = map.get('timerEndsAt');
  const durationMs = map.get('timerMs');
  const voteLimit = map.get('voteLimit');
  return {
    id,
    kind,
    step,
    startedBy: typeof map.get('startedBy') === 'string' ? (map.get('startedBy') as string) : '',
    startedByName: typeof map.get('startedByName') === 'string' ? (map.get('startedByName') as string) : '',
    startedAt: finite(map.get('startedAt')) ? (map.get('startedAt') as number) : 0,
    voteLimit:
      finite(voteLimit) && voteLimit >= SESSION_LIMITS.votes.min && voteLimit <= SESSION_LIMITS.votes.max
        ? Math.floor(voteLimit)
        : SESSION_LIMITS.votes.default,
    timer: finite(endsAt) && finite(durationMs) ? { endsAt, durationMs } : null,
    frameIds: ids(map.get('frameIds')),
    stickyIds: ids(map.get('stickyIds')),
  };
}

function clearVotes(doc: Y.Doc): void {
  const votes = votesMap(doc);
  for (const key of [...votes.keys()]) votes.delete(key);
}

/** Starts a session (the server checks that none is running). Votes from an earlier session are cleared. */
export function startSession(
  doc: Y.Doc,
  input: { id: string; kind: SessionKind; voteLimit: number; startedBy: string; startedByName: string; now: number },
  { origin }: OperationContext,
): SessionState {
  doc.transact(() => {
    clearVotes(doc);
    const map = new Y.Map<unknown>();
    metaMap(doc).set('session', map); // a new session, not an edit of the last one
    map.set('id', input.id);
    map.set('kind', input.kind);
    map.set('step', 'write');
    map.set('startedBy', input.startedBy);
    map.set('startedByName', input.startedByName);
    map.set('startedAt', input.now);
    map.set('voteLimit', input.voteLimit);
    map.set('timerEndsAt', null);
    map.set('timerMs', null);
    map.set('frameIds', []);
    map.set('stickyIds', []);
  }, origin);
  return getSession(doc) as SessionState;
}

/** Moves the running session to a later step (not "write": leaving it is the reveal). Stops the timer. */
export function setSessionStep(
  doc: Y.Doc,
  input: { id: string; step: Exclude<SessionStep, 'write'> },
  { origin }: OperationContext,
): boolean {
  const current = getSession(doc);
  const map = sessionMap(doc);
  if (!current || !map || current.id !== input.id || current.step === 'write') return false;
  doc.transact(() => {
    map.set('step', input.step);
    map.set('timerEndsAt', null);
    map.set('timerMs', null);
  }, origin);
  return true;
}

/** Starts the timer for `seconds` from `now` (server clock), or stops it with 0. */
export function setSessionTimer(
  doc: Y.Doc,
  input: { id: string; seconds: number; now: number },
  { origin }: OperationContext,
): boolean {
  const map = sessionMap(doc);
  if (getSession(doc)?.id !== input.id || !map) return false;
  const seconds = Math.min(Math.max(Math.round(input.seconds), 0), SESSION_TIMER_MAX);
  doc.transact(() => {
    map.set('timerEndsAt', seconds > 0 ? input.now + seconds * 1000 : null);
    map.set('timerMs', seconds > 0 ? seconds * 1000 : null);
  }, origin);
  return true;
}

/** Ends the session. Its votes go with it; the stickies stay. */
export function endSession(doc: Y.Doc, input: { id: string }, { origin }: OperationContext): boolean {
  if (getSession(doc)?.id !== input.id) return false;
  doc.transact(() => {
    metaMap(doc).delete('session');
    clearVotes(doc);
  }, origin);
  return true;
}

export interface PrivateNoteForReveal {
  text: string;
  column: number;
  createdBy: string;
}

const NOTE = { w: 200, h: 150, gap: 20, perRow: 2 };
const FRAME = { pad: 30, head: 50, gap: 60 };

/**
 * The reveal: the private notes become stickies, one frame per column, in the free space nearest `near`, as one
 * change (the server's), and the session moves on to grouping. Null when the session is not (any more) in its
 * writing step, so a second reveal changes nothing.
 */
export function revealNotes(
  doc: Y.Doc,
  input: { id: string; notes: readonly PrivateNoteForReveal[]; near: { x: number; y: number; w: number; h: number } },
  { origin }: OperationContext,
): { frameIds: string[]; stickyIds: string[] } | null {
  const session = getSession(doc);
  const map = sessionMap(doc);
  if (!session || !map || session.id !== input.id || session.step !== 'write') return null;
  const columns = SESSION_KIND_INFO[session.kind].columns;
  const byColumn = columns.map((_, index) => input.notes.filter((note) => note.column === index));
  const frameW = FRAME.pad * 2 + NOTE.perRow * NOTE.w + (NOTE.perRow - 1) * NOTE.gap;
  const frameH = (count: number) => {
    const rows = Math.max(1, Math.ceil(count / NOTE.perRow));
    return FRAME.head + rows * NOTE.h + (rows - 1) * NOTE.gap + FRAME.pad;
  };
  const size = {
    w: columns.length * frameW + (columns.length - 1) * FRAME.gap,
    h: Math.max(...byColumn.map((notes) => frameH(notes.length))),
  };
  return doc.transact(() => {
    const at = findFreeSpot(occupiedBoxes(doc), size, input.near);
    const frameIds: string[] = [];
    const stickyIds: string[] = [];
    columns.forEach((column, index) => {
      const x = at.x + index * (frameW + FRAME.gap);
      const notes = byColumn[index] ?? [];
      const frameId = createObject(
        doc,
        { type: 'frame', x, y: at.y, w: frameW, h: frameH(notes.length), text: column.label },
        { origin, createdBy: session.startedBy || null },
      );
      frameIds.push(frameId);
      notes.forEach((note, n) => {
        stickyIds.push(
          createObject(
            doc,
            {
              type: 'sticky',
              x: x + FRAME.pad + (n % NOTE.perRow) * (NOTE.w + NOTE.gap),
              y: at.y + FRAME.head + Math.floor(n / NOTE.perRow) * (NOTE.h + NOTE.gap),
              w: NOTE.w,
              h: NOTE.h,
              text: note.text,
              color: column.color,
              parentId: frameId,
            },
            { origin, createdBy: note.createdBy },
          ),
        );
      });
    });
    map.set('step', 'group');
    map.set('timerEndsAt', null);
    map.set('timerMs', null);
    map.set('frameIds', frameIds);
    map.set('stickyIds', stickyIds);
    return { frameIds, stickyIds };
  }, origin);
}

/** The revealed notes that are still on the board (people may delete some, or the AI may group them). */
export function sessionStickies(doc: Y.Doc, session: SessionState): string[] {
  return session.stickyIds.filter((id) => getObject(doc, id)?.type === 'sticky');
}

const voteKey = (userId: string, objectId: string) => JSON.stringify([userId, objectId]);

export interface Votes {
  /** Votes per object, for objects still on the board. */
  counts: Map<string, number>;
  /** The objects each person voted for (still on the board). */
  byUser: Map<string, Set<string>>;
}

/** Derived from one key per person and object: counts never lose a concurrent vote. */
export function getVotes(doc: Y.Doc): Votes {
  const live = new Set(getObjects(doc).map((object) => object.id));
  const counts = new Map<string, number>();
  const byUser = new Map<string, Set<string>>();
  votesMap(doc).forEach((value) => {
    const vote = value as { userId?: unknown; objectId?: unknown } | null;
    if (!vote || typeof vote.userId !== 'string' || typeof vote.objectId !== 'string') return;
    if (!live.has(vote.objectId)) return;
    counts.set(vote.objectId, (counts.get(vote.objectId) ?? 0) + 1);
    const mine = byUser.get(vote.userId) ?? new Set<string>();
    mine.add(vote.objectId);
    byUser.set(vote.userId, mine);
  });
  return { counts, byUser };
}

export type VoteResult = 'added' | 'removed' | 'limit' | 'missing';

/** Adds this person's vote for a sticky, or takes it back. At most `limit` votes each (on stickies still there). */
export function toggleVote(
  doc: Y.Doc,
  input: { userId: string; objectId: string; limit: number },
  { origin }: OperationContext,
): VoteResult {
  const key = voteKey(input.userId, input.objectId);
  const votes = votesMap(doc);
  if (votes.has(key)) {
    doc.transact(() => votes.delete(key), origin);
    return 'removed';
  }
  if (getObject(doc, input.objectId)?.type !== 'sticky') return 'missing';
  if ((getVotes(doc).byUser.get(input.userId)?.size ?? 0) >= input.limit) return 'limit';
  doc.transact(() => votes.set(key, { userId: input.userId, objectId: input.objectId }), origin);
  return 'added';
}

/** Calls `listener` after any change to the session or the votes (from anyone). */
export function observeSession(doc: Y.Doc, listener: () => void): () => void {
  const meta = metaMap(doc);
  const votes = votesMap(doc);
  const onMeta = (events: Array<Y.YEvent<Y.AbstractType<unknown>>>) => {
    // Only the session's own changes, not the schema version.
    if (events.some((event) => event.target !== meta || (event as Y.YMapEvent<unknown>).keysChanged.has('session')))
      listener();
  };
  meta.observeDeep(onMeta);
  votes.observe(listener);
  return () => {
    meta.unobserveDeep(onMeta);
    votes.unobserve(listener);
  };
}

// The API (apps/api, session routes).
const sessionId = z.string().min(1).max(64);
export const sessionActionSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('start'),
    kind: z.enum(SESSION_KINDS),
    voteLimit: z
      .number()
      .int()
      .min(SESSION_LIMITS.votes.min)
      .max(SESSION_LIMITS.votes.max)
      .default(SESSION_LIMITS.votes.default),
  }),
  z.strictObject({ action: z.literal('step'), sessionId, step: z.enum(['group', 'vote', 'summary']) }),
  z.strictObject({ action: z.literal('timer'), sessionId, seconds: z.number().int().min(0).max(SESSION_TIMER_MAX) }),
  z.strictObject({
    action: z.literal('reveal'),
    sessionId,
    viewport: z.strictObject({
      x: z.number().finite(),
      y: z.number().finite(),
      w: z.number().finite().positive(),
      h: z.number().finite().positive(),
    }),
  }),
  z.strictObject({ action: z.literal('end'), sessionId }),
]);
export type SessionAction = z.infer<typeof sessionActionSchema>;

const noteText = z.string().trim().min(1, 'write something').max(SESSION_LIMITS.note);
export const createNoteSchema = z.strictObject({ sessionId, text: noteText, column: z.number().int().min(0).max(9) });
export const editNoteSchema = z.strictObject({
  text: noteText.optional(),
  column: z.number().int().min(0).max(9).optional(),
});

/** A private note, as its author reads it. */
export interface PrivateNoteInfo {
  id: string;
  sessionId: string;
  column: number;
  text: string;
  createdAt: string;
}

/** Broadcast on the board's socket when the number of private notes changes (only the number, never the text). */
export const SESSION_NOTES_MESSAGE = 'session.notes';
export interface SessionNotesMessage {
  type: typeof SESSION_NOTES_MESSAGE;
  sessionId: string;
  count: number;
}
