import type { Logger } from '@mirro/runtime';

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
}>;

export interface HeartbeatOptions {
  serverUrl: string;
  internalSecret: string;
  intervalMs: number;
  logger: Logger;
  fetch?: FetchLike;
  /** Per-request limit, so a hung server cannot stall the loop. */
  timeoutMs?: number;
}

export type HeartbeatState = 'starting' | 'connected' | 'unreachable';

/**
 * Calls the server's `/internal/ping` on a fixed interval. P5 turns this loop into job claiming; for now it proves
 * the worker can reach the server and that both use the same INTERNAL_SECRET.
 *
 * Logs only on changes (waiting, first contact, lost, back), so a healthy worker stays quiet and a problem is easy
 * to spot.
 */
export function createHeartbeat({
  serverUrl,
  internalSecret,
  intervalMs,
  logger,
  fetch: fetchImpl = fetch as unknown as FetchLike,
  timeoutMs = 5_000,
}: HeartbeatOptions) {
  let state: HeartbeatState = 'starting';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let waitingLogged = false;
  const url = `${serverUrl}/internal/ping`;

  async function beat(): Promise<void> {
    let problem: string | undefined;
    try {
      const response = await fetchImpl(url, {
        headers: { authorization: `Bearer ${internalSecret}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401)
        problem = 'the server rejected INTERNAL_SECRET (server and worker must use the same .env)';
      else if (!response.ok) problem = `the server answered HTTP ${response.status}`;
    } catch (error) {
      problem = `cannot reach the server (${(error as Error).message})`;
    }

    if (problem === undefined) {
      if (state !== 'connected') {
        logger.info({ serverUrl }, state === 'starting' ? 'connected to the server' : 'reconnected to the server');
      }
      state = 'connected';
    } else if (state === 'starting') {
      // Normal under `npm run dev`: the worker often starts before the server listens. Not a warning yet.
      if (!waitingLogged) logger.info({ serverUrl, problem }, 'waiting for the server');
      waitingLogged = true;
    } else {
      if (state !== 'unreachable') logger.warn({ serverUrl, problem }, 'lost the server; will keep retrying');
      state = 'unreachable';
    }
  }

  async function loop(): Promise<void> {
    await beat();
    // Until the first contact, retry every second so `npm run dev` connects as soon as the server is up.
    if (!stopped)
      timer = setTimeout(() => void loop(), state === 'starting' ? Math.min(1_000, intervalMs) : intervalMs);
  }

  return {
    start: () => void loop(),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
    get state() {
      return state;
    },
    /** One check, for tests. */
    beat,
  };
}
