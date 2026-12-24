/**
 * A fixed-window counter per key (an IP address, an email): at most `max` hits per `windowMs`. In memory, so each
 * server instance counts on its own; with two instances (P7) a client gets at most twice the limit, which is still a
 * firm cap on guessing passwords. Old windows are dropped as they expire, so memory stays bounded by active keys.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();
  private lastSweep = 0;

  constructor(
    readonly max: number,
    readonly windowMs: number,
  ) {}

  /** Counts one hit for `key`. When over the limit, says how many seconds until the window resets. */
  hit(key: string, now = Date.now()): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    this.sweep(now);
    let window = this.windows.get(key);
    if (!window || now - window.start >= this.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(key, window);
    }
    window.count++;
    if (window.count <= this.max) return { allowed: true };
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((window.start + this.windowMs - now) / 1000)) };
  }

  /** Whether `key` is currently over the limit, without counting a hit. */
  isLimited(key: string, now = Date.now()): boolean {
    const window = this.windows.get(key);
    return !!window && now - window.start < this.windowMs && window.count > this.max;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [key, window] of this.windows) if (now - window.start >= this.windowMs) this.windows.delete(key);
  }
}

/** Limits that can be tuned through the environment (the browser tests raise them; they sign up many accounts). */
export interface RateLimits {
  /** Sign-up and log-in attempts per IP address per 10 minutes. */
  authPerIp: number;
  /** Log-in attempts per email address per 10 minutes, whatever the IP (slows guessing one account's password). */
  loginPerEmail: number;
  /** API requests per IP address per minute. Valid eval tokens are never limited (section 1). */
  apiPerMinute: number;
}

export const DEFAULT_RATE_LIMITS: RateLimits = { authPerIp: 30, loginPerEmail: 10, apiPerMinute: 1200 };
