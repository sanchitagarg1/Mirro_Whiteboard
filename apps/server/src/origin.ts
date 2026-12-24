/**
 * Origin check for WebSocket handshakes, the defence against cross-site WebSocket hijacking: a page on another site
 * opening a socket to Mirro with the visitor's cookies. Browsers always send `Origin` on a handshake and page scripts
 * cannot change it.
 *
 * Section 3 requires accepting "the current host, whatever the tunnel name is", so instead of a fixed list the
 * origin is compared with the host the request was sent to: `localhost:4000`, `192.168.1.20:4000` or
 * `random-words.trycloudflare.com` all work without configuration. `allowedOrigins` adds extra origins for the
 * case where the web app is hosted on a different domain from the server.
 */
export interface OriginCheck {
  /** The `Origin` header, if any. */
  origin: string | undefined;
  /** The `Host` header. */
  host: string | undefined;
  /** First `X-Forwarded-Host` value, used only when `trustProxy` is on (a tunnel or load balancer sets it). */
  forwardedHost: string | undefined;
  trustProxy: boolean;
  /** Normalised origins such as `https://app.example.com`. */
  allowedOrigins: readonly string[];
}

export function isAllowedOrigin({ origin, host, forwardedHost, trustProxy, allowedOrigins }: OriginCheck): boolean {
  // No Origin: not a browser (tests, the smoke script, server-to-server). Those cannot carry a victim's cookies.
  if (origin === undefined) return true;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // includes the literal "null" sent by sandboxed iframes and file:// pages
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (allowedOrigins.includes(parsed.origin)) return true;

  const candidates = [host, trustProxy ? forwardedHost : undefined];
  return candidates.some((candidate) => candidate !== undefined && normaliseHost(candidate, parsed) === parsed.host);
}

/** Lower-cases a Host header and drops the port when it is the default for the origin's scheme, as URL.host does. */
function normaliseHost(host: string, origin: URL): string {
  const lower = host.trim().toLowerCase();
  const defaultPort = origin.protocol === 'https:' ? ':443' : ':80';
  return lower.endsWith(defaultPort) ? lower.slice(0, -defaultPort.length) : lower;
}

/** First value of a possibly comma-separated or repeated header (`X-Forwarded-Host: a, b`). */
export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  return first?.split(',')[0]?.trim() || undefined;
}
