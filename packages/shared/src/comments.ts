import { z } from 'zod';
import type { CritiqueFinding } from './ai/critique';

/**
 * Comments (section 2, M5). They live in Postgres, not in the board document (section 4: commenters cannot write
 * the document), and every change is broadcast over the board's socket. Threads are pinned to an object or to a point
 * on the board; comments can mention people with access to the board, which notifies them live.
 */
export const COMMENT_LIMITS = { body: 4000, mentions: 20 } as const;

const body = z.string().trim().min(1, 'write something').max(COMMENT_LIMITS.body);
const mentions = z.array(z.string().min(1).max(64)).max(COMMENT_LIMITS.mentions).default([]);

export const createThreadSchema = z.strictObject({
  /** The object it is about, or null for a point on the board. */
  objectId: z.string().min(1).max(64).nullable().default(null),
  x: z.number().finite(),
  y: z.number().finite(),
  body,
  mentions,
});
export const replySchema = z.strictObject({ body, mentions });
export const editCommentSchema = z.strictObject({ body, mentions });
export const resolveThreadSchema = z.strictObject({ resolved: z.boolean() });
/** "Resolve all": every open thread, or only those one AI critique posted. */
export const resolveAllSchema = z.strictObject({ jobId: z.string().min(1).max(64).optional() });
export const markNotificationsReadSchema = z.strictObject({
  ids: z.array(z.string().min(1).max(64)).max(200).optional(),
});

export interface CommentInfo {
  id: string;
  threadId: string;
  authorId: string | null;
  authorName: string;
  body: string;
  /** People mentioned, by id. */
  mentions: string[];
  createdAt: string;
  editedAt: string | null;
}

export interface ThreadInfo {
  id: string;
  boardId: string;
  objectId: string | null;
  x: number;
  y: number;
  createdBy: string | null;
  resolvedAt: string | null;
  resolvedByName: string | null;
  createdAt: string;
  updatedAt: string;
  comments: CommentInfo[];
  /** Set on threads the AI posted: a design critique finding (Bonus 1). */
  ai: CritiqueFinding | null;
}

export interface NotificationInfo {
  id: string;
  boardId: string;
  boardName: string;
  kind: 'mention' | 'reply';
  threadId: string;
  commentId: string;
  actorName: string;
  excerpt: string;
  createdAt: string;
  readAt: string | null;
}

/** Someone who can open the board, and so can be mentioned. */
export interface PersonInfo {
  id: string;
  name: string;
  color: string;
}

/** Board socket messages (stateless, broadcast by the server). */
export const COMMENT_THREAD_MESSAGE = 'comment-thread';
export const COMMENT_THREAD_DELETED_MESSAGE = 'comment-thread-deleted';
/** Sent only to the person notified, on every board they have open. */
export const NOTIFICATION_MESSAGE = 'notification';

export type CommentMessage =
  | { type: typeof COMMENT_THREAD_MESSAGE; thread: ThreadInfo }
  | { type: typeof COMMENT_THREAD_DELETED_MESSAGE; boardId: string; threadId: string };
export interface NotificationMessage {
  type: typeof NOTIFICATION_MESSAGE;
  notification: NotificationInfo;
}

/** What a comment's text looks like for a mention: "@Ana Lopez". */
export const mentionText = (name: string) => `@${name}`;

export type BodySegment = { kind: 'text'; text: string } | { kind: 'mention'; text: string; personId: string };

/**
 * Splits a comment into plain text and mentions, for showing mentions highlighted (as text, never HTML). Only people
 * recorded as mentioned count, so "@" typed for any other reason stays text. The longest name wins when one name is
 * the start of another ("@Ana" and "@Ana Lopez").
 */
export function bodySegments(body: string, mentioned: ReadonlyArray<{ id: string; name: string }>): BodySegment[] {
  const names = [...mentioned].sort((a, b) => b.name.length - a.name.length);
  const segments: BodySegment[] = [];
  let text = '';
  let index = 0;
  while (index < body.length) {
    const match =
      body[index] === '@' ? names.find((person) => body.startsWith(mentionText(person.name), index)) : undefined;
    if (match) {
      if (text) segments.push({ kind: 'text', text });
      text = '';
      segments.push({ kind: 'mention', text: mentionText(match.name), personId: match.id });
      index += mentionText(match.name).length;
    } else {
      text += body[index];
      index++;
    }
  }
  if (text) segments.push({ kind: 'text', text });
  return segments;
}

/** A short excerpt for notifications and lists. */
export function excerptOf(body: string, max = 140): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
