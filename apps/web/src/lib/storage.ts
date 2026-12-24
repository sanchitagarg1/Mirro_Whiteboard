/**
 * Per-tab storage that never throws. Private windows, blocked site data and some embedded browsers throw on any
 * `sessionStorage` access; then values live in memory for this page's lifetime instead. sessionStorage (not
 * localStorage) on purpose: each tab keeps its own token, so two tabs can be two different people (section 3).
 */
const memory = new Map<string, string>();

function session(): Storage | undefined {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

export const tabStorage = {
  get(key: string): string | null {
    try {
      return session()?.getItem(key) ?? memory.get(key) ?? null;
    } catch {
      return memory.get(key) ?? null;
    }
  },
  set(key: string, value: string): void {
    memory.set(key, value);
    try {
      session()?.setItem(key, value);
    } catch {
      // storage full or blocked: the in-memory copy is enough for this tab
    }
  },
  remove(key: string): void {
    memory.delete(key);
    try {
      session()?.removeItem(key);
    } catch {
      // nothing to do
    }
  },
};

/**
 * Small per-browser conveniences (minimap on or off), kept across visits in localStorage. Never throws, and the
 * page works the same without it: a missing value means the default.
 */
export const preferences = {
  get(key: string): string | null {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string): void {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // blocked or full: the choice lasts for this page only
    }
  },
};
