import { bigint, customType, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Raw bytes, stored as Postgres `bytea`. Yjs updates and snapshots are binary.
 * PGlite returns a Uint8Array and node-postgres returns a Buffer, which is a Uint8Array subclass,
 * so callers always get a Uint8Array.
 */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => 'bytea',
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** One row per board. Workspaces, owners and eval expiry are added by later migrations (P1, P3). */
export const boards = pgTable('boards', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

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
