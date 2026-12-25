import { type HttpOptions, InvalidOutputError, type ModelBackend, ProviderError, postJson } from './provider';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

interface GroqAnswer {
  choices?: Array<{ message?: { content?: unknown }; finish_reason?: string }>;
}

/**
 * Groq through its OpenAI-compatible chat API (Bearer key). JSON is forced with `response_format: json_object`, which
 * every Groq model supports; the system prompt describes the shape and Zod validates it. When the model fails to
 * produce JSON, Groq answers 400 `json_validate_failed`: that counts as an invalid answer, so the retry with the
 * error happens as for any other bad answer.
 */
export function groqBackend({
  apiKey,
  model,
  http,
  baseUrl = GROQ_BASE_URL,
}: {
  apiKey: string;
  model: string;
  http: HttpOptions;
  baseUrl?: string;
}): ModelBackend {
  return {
    name: 'groq',
    model,
    async complete({ system, user }, signal) {
      let data: GroqAnswer;
      try {
        data = (await postJson(
          'groq',
          `${baseUrl}/chat/completions`,
          {
            headers: { authorization: `Bearer ${apiKey}` },
            body: {
              model,
              messages: [
                { role: 'system', content: system },
                { role: 'user', content: user },
              ],
              response_format: { type: 'json_object' },
            },
            signal,
          },
          http,
        )) as GroqAnswer;
      } catch (error) {
        if (error instanceof ProviderError && error.code === 'json_validate_failed') {
          throw new InvalidOutputError('the reply was not valid JSON');
        }
        throw error;
      }
      const choice = data.choices?.[0];
      const text = choice?.message?.content;
      if (typeof text !== 'string' || !text.trim()) {
        if (choice?.finish_reason && choice.finish_reason !== 'stop') {
          throw new ProviderError('groq', `stopped without an answer (${choice.finish_reason})`);
        }
        throw new InvalidOutputError('the reply was empty');
      }
      return text;
    },
  };
}
