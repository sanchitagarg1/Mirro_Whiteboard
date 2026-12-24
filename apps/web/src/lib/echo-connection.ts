import type { EchoPing } from '@mirro/shared';

export type EchoStatus =
  | { state: 'connecting'; attempt: number }
  | { state: 'open'; latencyMs: number | null }
  | { state: 'waiting'; attempt: number; retryInMs: number; closeCode: number }
  | { state: 'stopped' };

/** Minimal WebSocket surface used here, so tests can pass a fake instead of the browser's WebSocket. */
export interface SocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface EchoConnectionOptions {
  createSocket?: (url: string) => SocketLike;
  pingEveryMs?: number;
  now?: () => number;
}

const OPEN = 1;
/** Waits between reconnect attempts. The last value repeats. */
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];

/**
 * Keeps one WebSocket to `/ws/echo` open, measures the round trip with a ping every few seconds, and reconnects
 * with increasing delays when the connection drops. The P0 page shows its status; P1 replaces it with the sync
 * provider, which has its own reconnect logic.
 */
export class EchoConnection {
  private socket: SocketLike | null = null;
  private status: EchoStatus = { state: 'stopped' };
  private readonly listeners = new Set<() => void>();
  /** Failed connection attempts since the last successful open. Picks the next reconnect delay. */
  private failures = 0;
  private nextPingId = 0;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly createSocket: (url: string) => SocketLike;
  private readonly pingEveryMs: number;
  private readonly now: () => number;

  constructor(
    private readonly url: string,
    options: EchoConnectionOptions = {},
  ) {
    this.createSocket = options.createSocket ?? ((target) => new WebSocket(target) as unknown as SocketLike);
    this.pingEveryMs = options.pingEveryMs ?? 5_000;
    this.now = options.now ?? (() => performance.now());
  }

  /** For React's useSyncExternalStore: returns the same object until the status changes. */
  getStatus = (): EchoStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  start(): void {
    if (this.status.state !== 'stopped') return;
    this.connect();
  }

  stop(): void {
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.onclose = null; // a deliberate close must not schedule a reconnect
      socket.close(1000, 'page closed');
    }
    this.setStatus({ state: 'stopped' });
  }

  /** Skips the remaining wait, e.g. when the browser reports it is back online. */
  retryNow(): void {
    if (this.status.state !== 'waiting') return;
    clearTimeout(this.retryTimer);
    this.connect();
  }

  private connect(): void {
    this.setStatus({ state: 'connecting', attempt: this.failures + 1 });
    const socket = this.createSocket(this.url);
    this.socket = socket;

    socket.onopen = () => {
      this.failures = 0;
      this.setStatus({ state: 'open', latencyMs: null });
      this.ping();
      this.pingTimer = setInterval(() => this.ping(), this.pingEveryMs);
    };

    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      try {
        const message = JSON.parse(event.data) as Partial<EchoPing>;
        if (message.type === 'ping' && typeof message.sentAt === 'number') {
          this.setStatus({ state: 'open', latencyMs: Math.round(this.now() - message.sentAt) });
        }
      } catch {
        // not one of our pings; ignore
      }
    };

    socket.onclose = (event) => {
      this.clearTimers();
      this.socket = null;
      this.failures += 1;
      const delays = RECONNECT_DELAYS_MS;
      const retryInMs = delays[Math.min(this.failures, delays.length) - 1] ?? 10_000;
      this.setStatus({ state: 'waiting', attempt: this.failures, retryInMs, closeCode: event.code });
      this.retryTimer = setTimeout(() => this.connect(), retryInMs);
    };

    // An error is always followed by a close event, which handles the reconnect.
    socket.onerror = () => {};
  }

  private ping(): void {
    if (this.socket?.readyState !== OPEN) return;
    const message: EchoPing = { type: 'ping', id: this.nextPingId++, sentAt: this.now() };
    this.socket.send(JSON.stringify(message));
  }

  private clearTimers(): void {
    clearInterval(this.pingTimer);
    clearTimeout(this.retryTimer);
  }

  private setStatus(status: EchoStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
