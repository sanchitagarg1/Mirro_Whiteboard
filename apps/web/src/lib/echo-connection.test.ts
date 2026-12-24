import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EchoConnection, RECONNECT_DELAYS_MS, type SocketLike } from './echo-connection';

/** A fake socket the test drives by hand: open it, deliver messages, drop it. */
class FakeSocket implements SocketLike {
  static created: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closedWith: number | undefined;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;

  constructor(readonly url: string) {
    FakeSocket.created.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.closedWith = code;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  echoLastPing() {
    this.onmessage?.({ data: this.sent.at(-1) });
  }
}

let clock = 0;
const latest = () => FakeSocket.created.at(-1) as FakeSocket;
const createConnection = () =>
  new EchoConnection('ws://test/ws/echo', {
    createSocket: (url) => new FakeSocket(url),
    pingEveryMs: 5_000,
    now: () => clock,
  });

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.created = [];
  clock = 0;
});
afterEach(() => vi.useRealTimers());

describe('EchoConnection', () => {
  it('connects, pings at once on open, and reports the round trip', () => {
    const connection = createConnection();
    connection.start();
    expect(connection.getStatus()).toEqual({ state: 'connecting', attempt: 1 });

    latest().open();
    expect(connection.getStatus()).toEqual({ state: 'open', latencyMs: null });
    expect(JSON.parse(latest().sent[0] ?? '')).toMatchObject({ type: 'ping', sentAt: 0 });

    clock = 42;
    latest().echoLastPing();
    expect(connection.getStatus()).toEqual({ state: 'open', latencyMs: 42 });

    vi.advanceTimersByTime(5_000);
    expect(latest().sent).toHaveLength(2); // the periodic ping
  });

  it('reconnects with increasing delays, and resets them after a successful connection', () => {
    const connection = createConnection();
    connection.start();

    latest().drop(); // attempt 1 failed
    expect(connection.getStatus()).toMatchObject({ state: 'waiting', retryInMs: RECONNECT_DELAYS_MS[0] });
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[0] ?? 0);
    expect(FakeSocket.created).toHaveLength(2);

    latest().drop(); // attempt 2 failed
    expect(connection.getStatus()).toMatchObject({ state: 'waiting', attempt: 2, retryInMs: RECONNECT_DELAYS_MS[1] });
    vi.advanceTimersByTime(RECONNECT_DELAYS_MS[1] ?? 0);

    latest().open();
    latest().drop(1001); // server restarted after a good connection: back to the shortest delay
    expect(connection.getStatus()).toMatchObject({
      state: 'waiting',
      retryInMs: RECONNECT_DELAYS_MS[0],
      closeCode: 1001,
    });
  });

  it('retryNow skips the remaining wait', () => {
    const connection = createConnection();
    connection.start();
    latest().drop();
    connection.retryNow();
    expect(FakeSocket.created).toHaveLength(2);
    expect(connection.getStatus()).toEqual({ state: 'connecting', attempt: 2 });
  });

  it('stop closes the socket and never reconnects', () => {
    const connection = createConnection();
    connection.start();
    latest().open();
    connection.stop();
    expect(latest().closedWith).toBe(1000);
    expect(connection.getStatus()).toEqual({ state: 'stopped' });
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.created).toHaveLength(1);
  });

  it('notifies subscribers on every status change', () => {
    const connection = createConnection();
    const listener = vi.fn();
    const unsubscribe = connection.subscribe(listener);
    connection.start();
    latest().open();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    latest().drop();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
