import type { Logger } from '@mirro/runtime';
import type { AiProviderName } from '@mirro/shared';
import { demoProvider } from './demo';
import { geminiBackend } from './gemini';
import { groqBackend } from './groq';
import {
  type AiProvider,
  type FetchFn,
  PROVIDER_LABELS,
  providerChain,
  sleep as realSleep,
  type SleepFn,
  structuredProvider,
} from './provider';

/** `auto`: Gemini if its key is set, then Groq if its key is set; no key at all: the demo provider. */
export const AI_PROVIDER_CHOICES = ['auto', 'gemini', 'groq', 'demo'] as const;
export type AiProviderChoice = (typeof AI_PROVIDER_CHOICES)[number];

export interface AiSettings {
  provider: AiProviderChoice;
  geminiApiKey?: string;
  groqApiKey?: string;
  geminiModel: string;
  groqModel: string;
  timeoutMs: number;
}

/**
 * Which providers run, in order. The primary comes from AI_PROVIDER (Gemini by default); the other real provider is
 * the fallback when its key is set. The demo provider runs only with no key at all, or when AI_PROVIDER=demo asks
 * for it: it is never a silent fallback once a key is set (section 6).
 */
export function chooseProviders(
  settings: Pick<AiSettings, 'provider' | 'geminiApiKey' | 'groqApiKey'>,
): AiProviderName[] {
  const keyed: AiProviderName[] = [];
  if (settings.geminiApiKey) keyed.push('gemini');
  if (settings.groqApiKey) keyed.push('groq');
  switch (settings.provider) {
    case 'demo':
      return ['demo'];
    case 'auto':
      return keyed.length > 0 ? keyed : ['demo'];
    default: {
      const primary = settings.provider;
      return [primary, ...keyed.filter((name) => name !== primary)];
    }
  }
}

export function createAiProvider(
  settings: AiSettings,
  { logger, fetch = globalThis.fetch, sleep = realSleep }: { logger: Logger; fetch?: FetchFn; sleep?: SleepFn },
): { provider: AiProvider; chain: AiProviderName[]; description: string } {
  const http = { fetch, sleep, timeoutMs: settings.timeoutMs };
  const chain = chooseProviders(settings);
  const providers = chain.map((name): AiProvider => {
    if (name === 'demo') return demoProvider();
    if (name === 'gemini') {
      if (!settings.geminiApiKey) throw new Error('AI_PROVIDER=gemini needs GEMINI_API_KEY');
      return structuredProvider(geminiBackend({ apiKey: settings.geminiApiKey, model: settings.geminiModel, http }));
    }
    if (!settings.groqApiKey) throw new Error('AI_PROVIDER=groq needs GROQ_API_KEY');
    return structuredProvider(groqBackend({ apiKey: settings.groqApiKey, model: settings.groqModel, http }));
  });
  const description = providers
    .map((provider, index) => {
      const what =
        provider.name === 'demo'
          ? 'Demo AI (built in, deterministic)'
          : `${PROVIDER_LABELS[provider.name]} (${provider.model})`;
      return index === 0 ? what : `fallback ${what}`;
    })
    .join(', ');
  return { provider: providerChain(providers, logger), chain, description };
}
