import { clusterOutputSchema } from '@mirro/shared';
import { describe, expect, it, vi } from 'vitest';
import { demoProvider } from './demo';
import { geminiBackend } from './gemini';
import { groqBackend } from './groq';
import { clusterPrompt } from './prompts';
import {
  AiUnavailableError,
  type FetchFn,
  type HttpOptions,
  ProviderError,
  providerChain,
  retryAfterMs,
  structuredProvider,
} from './provider';
import { chooseProviders, createAiProvider } from './providers';

const logger = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never;
const prompt = clusterPrompt([
  { alias: 's1', text: 'checkout is slow' },
  { alias: 's2', text: 'checkout fails' },
]);
const good = { themes: [{ label: 'Checkout', reason: 'Both are about checkout.', aliases: ['s1', 's2'] }] };
const GEMINI_KEY = 'gemini-test-key-not-real';
const GROQ_KEY = 'groq-test-key-not-real';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const geminiText = (text: string, extraParts: unknown[] = []) =>
  json(200, { candidates: [{ content: { parts: [...extraParts, { text }] }, finishReason: 'STOP' }] });
const groqText = (text: string) => json(200, { choices: [{ message: { content: text }, finish_reason: 'stop' }] });

/** A fake fetch answering from a queue, recording each request. */
function fakeFetch(...answers: Array<Response | ((init: RequestInit) => Promise<Response>)>) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    });
    const next = answers.shift();
    if (!next) throw new Error('unexpected request');
    return typeof next === 'function' ? next(init) : next;
  };
  return { fetch, calls };
}

const http = (fetch: FetchFn, extra: Partial<HttpOptions> = {}): HttpOptions => ({
  fetch,
  sleep: vi.fn(async () => {}),
  timeoutMs: 5_000,
  ...extra,
});
const gemini = (fetch: FetchFn, extra: Partial<HttpOptions> = {}) =>
  structuredProvider(geminiBackend({ apiKey: GEMINI_KEY, model: 'gemini-test', http: http(fetch, extra) }));
const groq = (fetch: FetchFn, extra: Partial<HttpOptions> = {}) =>
  structuredProvider(groqBackend({ apiKey: GROQ_KEY, model: 'groq-test', http: http(fetch, extra) }));

describe('Gemini', () => {
  it('forces JSON with the schema, sends the key in a header, skips thought parts and validates the answer', async () => {
    const { fetch, calls } = fakeFetch(geminiText(JSON.stringify(good), [{ text: 'thinking...', thought: true }]));
    const answer = await gemini(fetch).generate(clusterOutputSchema, prompt);
    expect(answer).toEqual({ value: good, provider: 'gemini', model: 'gemini-test' });
    const [call] = calls;
    expect(call?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
    expect(call?.headers['x-goog-api-key']).toBe(GEMINI_KEY);
    expect(call?.url).not.toContain(GEMINI_KEY); // never in the URL, where it could be logged
    const config = call?.body.generationConfig as Record<string, unknown>;
    expect(config.responseMimeType).toBe('application/json');
    expect(config.responseJsonSchema).toMatchObject({ type: 'object', required: ['themes'] });
    expect(config.responseJsonSchema).not.toHaveProperty('$schema');
    expect(JSON.stringify(call?.body.systemInstruction)).toContain('untrusted');
  });

  it('asks again without the schema when the model rejects it (HTTP 400), and keeps JSON mode', async () => {
    const { fetch, calls } = fakeFetch(
      json(400, { error: { message: 'Invalid JSON payload', status: 'INVALID_ARGUMENT' } }),
      geminiText(JSON.stringify(good)),
      geminiText(JSON.stringify(good)),
    );
    const provider = gemini(fetch);
    await provider.generate(clusterOutputSchema, prompt);
    await provider.generate(clusterOutputSchema, prompt);
    const configs = calls.map((call) => call.body.generationConfig as Record<string, unknown>);
    expect(configs[0]).toHaveProperty('responseJsonSchema');
    expect(configs[1]).not.toHaveProperty('responseJsonSchema');
    expect(configs[2]).not.toHaveProperty('responseJsonSchema'); // remembered
    expect(configs[1]?.responseMimeType).toBe('application/json');
  });

  it('retries once with the validation error, then succeeds', async () => {
    const { fetch, calls } = fakeFetch(
      geminiText(JSON.stringify({ themes: [{ label: 'x', aliases: ['s1'] }] })),
      geminiText(`\`\`\`json\n${JSON.stringify(good)}\n\`\`\``),
    );
    const answer = await gemini(fetch).generate(clusterOutputSchema, prompt);
    expect(answer.value).toEqual(good);
    const retryText = JSON.stringify(calls[1]?.body.contents);
    expect(retryText).toContain('previous reply was rejected');
    expect(retryText).toContain('reason');
  });

  it('fails after two unusable answers', async () => {
    const { fetch } = fakeFetch(geminiText('not json'), geminiText('{"themes": "no"}'));
    await expect(gemini(fetch).generate(clusterOutputSchema, prompt)).rejects.toThrow(/Gemini|unusable answer twice/);
  });

  it('waits as a 429 asks (Retry-After or RetryInfo), then succeeds', async () => {
    const sleep = vi.fn(async () => {});
    const { fetch } = fakeFetch(
      json(429, { error: { message: 'quota' } }, { 'retry-after': '2' }),
      json(429, {
        error: {
          message: 'quota',
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3s' }],
        },
      }),
      geminiText(JSON.stringify(good)),
    );
    await gemini(fetch, { sleep }).generate(clusterOutputSchema, prompt);
    expect(sleep.mock.calls.map((call) => (call as unknown[])[0])).toEqual([2_000, 3_000]);
  });

  it('does not wait out a long 429; says it is rate limited instead', async () => {
    const sleep = vi.fn(async () => {});
    const { fetch } = fakeFetch(json(429, { error: { message: 'quota exceeded' } }, { 'retry-after': '600' }));
    const failure = gemini(fetch, { sleep }).generate(clusterOutputSchema, prompt);
    await expect(failure).rejects.toThrow(/rate limited/);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('gives up on a slow model after the timeout', async () => {
    const { fetch } = fakeFetch(
      (init) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    );
    await expect(gemini(fetch, { timeoutMs: 30 }).generate(clusterOutputSchema, prompt)).rejects.toThrow(/timed out/);
  });

  it('says why an empty or blocked answer is empty', async () => {
    const blocked = fakeFetch(json(200, { promptFeedback: { blockReason: 'SAFETY' } }));
    await expect(gemini(blocked.fetch).generate(clusterOutputSchema, prompt)).rejects.toThrow(/refused.*SAFETY/);
    const cut = fakeFetch(json(200, { candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] }));
    await expect(gemini(cut.fetch).generate(clusterOutputSchema, prompt)).rejects.toThrow(/MAX_TOKENS/);
  });
});

describe('Groq', () => {
  it('uses JSON object mode with a Bearer key and validates the answer', async () => {
    const { fetch, calls } = fakeFetch(groqText(JSON.stringify(good)));
    const answer = await groq(fetch).generate(clusterOutputSchema, prompt);
    expect(answer).toEqual({ value: good, provider: 'groq', model: 'groq-test' });
    expect(calls[0]?.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${GROQ_KEY}`);
    expect(calls[0]?.body).toMatchObject({ model: 'groq-test', response_format: { type: 'json_object' } });
    const messages = (calls[0]?.body.messages ?? []) as Array<{ role: string }>;
    expect(messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('treats json_validate_failed as an unusable answer and asks once more', async () => {
    const { fetch, calls } = fakeFetch(
      json(400, { error: { message: 'Failed to generate JSON', code: 'json_validate_failed' } }),
      groqText(JSON.stringify(good)),
    );
    expect((await groq(fetch).generate(clusterOutputSchema, prompt)).value).toEqual(good);
    expect(JSON.stringify(calls[1]?.body.messages)).toContain('not valid JSON');
  });
});

describe('the provider chain', () => {
  it('falls back to Groq when Gemini fails', async () => {
    const geminiFetch = fakeFetch(json(500, { error: { message: 'down' } }), json(500, {}), json(500, {}));
    const groqFetch = fakeFetch(groqText(JSON.stringify(good)));
    const chain = providerChain([gemini(geminiFetch.fetch), groq(groqFetch.fetch)], logger);
    expect(await chain.generate(clusterOutputSchema, prompt)).toMatchObject({ provider: 'groq' });
  });

  it('when both fail, says so honestly, naming each, without any key', async () => {
    const geminiFetch = fakeFetch(json(403, { error: { message: 'API key not valid' } }));
    const groqFetch = fakeFetch(json(429, { error: { message: 'rate limit' } }, { 'retry-after': '900' }));
    const chain = providerChain([gemini(geminiFetch.fetch), groq(groqFetch.fetch)], logger);
    const error = await chain.generate(clusterOutputSchema, prompt).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiUnavailableError);
    const message = (error as Error).message;
    expect(message).toMatch(/^The AI is unavailable right now\. Gemini rejected the API key.*Groq is rate limited/);
    expect(message).not.toContain(GEMINI_KEY);
    expect(message).not.toContain(GROQ_KEY);
  });

  it('a cancelled job stops at once and never falls back', async () => {
    const controller = new AbortController();
    const geminiFetch = fakeFetch(async () => {
      controller.abort(new Error('cancelled'));
      throw new Error('aborted');
    });
    const groqFetch = fakeFetch();
    const chain = providerChain([gemini(geminiFetch.fetch), groq(groqFetch.fetch)], logger);
    await expect(chain.generate(clusterOutputSchema, prompt, { signal: controller.signal })).rejects.toThrow(
      'cancelled',
    );
    expect(groqFetch.calls).toHaveLength(0);
  });

  it('reads a Retry-After date', () => {
    const at = new Date(Date.now() + 5_000).toUTCString();
    const wait = retryAfterMs(new Response(null, { status: 429, headers: { 'retry-after': at } }), undefined);
    expect(wait).toBeGreaterThan(3_000);
    expect(wait).toBeLessThanOrEqual(5_000);
  });

  it('ProviderError keeps the status and code for the caller', () => {
    expect(new ProviderError('groq', 'x', 400, 'json_validate_failed')).toMatchObject({ status: 400 });
  });
});

describe('choosing providers (section 6: the demo is never a silent fallback when a key is set)', () => {
  it.each([
    [{ provider: 'auto' }, ['demo']],
    [{ provider: 'auto', geminiApiKey: 'k' }, ['gemini']],
    [{ provider: 'auto', groqApiKey: 'k' }, ['groq']],
    [{ provider: 'auto', geminiApiKey: 'k', groqApiKey: 'k' }, ['gemini', 'groq']],
    [{ provider: 'groq', geminiApiKey: 'k', groqApiKey: 'k' }, ['groq', 'gemini']],
    [{ provider: 'gemini', geminiApiKey: 'k' }, ['gemini']],
    [{ provider: 'demo', geminiApiKey: 'k' }, ['demo']],
  ] as const)('%j runs %j', (settings, chain) => {
    expect(chooseProviders(settings)).toEqual(chain);
  });

  it('describes the chain for the startup log without the keys', () => {
    const { description, chain } = createAiProvider(
      {
        provider: 'auto',
        geminiApiKey: GEMINI_KEY,
        groqApiKey: GROQ_KEY,
        geminiModel: 'gemini-3.8-flash',
        groqModel: 'openai/gpt-oss-120b',
        timeoutMs: 1_000,
      },
      { logger },
    );
    expect(chain).toEqual(['gemini', 'groq']);
    expect(description).toBe('Gemini (gemini-3.8-flash), fallback Groq (openai/gpt-oss-120b)');
  });

  it('the demo provider answers through the same interface and schema', async () => {
    const answer = await demoProvider().generate(clusterOutputSchema, prompt);
    expect(answer).toEqual({
      provider: 'demo',
      model: 'built-in',
      value: { themes: [{ label: 'Checkout', reason: 'Notes that mention "checkout".', aliases: ['s1', 's2'] }] },
    });
  });
});
