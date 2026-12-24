// Creates .env on first run and fills in generated secrets, so `npm run dev` and `npm start` need no manual setup.
// Secrets are random per machine and never printed. .env is git-ignored.

import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Settings that get a random value when empty or missing. */
export const GENERATED_SECRETS = ['INTERNAL_SECRET'];

const newSecret = () => randomBytes(32).toString('base64url');

/**
 * Pure part, unit-tested: returns the new file text and the names that were filled in.
 * `KEY=` (empty) or a missing key gets a value; a key that already has a value is never changed.
 */
export function fillSecrets(text, keys = GENERATED_SECRETS, generate = newSecret) {
  let result = text;
  const filled = [];
  for (const key of keys) {
    const line = new RegExp(`^${key}=(.*)$`, 'm');
    const match = result.match(line);
    if (match && match[1].trim() !== '') continue;
    const assignment = `${key}=${generate()}`;
    result = match ? result.replace(line, assignment) : `${result.replace(/\n*$/, '\n')}${assignment}\n`;
    filled.push(key);
  }
  return { text: result, filled };
}

/** Creates `.env` from `.env.example` if needed, then fills missing secrets. Returns what it did. */
export function ensureEnvFile(root = repoRoot) {
  const envPath = path.join(root, '.env');
  const created = !existsSync(envPath);
  if (created) copyFileSync(path.join(root, '.env.example'), envPath);
  const { text, filled } = fillSecrets(readFileSync(envPath, 'utf8'));
  if (filled.length > 0) writeFileSync(envPath, text);
  return { envPath, created, filled };
}

/** Same, with a one-line note for the terminal. */
export function ensureEnv(root = repoRoot) {
  const { created, filled } = ensureEnvFile(root);
  if (created) console.log('[setup] created .env from .env.example (edit it to change settings)');
  if (filled.length > 0) console.log(`[setup] generated ${filled.join(', ')} in .env`);
}

/** A setting as the server will see it: the environment wins, then .env. Empty values count as unset. */
export function envValue(key, root = repoRoot) {
  if (process.env[key]) return process.env[key];
  const envPath = path.join(root, '.env');
  const match = existsSync(envPath) ? readFileSync(envPath, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm')) : null;
  return match?.[1].trim() || undefined;
}

/** PORT as the server will see it, else 4000. */
export function configuredPort(root = repoRoot) {
  return Number(envValue('PORT', root) ?? 4000);
}
