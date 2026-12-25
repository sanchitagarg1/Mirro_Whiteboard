import { type HttpOptions, InvalidOutputError, type ModelBackend, ProviderError, postJson } from './provider';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

interface GeminiAnswer {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
    finishReason?: string;
  }>;
  promptFeedback?: { blockReason?: string };
}

/**
 * Gemini through its REST API (`models/{model}:generateContent`, key in `x-goog-api-key`). JSON is forced with
 * `responseMimeType: application/json` and the schema is passed as `responseJsonSchema`. If a model rejects the
 * schema (HTTP 400), the call is repeated once without it, and from then on JSON mode alone is used: the answer is
 * still validated with Zod.
 */
export function geminiBackend({
  apiKey,
  model,
  http,
  baseUrl = GEMINI_BASE_URL,
}: {
  apiKey: string;
  model: string;
  http: HttpOptions;
  baseUrl?: string;
}): ModelBackend {
  let schemaRejected = false;
  const url = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const body = (system: string, user: string, jsonSchema: Record<string, unknown> | null) => ({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      ...(jsonSchema ? { responseJsonSchema: jsonSchema } : {}),
    },
  });
  const call = (payload: unknown, signal?: AbortSignal) =>
    postJson('gemini', url, { headers: { 'x-goog-api-key': apiKey }, body: payload, signal }, http);

  return {
    name: 'gemini',
    model,
    async complete({ system, user, jsonSchema }, signal) {
      let data: GeminiAnswer;
      try {
        data = (await call(body(system, user, schemaRejected ? null : jsonSchema), signal)) as GeminiAnswer;
      } catch (error) {
        if (!(error instanceof ProviderError && error.status === 400) || schemaRejected) throw error;
        schemaRejected = true;
        data = (await call(body(system, user, null), signal)) as GeminiAnswer;
      }
      const candidate = data.candidates?.[0];
      if (!candidate) {
        const blocked = data.promptFeedback?.blockReason;
        throw new ProviderError('gemini', blocked ? `refused the request (${blocked})` : 'returned no answer');
      }
      // Thinking models may return their thoughts as parts marked `thought`; only the answer counts.
      const text = (candidate.content?.parts ?? [])
        .filter((part) => part.thought !== true && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('');
      if (!text.trim()) {
        if (candidate.finishReason && candidate.finishReason !== 'STOP') {
          throw new ProviderError('gemini', `stopped without an answer (${candidate.finishReason})`);
        }
        throw new InvalidOutputError('the reply was empty');
      }
      return text;
    },
  };
}
