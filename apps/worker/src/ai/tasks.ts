import { type AiJobKind, type AiProviderName, diagramOutputSchema, summaryOutputSchema } from '@mirro/shared';
import { clusterStickies } from './cluster';
import { diagramPrompt, type ObjectForModel, type StickyForModel, summaryPrompt } from './prompts';
import type { AiProvider } from './provider';

/** What the server sends with a claimed job: board text under aliases, or the request itself. */
export type JobContext = { stickies: StickyForModel[] } | { prompt: string } | { objects: ObjectForModel[] };

/**
 * Runs one job's AI work: the right prompt and schema for its kind, through the provider chain (validation, the
 * retry with the error, the fallback). The server validates the answer again and applies it.
 */
export async function runAiTask(
  kind: AiJobKind,
  context: JobContext,
  provider: AiProvider,
  { signal, batchSize }: { signal?: AbortSignal; batchSize?: number } = {},
): Promise<{ output: unknown; provider: AiProviderName }> {
  switch (kind) {
    case 'cluster':
      return clusterStickies((context as { stickies: StickyForModel[] }).stickies, provider, { signal, batchSize });
    case 'diagram': {
      const { prompt } = context as { prompt: string };
      const answer = await provider.generate(diagramOutputSchema, diagramPrompt(prompt), { signal });
      return { output: answer.value, provider: answer.provider };
    }
    case 'summary': {
      const { objects } = context as { objects: ObjectForModel[] };
      const answer = await provider.generate(summarySchemaFor(objects), summaryPrompt(objects), { signal });
      return { output: answer.value, provider: answer.provider };
    }
  }
}

/** The summary schema for these notes: a source that is not one of their aliases is an error the model is told. */
export function summarySchemaFor(objects: readonly ObjectForModel[]) {
  const aliases = new Set(objects.map((object) => object.alias.toLowerCase()));
  return summaryOutputSchema.superRefine((summary, ctx) => {
    const lists = [summary.themes, summary.decisions, summary.openQuestions, summary.actionItems];
    const unknown = new Set(
      lists.flatMap((list) => list.flatMap((point) => point.sources)).filter((s) => !aliases.has(s.toLowerCase())),
    );
    for (const source of unknown) {
      ctx.addIssue({
        code: 'custom',
        message: `source "${source}" is not one of the notes; use only aliases from the data`,
      });
    }
  });
}
