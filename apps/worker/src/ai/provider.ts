import type { Logger } from '@mirro/runtime';
import type { AiProviderName } from '@mirro/shared';
import { z } from 'zod';
import type { DemoTask } from './demo';

/**
 * The provider layer (section 6): one interface, `generate(schema, prompt)`. Gemini is the primary, Groq the
 * fallback, and a built-in deterministic provider stands in only when no key is set. Every real provider forces JSON
 * output, validates it with Zod, retries once with the validation error, and has timeouts and 429 backoff; the chain
 * then tries the next provider, and when all fail the error says so honestly.
 */
export interface Prompt {
  /** Our instructions (trusted). */
  system: string;
  /** The request, with all board text delimited as untrusted data. */
  user: string;
  /** The same request as data, for the built-in demo provider, which does not read prose. */
  task: DemoTask;
}

export interface Generated<T> {
  value: T;
  provider: AiProviderName;
  model: string;
}

export interface AiProvider {
  readonly name: AiProviderName;
  readonly model: string;
  generate<T>(schema: z.ZodType<T>, prompt: Prompt, options?: { signal?: AbortSignal }): Promise<Generated<T>>;
}

export const PROVIDER_LABELS: Record<AiProviderName, string> = { gemini: 'Gemini', groq: 'Groq', demo: 'Demo AI' };

/** A provider could not produce a usable answer. The message is safe to show people (it never holds a key). */
export class ProviderError extends Error {
  override name = 'ProviderError';
  constructor(
    readonly provider: AiProviderName,
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** The model answered, but not with what the schema asks for. Counts as one of the two tries. */
export class InvalidOutputError extends Error {
  override name = 'InvalidOutputError';
}

/** Every provider failed. */
export class AiUnavailableError extends Error {
  override name = 'AiUnavailableError';
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const sleep: SleepFn = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

export interface HttpOptions {
  fetch: FetchFn;
  sleep: SleepFn;
  /** Per request. A model that takes longer is given up on, and the chain moves on. */
  timeoutMs: number;
  /** Rate limited (429) or briefly down (5xx): retry this many times, waiting as the server asks. */
  maxRetries?: number;
  /** A 429 that asks for a longer wait than this is not waited for; the next provider is tried instead. */
  maxWaitMs?: number;
}

/**
 * POSTs JSON and returns the parsed answer. Retries 429 and 5xx with backoff (the server's Retry-After, or Gemini's
 * RetryInfo, else 1 s, 2 s...). The job's signal cancels everything at once.
 */
export async function postJson(
  provider: AiProviderName,
  url: string,
  { headers, body, signal }: { headers: Record<string, string>; body: unknown; signal?: AbortSignal },
  { fetch, sleep, timeoutMs, maxRetries = 2, maxWaitMs = 20_000 }: HttpOptions,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    const signals = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const timedOut = (error as Error).name === 'TimeoutError';
      throw new ProviderError(provider, timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : 'unreachable');
    }
    const text = await response.text();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    if (response.ok) {
      if (data === undefined) throw new ProviderError(provider, 'answered with something that is not JSON');
      return data;
    }
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < maxRetries) {
      const wait = retryAfterMs(response, data) ?? 1_000 * 2 ** attempt;
      if (wait <= maxWaitMs) {
        await sleep(wait, signal);
        continue;
      }
    }
    const { message, code } = errorOf(data);
    const what =
      response.status === 429
        ? 'is rate limited (free quota used up for now)'
        : response.status === 401 || response.status === 403
          ? 'rejected the API key'
          : `answered HTTP ${response.status}`;
    throw new ProviderError(provider, message ? `${what}: ${clip(message, 160)}` : what, response.status, code);
  }
}

/** Retry-After in seconds or as a date, or Gemini's `RetryInfo.retryDelay` ("17s"). */
export function retryAfterMs(response: Response, data: unknown): number | undefined {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const details = (data as { error?: { details?: Array<{ retryDelay?: unknown }> } } | undefined)?.error?.details;
  for (const detail of details ?? []) {
    const match = typeof detail.retryDelay === 'string' ? /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay) : null;
    if (match) return Number(match[1]) * 1000;
  }
  return undefined;
}

function errorOf(data: unknown): { message?: string; code?: string } {
  const error = (data as { error?: unknown } | undefined)?.error;
  if (typeof error === 'string') return { message: error };
  if (error && typeof error === 'object') {
    const { message, code, status } = error as { message?: unknown; code?: unknown; status?: unknown };
    return {
      message: typeof message === 'string' ? message : undefined,
      code: typeof code === 'string' ? code : typeof status === 'string' ? status : undefined,
    };
  }
  return {};
}

export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** What a model backend does: one call, returning the model's raw text. */
export interface ModelBackend {
  readonly name: AiProviderName;
  readonly model: string;
  complete(
    request: { system: string; user: string; jsonSchema: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<string>;
}

/**
 * A provider from a model backend: forces JSON (the backend asks for it), parses and validates with Zod, and on a bad
 * answer asks once more, telling the model what was wrong. A second bad answer fails this provider.
 */
export function structuredProvider(backend: ModelBackend): AiProvider {
  return {
    name: backend.name,
    model: backend.model,
    async generate<T>(schema: z.ZodType<T>, prompt: Prompt, { signal }: { signal?: AbortSignal } = {}) {
      const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema) as Record<string, unknown>;
      let user = prompt.user;
      let problem = '';
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const text = await backend.complete({ system: prompt.system, user, jsonSchema }, signal);
          const parsed = schema.safeParse(parseJson(text));
          if (parsed.success) return { value: parsed.data, provider: backend.name, model: backend.model };
          problem = clip(z.prettifyError(parsed.error), 600);
        } catch (error) {
          if (!(error instanceof InvalidOutputError)) throw error;
          problem = clip(error.message, 600);
        }
        user = `${prompt.user}\n\nYour previous reply was rejected: ${problem}\nReply again with only a JSON object that follows the rules.`;
      }
      throw new ProviderError(
        backend.name,
        `gave an unusable answer twice (${clip(problem.replace(/\s+/g, ' '), 160)})`,
      );
    },
  };
}

/** The model's text as JSON. Tolerates a Markdown code fence around it; anything else is an invalid answer. */
export function parseJson(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new InvalidOutputError('the reply was not valid JSON');
  }
}

/**
 * Tries each provider in order (Gemini, then Groq). A cancelled job stops at once and never falls back. When every
 * provider fails, the error names each one and why, which is what the panel shows.
 */
export function providerChain(providers: readonly AiProvider[], logger: Logger): AiProvider {
  const [first] = providers;
  if (!first) throw new Error('providerChain needs at least one provider');
  return {
    name: first.name,
    model: first.model,
    async generate<T>(schema: z.ZodType<T>, prompt: Prompt, options: { signal?: AbortSignal } = {}) {
      const failures: string[] = [];
      for (const [index, provider] of providers.entries()) {
        try {
          return await provider.generate(schema, prompt, options);
        } catch (error) {
          if (options.signal?.aborted) throw options.signal.reason;
          const reason = error instanceof ProviderError ? error.message : 'failed unexpectedly';
          failures.push(`${PROVIDER_LABELS[provider.name]} ${reason}`);
          const next = providers[index + 1];
          logger.warn(
            {
              provider: provider.name,
              model: provider.model,
              reason,
              err: error instanceof ProviderError ? undefined : error,
            },
            next ? `AI provider failed; trying ${PROVIDER_LABELS[next.name]}` : 'AI provider failed',
          );
        }
      }
      throw new AiUnavailableError(clip(`The AI is unavailable right now. ${failures.join('. ')}.`, 480));
    },
  };
}
