import type { AiProviderName } from '@mirro/shared';
import { clip, type FetchFn, type HttpOptions, ProviderError, retryAfterMs } from './provider';

/** Speech to text (Bonus 2). One call: the recording in, the words out. */
export interface Transcriber {
  readonly name: AiProviderName;
  transcribe(audio: Uint8Array, contentType: string, options?: { signal?: AbortSignal }): Promise<string>;
}

export const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

const EXTENSIONS: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/flac': 'flac',
};

/**
 * Groq's Whisper (OpenAI-compatible `audio/transcriptions`, multipart: `file`, `model`, `response_format=json`;
 * the answer's `text`). The file name's extension tells Groq the format. Same rules as the chat providers: a timeout
 * combined with the job's cancel signal, 429 and 5xx retried twice as the server asks, a long 429 not waited out.
 */
export function groqTranscriber({
  apiKey,
  model,
  http,
  url = GROQ_TRANSCRIBE_URL,
}: {
  apiKey: string;
  model: string;
  http: HttpOptions;
  url?: string;
}): Transcriber {
  return {
    name: 'groq',
    async transcribe(audio, contentType, { signal } = {}) {
      const type = contentType.split(';')[0]?.trim().toLowerCase() ?? 'audio/webm';
      const filename = `recording.${EXTENSIONS[type] ?? 'webm'}`;
      const { fetch, sleep, timeoutMs, maxRetries = 2, maxWaitMs = 20_000 } = http;
      for (let attempt = 0; ; attempt++) {
        const form = new FormData();
        form.append('file', new Blob([audio], { type }), filename);
        form.append('model', model);
        form.append('response_format', 'json');
        let response: Response;
        try {
          response = await fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${apiKey}` },
            body: form,
            signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
          });
        } catch (error) {
          if (signal?.aborted) throw signal.reason;
          const timedOut = (error as Error).name === 'TimeoutError';
          throw new ProviderError(
            'groq',
            timedOut ? `timed out after ${Math.round(timeoutMs / 1000)} s` : 'unreachable',
          );
        }
        const text = await response.text();
        let data: { text?: unknown; error?: { message?: unknown } } | undefined;
        try {
          data = text ? JSON.parse(text) : undefined;
        } catch {
          data = undefined;
        }
        if (response.ok) {
          if (typeof data?.text !== 'string') throw new ProviderError('groq', 'returned no transcript');
          return data.text.trim();
        }
        if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
          const wait = retryAfterMs(response, data) ?? 1_000 * 2 ** attempt;
          if (wait <= maxWaitMs) {
            await sleep(wait, signal);
            continue;
          }
        }
        const message = typeof data?.error?.message === 'string' ? `: ${clip(data.error.message, 160)}` : '';
        const what =
          response.status === 429
            ? 'is rate limited (free quota used up for now)'
            : response.status === 401 || response.status === 403
              ? 'rejected the API key'
              : `answered HTTP ${response.status}`;
        throw new ProviderError('groq', `${what}${message}`, response.status);
      }
    },
  };
}

/** What the demo provider "hears" (no key set): a fixed sample, labelled as such, so the flow can be tried. */
export const DEMO_TRANSCRIPT =
  'We should add a dark mode for late-night users. The checkout is too slow on mobile. ' +
  "Let's run a short survey with ten customers next week. Maybe offer a free trial for teams.";

export function demoTranscriber(): Transcriber {
  return { name: 'demo', transcribe: async () => DEMO_TRANSCRIPT };
}

/**
 * Which transcriber runs: Groq's Whisper when its key is set; with no key at all, the demo. With only a Gemini key
 * there is none (null): voice then fails with an honest message instead of quietly using the demo.
 */
export function createTranscriber(
  settings: {
    provider: string;
    groqApiKey?: string;
    geminiApiKey?: string;
    groqTranscribeModel: string;
    timeoutMs: number;
  },
  { fetch = globalThis.fetch, sleep }: { fetch?: FetchFn; sleep: HttpOptions['sleep'] },
): Transcriber | null {
  if (settings.provider === 'demo') return demoTranscriber();
  if (settings.groqApiKey) {
    return groqTranscriber({
      apiKey: settings.groqApiKey,
      model: settings.groqTranscribeModel,
      http: { fetch, sleep, timeoutMs: settings.timeoutMs },
    });
  }
  return settings.geminiApiKey ? null : demoTranscriber();
}
