import { existsSync } from 'node:fs';

/** Loads `.env` from the current directory if it exists. Variables already set in the environment win. */
export function loadDotEnv(file = '.env'): boolean {
  if (!existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

/**
 * An empty value (e.g. `DATABASE_URL=` left in .env) means "not set", not "set to an empty string".
 * Config schemas parse the result of this, so defaults apply to empty values too.
 */
export function presentEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== ''),
  );
}
