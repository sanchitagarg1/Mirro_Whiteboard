import {
  COMMENT_THREAD_DELETED_MESSAGE,
  COMMENT_THREAD_MESSAGE,
  type CommentMessage,
  NOTIFICATION_MESSAGE,
  type NotificationInfo,
  type NotificationMessage,
  type PersonInfo,
  type ThreadInfo,
} from '@mirro/shared';
import {
  applyFindingFix,
  createThread,
  deleteComment,
  listNotifications,
  listPeople,
  listThreads,
  markNotificationsRead,
  replyToThread,
  resolveAllThreads,
  resolveThread,
} from '../lib/comments';
import type { BoardSession } from './board-session';

export interface CommentsSnapshot {
  /** Oldest first. */
  threads: ThreadInfo[];
  /** Who can be mentioned. */
  people: PersonInfo[];
  /** Newest first, on every board this person can open. */
  notifications: NotificationInfo[];
  unread: number;
}

/**
 * The board's comment threads and this person's notifications (section 2, M5), outside React like the session.
 * Loaded from the API, then kept current by the board socket: thread changes are broadcast to everyone on the board,
 * notifications reach only the person notified. Fetched again after every reconnect so nothing missed is lost.
 */
export class CommentsStore {
  private readonly threads = new Map<string, ThreadInfo>();
  private snapshot: CommentsSnapshot = { threads: [], people: [], notifications: [], unread: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly notificationListeners = new Set<(notification: NotificationInfo) => void>();
  private readonly cleanups: Array<() => void> = [];
  private wasLive = false;
  private destroyed = false;

  constructor(
    private readonly session: BoardSession,
    private readonly token: string | null,
  ) {
    this.cleanups.push(session.onMessage((message) => this.onMessage(message)));
    this.cleanups.push(
      session.subscribe(() => {
        const live = session.getSnapshot().state === 'live';
        // First connection, and every reconnect. Not before: the board loads first (threads, people and
        // notifications are not needed for the first draw, and the server reads them from the same database).
        if (live && !this.wasLive) void this.refresh();
        this.wasLive = live;
      }),
    );
  }

  getSnapshot = (): CommentsSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** A notification arrived live (someone mentioned this person, or replied in their thread). */
  onNotification(listener: (notification: NotificationInfo) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  async refresh(): Promise<void> {
    const boardId = this.session.boardId;
    const [threads, people, notifications] = await Promise.all([
      listThreads(boardId, this.token).catch(() => null),
      listPeople(boardId, this.token).catch(() => null),
      listNotifications(boardId, this.token).catch(() => null),
    ]);
    if (this.destroyed) return;
    if (threads) {
      this.threads.clear();
      for (const thread of threads.threads) this.threads.set(thread.id, thread);
    }
    this.update({
      threads: this.sortedThreads(),
      ...(people ? { people: people.people } : {}),
      ...(notifications ? this.withNotifications(notifications.notifications) : {}),
    });
  }

  async create(input: { objectId: string | null; x: number; y: number; body: string; mentions: string[] }) {
    const { thread } = await createThread(this.session.boardId, this.token, input);
    this.upsert(thread);
    return thread;
  }

  async reply(threadId: string, input: { body: string; mentions: string[] }) {
    this.upsert((await replyToThread(this.session.boardId, this.token, threadId, input)).thread);
  }

  async resolve(threadId: string, resolved: boolean) {
    this.upsert((await resolveThread(this.session.boardId, this.token, threadId, resolved)).thread);
  }

  /** Resolves every open thread, or one critique's findings; the changes arrive over the socket too. */
  async resolveAll(jobId?: string): Promise<number> {
    const { resolved } = await resolveAllThreads(this.session.boardId, this.token, jobId);
    await this.refresh();
    return resolved;
  }

  /** Applies an AI finding's fix; returns the AI batch id (to undo it, or to put it in this person's history). */
  async applyFix(threadId: string): Promise<string> {
    const { batchId, thread } = await applyFindingFix(this.session.boardId, this.token, threadId);
    this.upsert(thread);
    return batchId;
  }

  async remove(threadId: string, commentId: string) {
    await deleteComment(this.session.boardId, this.token, threadId, commentId);
    const thread = this.threads.get(threadId);
    if (!thread) return;
    const comments = thread.comments.filter((comment) => comment.id !== commentId);
    if (comments.length === 0) this.threads.delete(threadId);
    else this.threads.set(threadId, { ...thread, comments });
    this.update({ threads: this.sortedThreads() });
  }

  /** Marks these notifications read (all unread ones when no ids are given). */
  async markRead(ids?: string[]) {
    const now = new Date().toISOString();
    const notifications = this.snapshot.notifications.map((n) =>
      !ids || ids.includes(n.id) ? { ...n, readAt: n.readAt ?? now } : n,
    );
    this.update(this.withNotifications(notifications));
    await markNotificationsRead(this.session.boardId, this.token, ids).catch(() => undefined);
  }

  destroy(): void {
    this.destroyed = true;
    for (const cleanup of this.cleanups) cleanup();
  }

  private onMessage(message: unknown): void {
    const typed = message as CommentMessage | NotificationMessage | undefined;
    if (typed?.type === COMMENT_THREAD_MESSAGE && typed.thread.boardId === this.session.boardId) {
      this.upsert(typed.thread);
    } else if (typed?.type === COMMENT_THREAD_DELETED_MESSAGE && typed.boardId === this.session.boardId) {
      this.threads.delete(typed.threadId);
      this.update({ threads: this.sortedThreads() });
    } else if (typed?.type === NOTIFICATION_MESSAGE) {
      if (this.snapshot.notifications.some((n) => n.id === typed.notification.id)) return;
      this.update(this.withNotifications([typed.notification, ...this.snapshot.notifications]));
      for (const listener of this.notificationListeners) listener(typed.notification);
    }
  }

  /** Keeps the newest version of a thread (an API answer may arrive after a newer broadcast). */
  private upsert(thread: ThreadInfo): void {
    const known = this.threads.get(thread.id);
    if (known && Date.parse(known.updatedAt) > Date.parse(thread.updatedAt)) return;
    this.threads.set(thread.id, thread);
    this.update({ threads: this.sortedThreads() });
  }

  private sortedThreads(): ThreadInfo[] {
    return [...this.threads.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  }

  private withNotifications(notifications: NotificationInfo[]) {
    return { notifications, unread: notifications.filter((n) => !n.readAt).length };
  }

  private update(change: Partial<CommentsSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...change };
    for (const listener of this.listeners) listener();
  }
}
