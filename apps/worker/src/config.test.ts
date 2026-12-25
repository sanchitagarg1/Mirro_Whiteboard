import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from './config';

const base = { INTERNAL_SECRET: 'x'.repeat(32) };

describe('worker config: AI settings', () => {
  it('defaults to auto with the free-tier models, and empty keys count as unset', () => {
    const { ai } = loadWorkerConfig({ ...base, GEMINI_API_KEY: '', GROQ_API_KEY: '' });
    expect(ai).toEqual({
      provider: 'auto',
      geminiApiKey: undefined,
      groqApiKey: undefined,
      geminiModel: 'gemini-3.8-flash',
      groqModel: 'openai/gpt-oss-120b',
      groqTranscribeModel: 'whisper-large-v3-turbo',
      timeoutMs: 45_000,
      pollMs: 1_000,
    });
  });

  it('asking for a provider without its key is a startup error, not a silent demo', () => {
    expect(() => loadWorkerConfig({ ...base, AI_PROVIDER: 'gemini' })).toThrow(WorkerConfigError);
    expect(() => loadWorkerConfig({ ...base, AI_PROVIDER: 'groq', GEMINI_API_KEY: 'k' })).toThrow(/GROQ_API_KEY/);
    expect(() => loadWorkerConfig({ ...base, AI_PROVIDER: 'openai' })).toThrow(WorkerConfigError);
    expect(loadWorkerConfig({ ...base, AI_PROVIDER: 'groq', GROQ_API_KEY: ' k ' }).ai.groqApiKey).toBe('k');
  });
});
