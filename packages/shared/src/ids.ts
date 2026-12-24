/**
 * Web Crypto's getRandomValues exists in every browser (also on plain-http LAN pages, where crypto.randomUUID is
 * missing because they are not a secure context) and in Node 22. Declared locally because this package loads no
 * DOM or Node types.
 */
declare const crypto: { getRandomValues<T extends Uint8Array>(array: T): T };

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const UNBIASED_LIMIT = 248; // 4 * 62: bytes at or above this are skipped so every character is equally likely

/** A random id of `length` base-62 characters. The default 21 characters carry about 125 bits of randomness. */
export function newId(length = 21): string {
  let id = '';
  while (id.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (byte >= UNBIASED_LIMIT) continue;
      id += ALPHABET[byte % 62];
      if (id.length === length) break;
    }
  }
  return id;
}
