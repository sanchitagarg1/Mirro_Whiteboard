/**
 * WebSocket endpoints, shared by the browser and the server so the two can never disagree.
 * Everything is served on one port (section 3), so these are paths, never full URLs.
 */
export const WS_PATHS = {
  /** Connectivity check: the server sends every message straight back (P0). */
  echo: '/ws/echo',
  /** Live board documents (Hocuspocus). One socket carries any board the token may open. */
  sync: '/ws/sync',
} as const;

/** Message the browser sends to `/ws/echo` to measure the round trip. The server echoes it unchanged. */
export interface EchoPing {
  type: 'ping';
  id: number;
  sentAt: number;
}
