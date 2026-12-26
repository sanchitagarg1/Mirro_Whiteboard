import { AI_JOB_KINDS, AI_JOB_STATES, ROLES, SHARE_LINK_ROLES, WORKSPACE_ACCESS, WORKSPACE_ROLES } from '@mirro/shared';
import {
  bigint,
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/**
 * Raw bytes, stored as Postgres `bytea`. Yjs updates and snapshots are binary.
 * PGlite returns a Uint8Array and node-postgres returns a Buffer, which is a Uint8Array subclass,
 * so callers always get a Uint8Array.
 */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** A team's space (P3): members, and the boards they share. Every account gets a personal one at sign-up. */
export const workspaces = pgTable('workspaces', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

/** One row per board. Eval boards (section 1) belong to no workspace. */
export const boards = pgTable(
  'boards',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** Created by POST /api/eval/session (section 1). Deleted with everything it owns after `expiresAt`. */
    isEval: boolean('is_eval').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    workspaceId: text('workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    /** What every member of the workspace may do on this board (see `roleFromWorkspace` in shared). */
    workspaceAccess: text('workspace_access', { enum: WORKSPACE_ACCESS }).notNull().default('editor'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (table) => [index('boards_workspace_id_idx').on(table.workspaceId)],
);

/**
 * People: eval users (section 1), accounts (email and password) and guests who join a share link by name (P3).
 * `name` and `color` are what other people see in presence; the server sets them, never the client (section 5).
 */
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    color: text('color').notNull(),
    kind: text('kind', { enum: ['eval', 'guest', 'account'] }).notNull(),
    /** Accounts only. Stored trimmed and lower-cased, so the unique index is case-insensitive. */
    email: text('email'),
    /** Accounts only: `scrypt$N$r$p$salt$hash` (see passwords.ts). Never leaves the server. */
    passwordHash: text('password_hash'),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('users_email_idx').on(table.email)],
);

/**
 * People added to a board directly, with their role. A person's role on a board is the higher of this and what their
 * workspace membership gives. Read on every connection; a change also updates or closes their live sockets.
 */
export const boardMembers = pgTable(
  'board_members',
  {
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ROLES }).notNull(),
    /**
     * Set when the person joined through a share link: their role is then the link's current role, and only while
     * the link is neither revoked nor expired. Adding them directly clears it.
     */
    shareLinkId: text('share_link_id').references(() => shareLinks.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.boardId, table.userId] }),
    index('board_members_user_id_idx').on(table.userId),
    index('board_members_share_link_id_idx').on(table.shareLinkId),
  ],
);

/**
 * Share links (section 5): a random token of which only the SHA-256 hash is stored, a role (never owner) and an
 * optional expiry. Revoking keeps the row (so joined people see a clear "no longer works") and ends their access.
 */
export const shareLinks = pgTable(
  'share_links',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    role: text('role', { enum: SHARE_LINK_ROLES }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (table) => [index('share_links_board_id_idx').on(table.boardId)],
);

/** Members of a workspace. A workspace always keeps at least one owner. */
export const workspaceMembers = pgTable(
  'workspace_members',
  {
    workspaceId: text('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: WORKSPACE_ROLES }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.userId] }),
    index('workspace_members_user_id_idx').on(table.userId),
  ],
);

/**
 * Bearer tokens. Only a SHA-256 hash is stored: the database never holds a usable token. Eval tokens (section 1) and
 * guest tokens (someone who joined a share link by name) are scoped to one board (`boardId`); account sessions are
 * not. Share links have their own table: they grant a role, not an identity.
 */
export const accessTokens = pgTable(
  'access_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    kind: text('kind', { enum: ['eval', 'session', 'guest'] }).notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    boardId: text('board_id').references(() => boards.id, { onDelete: 'cascade' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [index('access_tokens_user_id_idx').on(table.userId)],
);

/**
 * Append-only log of Yjs updates (section 5). Loading a board = latest snapshot + these rows.
 * Compaction merges rows into the snapshot and deletes exactly the row ids it read.
 */
export const boardUpdates = pgTable(
  'board_updates',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    update: bytea('update').notNull(),
    createdAt: createdAt(),
  },
  (table) => [index('board_updates_board_id_id_idx').on(table.boardId, table.id)],
);

/** Latest compacted state of each board's Yjs document. */
export const boardSnapshots = pgTable('board_snapshots', {
  boardId: text('board_id')
    .primaryKey()
    .references(() => boards.id, { onDelete: 'cascade' }),
  state: bytea('state').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Version history (section 5): automatic, before AI edits, before restores, and named manual versions. */
export const boardVersions = pgTable(
  'board_versions',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    name: text('name'),
    kind: text('kind', { enum: ['auto', 'manual', 'pre-ai', 'pre-restore'] }).notNull(),
    state: bytea('state').notNull(),
    /** How many objects the version holds, for the history list without decoding every state. */
    objectCount: integer('object_count'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (table) => [index('board_versions_board_id_created_at_idx').on(table.boardId, table.createdAt)],
);

/**
 * AI jobs (section 6). Created by the API, claimed by the worker through the internal API (`FOR UPDATE SKIP LOCKED`,
 * so two workers never take the same job), kept alive with a lease and heartbeats (a job whose worker died is taken
 * again once its lease runs out), and finished by the server applying the result. The job id is also the id of the
 * batch it applies, so a retry can never apply twice.
 */
export const aiJobs = pgTable(
  'ai_jobs',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: AI_JOB_KINDS }).notNull(),
    state: text('state', { enum: AI_JOB_STATES }).notNull().default('queued'),
    input: jsonb('input').notNull(),
    requestedBy: text('requested_by').references(() => users.id, { onDelete: 'set null' }),
    requestedByName: text('requested_by_name'),
    provider: text('provider'),
    error: text('error'),
    outcome: text('outcome'),
    /** What a job returns to its requester instead of a board edit (voice: the transcript and the ideas). */
    result: jsonb('result'),
    attempts: integer('attempts').notNull().default(0),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('ai_jobs_state_created_at_idx').on(table.state, table.createdAt),
    index('ai_jobs_board_id_created_at_idx').on(table.boardId, table.createdAt),
  ],
);

/**
 * Comment threads (section 2, M5; section 4: comments live in Postgres, not in the board document, because
 * commenters have no write access to it). A thread is pinned to a board object, or to a point on the board when
 * `objectId` is null; the point is also where it shows if its object is deleted.
 */
export const commentThreads = pgTable(
  'comment_threads',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    objectId: text('object_id'),
    x: doublePrecision('x').notNull(),
    y: doublePrecision('y').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    resolvedBy: text('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedByName: text('resolved_by_name'),
    /** Set on threads the AI posted (a design critique finding): severity, fix, targets, the component to add. */
    ai: jsonb('ai'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('comment_threads_board_id_idx').on(table.boardId, table.createdAt)],
);

/** One comment in a thread. The author's name is kept with it, so it reads right even after the person is gone. */
export const comments = pgTable(
  'comments',
  {
    id: text('id').primaryKey(),
    threadId: text('thread_id')
      .notNull()
      .references(() => commentThreads.id, { onDelete: 'cascade' }),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    authorId: text('author_id').references(() => users.id, { onDelete: 'set null' }),
    authorName: text('author_name').notNull(),
    body: text('body').notNull(),
    /** Ids of the people mentioned (checked to have access to the board when written). */
    mentions: jsonb('mentions').$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
  },
  (table) => [index('comments_thread_id_idx').on(table.threadId, table.createdAt)],
);

/**
 * Notifications (section 2, M5): someone mentioned you, or replied in a thread you are in. Pushed live to the
 * person's open boards, listed for them, and marked read when seen.
 */
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['mention', 'reply'] }).notNull(),
    threadId: text('thread_id')
      .notNull()
      .references(() => commentThreads.id, { onDelete: 'cascade' }),
    commentId: text('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    actorName: text('actor_name').notNull(),
    excerpt: text('excerpt').notNull(),
    createdAt: createdAt(),
    readAt: timestamp('read_at', { withTimezone: true }),
  },
  (table) => [index('notifications_user_id_idx').on(table.userId, table.createdAt)],
);

/**
 * A voice recording waiting to be transcribed (Bonus 2). Kept only while its job may still need it: deleted when the
 * job is done or cancelled, and with its job (or board).
 */
export const aiJobAudio = pgTable('ai_job_audio', {
  jobId: text('job_id')
    .primaryKey()
    .references(() => aiJobs.id, { onDelete: 'cascade' }),
  contentType: text('content_type').notNull(),
  data: bytea('data').notNull(),
  createdAt: createdAt(),
});

/**
 * A private note written during a guided session (section 6, extra). Only its author can read it; it is not in the
 * board document, so nobody else's tab ever receives it. The reveal turns a session's notes into stickies (the server
 * writes them into the document) and deletes them here. Notes of a session that ended without a reveal are deleted
 * when the next one starts, and all go with the board or the person.
 */
export const sessionNotes = pgTable(
  'session_notes',
  {
    id: text('id').primaryKey(),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Which of the session's columns it was written for. */
    column: integer('column').notNull(),
    text: text('text').notNull(),
    createdAt: createdAt(),
  },
  (table) => [index('session_notes_board_session_idx').on(table.boardId, table.sessionId, table.createdAt)],
);

/**
 * When each person last left each board (section 6, extra: "Catch me up"), by the database clock (the same clock as
 * the versions it is compared with). Written by the sync server when one of their connections closes.
 */
export const boardVisits = pgTable(
  'board_visits',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    boardId: text('board_id')
      .notNull()
      .references(() => boards.id, { onDelete: 'cascade' }),
    leftAt: timestamp('left_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.boardId] })],
);
