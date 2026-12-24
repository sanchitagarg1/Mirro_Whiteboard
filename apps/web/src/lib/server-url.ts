/**
 * Every server address is derived from the page's own address (section 3: "Use relative URLs everywhere and derive
 * ws:// or wss:// from the page address. Never hardcode localhost."). The same build then works on localhost, on a
 * LAN address from a phone, and through any HTTPS tunnel, because page, API and WebSockets share one origin.
 */
type PageLocation = Pick<Location, 'protocol' | 'host'>;

/** `wss://` when the page was loaded over HTTPS (a tunnel), `ws://` otherwise. */
export function webSocketUrl(path: string, location: PageLocation = window.location): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${location.host}${path}`;
}
