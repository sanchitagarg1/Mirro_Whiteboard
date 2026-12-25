import { voiceResultSchema } from '@mirro/shared';
import { describe, expect, it, vi } from 'vitest';
import { demoProvider } from './demo';
import type { FetchFn } from './provider';
import { runAiTask } from './tasks';
import { createTranscriber, DEMO_TRANSCRIPT, demoTranscriber, groqTranscriber } from './transcribe';

const KEY = 'groq-test-key-not-real';
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

function fakeFetch(...answers: Response[]) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: FormData }> = [];
  const fetch: FetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as FormData });
    const next = answers.shift();
    if (!next) throw new Error('unexpected request');
    return next;
  };
  return { fetch, calls };
}

const audio = new Uint8Array([26, 69, 223, 163, 1, 2, 3]); // the start of a WebM file, enough for a fake

describe('voice: speech to text (Bonus 2)', () => {
  it("sends the recording to Groq's Whisper as multipart, with the model, and returns the text", async () => {
    const { fetch, calls } = fakeFetch(json(200, { text: '  We should add dark mode.  ' }));
    const transcriber = groqTranscriber({
      apiKey: KEY,
      model: 'whisper-large-v3-turbo',
      http: { fetch, sleep: vi.fn(async () => {}), timeoutMs: 5_000 },
    });
    expect(await transcriber.transcribe(audio, 'audio/webm;codecs=opus')).toBe('We should add dark mode.');
    const [call] = calls;
    expect(call?.url).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
    expect(call?.headers.authorization).toBe(`Bearer ${KEY}`);
    const file = call?.body.get('file') as File;
    expect(file.name).toBe('recording.webm'); // the extension tells Groq the format
    expect(file.type).toBe('audio/webm');
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
    expect(call?.body.get('model')).toBe('whisper-large-v3-turbo');
    expect(call?.body.get('response_format')).toBe('json');
  });

  it('waits out a short 429, and says plainly when the key is rejected', async () => {
    const sleep = vi.fn(async () => {});
    const busy = fakeFetch(
      json(429, { error: { message: 'slow down' } }, { 'retry-after': '1' }),
      json(200, { text: 'ok' }),
    );
    const http = { fetch: busy.fetch, sleep, timeoutMs: 5_000 };
    expect(await groqTranscriber({ apiKey: KEY, model: 'm', http }).transcribe(audio, 'audio/mp4')).toBe('ok');
    expect(sleep).toHaveBeenCalledWith(1_000, undefined);
    const sent = busy.calls[0]?.body.get('file') as File | undefined;
    expect(sent?.name).toBe('recording.mp4');

    const denied = fakeFetch(json(401, { error: { message: 'Invalid API Key' } }));
    await expect(
      groqTranscriber({ apiKey: KEY, model: 'm', http: { ...http, fetch: denied.fetch } }).transcribe(
        audio,
        'audio/webm',
      ),
    ).rejects.toThrow('rejected the API key: Invalid API Key');
  });

  it('Groq transcribes when its key is set; with no key at all, the demo; with only a Gemini key, none (honest)', () => {
    const base = { provider: 'auto', groqTranscribeModel: 'm', timeoutMs: 1_000 };
    const sleep = async () => {};
    expect(createTranscriber({ ...base, groqApiKey: KEY }, { sleep })?.name).toBe('groq');
    expect(createTranscriber(base, { sleep })?.name).toBe('demo');
    expect(createTranscriber({ ...base, geminiApiKey: 'k' }, { sleep })).toBeNull();
    expect(createTranscriber({ ...base, provider: 'demo', groqApiKey: KEY }, { sleep })?.name).toBe('demo');
  });

  it('the voice task splits the transcript into ideas (demo: a labelled sample, one idea per sentence)', async () => {
    const context = { contentType: 'audio/webm', audio: Buffer.from(audio).toString('base64') };
    const { output, provider } = await runAiTask('voice', context, demoProvider(), { transcriber: demoTranscriber() });
    expect(provider).toBe('demo');
    expect(voiceResultSchema.parse(output)).toEqual({
      transcript: DEMO_TRANSCRIPT,
      transcribedBy: 'demo',
      ideas: [
        'Add a dark mode for late-night users',
        'The checkout is too slow on mobile',
        'Run a short survey with ten customers next week',
        'Offer a free trial for teams',
      ],
    });
  });

  it('without anyone to transcribe, the job fails with an honest message', async () => {
    const context = { contentType: 'audio/webm', audio: '' };
    await expect(runAiTask('voice', context, demoProvider(), { transcriber: null })).rejects.toThrow(
      'Voice notes need a Groq key (Groq transcribes speech); none is set.',
    );
  });
});
