import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';

/**
 * Stacking order (section 4: "z is a fractional index with a client suffix for ties. Never store array positions").
 *
 * z = `<fractional key>.<client suffix>`, for example `a1V.k3x9`.
 * - The key comes from `fractional-indexing`: a new key can always be made between two others, so reordering one
 *   object writes one field instead of renumbering everyone.
 * - Two people can create a key at the same moment between the same neighbours and get the same key. The suffix
 *   (the creating replica's Yjs client id) makes the full value different, so the order is still total and the
 *   same on every replica.
 * - `.` sorts below every key character (0-9, A-Z, a-z), so comparing whole z strings gives key order first and
 *   suffix order only for equal keys. No parsing is needed to sort.
 */
const SEPARATOR = '.';
const SUFFIX = /^[0-9a-z]{1,16}$/;

export function zKey(z: string): string {
  const at = z.indexOf(SEPARATOR);
  return at === -1 ? z : z.slice(0, at);
}

export function makeZ(key: string, clientSuffix: string): string {
  return `${key}${SEPARATOR}${clientSuffix}`;
}

/** The suffix for a replica: its Yjs client id in base 36. */
export function clientSuffix(clientId: number): string {
  return clientId.toString(36);
}

function isValidKey(key: string): boolean {
  try {
    generateKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

/** True for a well-formed z value. Values written by a modified client are checked before being used as bounds. */
export function isValidZ(z: string): boolean {
  const at = z.indexOf(SEPARATOR);
  return at > 0 && isValidKey(z.slice(0, at)) && SUFFIX.test(z.slice(at + 1));
}

/** Total, deterministic order: z, then id. */
export function compareByZ(a: { z: string; id: string }, b: { z: string; id: string }): number {
  if (a.z !== b.z) return a.z < b.z ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function validKeys(zs: Iterable<string>): string[] {
  const keys: string[] = [];
  for (const z of zs) if (isValidZ(z)) keys.push(zKey(z));
  return keys.sort();
}

/** `count` new keys above every existing one, in ascending order. */
export function keysAbove(existingZs: Iterable<string>, count: number): string[] {
  const keys = validKeys(existingZs);
  return generateNKeysBetween(keys.at(-1) ?? null, null, count);
}

/** `count` new keys below every existing one, in ascending order. */
export function keysBelow(existingZs: Iterable<string>, count: number): string[] {
  const keys = validKeys(existingZs);
  return generateNKeysBetween(null, keys[0] ?? null, count);
}
