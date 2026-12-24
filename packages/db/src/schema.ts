import { ROLES } from '@mirro/shared';
import {
  bigint,
  boolean,
  customType,
  index,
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

/** One row per board. Workspaces and owners are added in P3. */
export const boards = pgTable('boards', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Created by POST /api/eval/session (section 1). Deleted with everything it owns after `expiresAt`. */
  isEval: boolean('is_eval').notNull().default(false),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  createdAt: createdAt(),
});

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

/** Who can do what on a board. The role is read on every connection, so a change applies on the next reconnect. */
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
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.boardId, table.userId] }),
    index('board_members_user_id_idx').on(table.userId),
  ],
);

/**
 * Bearer tokens. Only a SHA-256 hash is stored: the database never holds a usable token. An eval token is scoped to
 * one board (`boardId`) and works for the REST API, the WebSocket and the browser URL (section 1). Share links get
 * their own table in P3 (they grant a role, not a user).
 */
export const accessTokens = pgTable(
  'access_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    kind: text('kind', { enum: ['eval', 'session'] }).notNull(),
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
    createdBy: text('created_by'),
    createdAt: createdAt(),
  },
  (table) => [index('board_versions_board_id_created_at_idx').on(table.boardId, table.createdAt)],
);
