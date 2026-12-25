import type { FetchFn } from './ai/provider';

export interface InternalResponse {
  status: number;
  body: unknown;
}

/**
 * The worker's only way to the data: the server's internal API, with `Authorization: Bearer <INTERNAL_SECRET>`
 * (section 3). The worker never opens the database.
 */
export function createInternalClient({
  serverUrl,
  internalSecret,
  fetch = globalThis.fetch,
  timeoutMs = 30_000,
}: {
  serverUrl: string;
  internalSecret: string;
  fetch?: FetchFn;
  timeoutMs?: number;
}) {
  return {
    async post(path: string, body: unknown): Promise<InternalResponse> {
      const response = await fetch(`${serverUrl}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${internalSecret}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed };
    },
  };
}

export type InternalClient = ReturnType<typeof createInternalClient>;
