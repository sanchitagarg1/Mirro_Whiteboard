import {
  type AiJobKind,
  type AiProviderName,
  critiqueOutputSchema,
  diagramOutputSchema,
  summaryOutputSchema,
  voiceIdeasSchema,
} from '@mirro/shared';
import { clusterStickies } from './cluster';
import {
  critiquePrompt,
  diagramPrompt,
  type GraphEdgeForModel,
  type GraphNodeForModel,
  type ObjectForModel,
  type StickyForModel,
  summaryPrompt,
  voiceIdeasPrompt,
} from './prompts';
import { type AiProvider, AiUnavailableError, ProviderError } from './provider';
import type { Transcriber } from './transcribe';

/** What the server sends with a claimed job: board text under aliases, or the request itself. */
export type JobContext =
  | { stickies: StickyForModel[] }
  | { prompt: string }
  | { objects: ObjectForModel[] }
  | { nodes: GraphNodeForModel[]; edges: GraphEdgeForModel[] }
  | { contentType: string; audio: string };

/**
 * Runs one job's AI work: the right prompt and schema for its kind, through the provider chain (validation, the
 * retry with the error, the fallback). The server validates the answer again and applies it.
 */
export async function runAiTask(
  kind: AiJobKind,
  context: JobContext,
  provider: AiProvider,
  {
    signal,
    batchSize,
    transcriber,
  }: { signal?: AbortSignal; batchSize?: number; transcriber?: Transcriber | null } = {},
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
    case 'voice': {
      const { contentType, audio } = context as { contentType: string; audio: string };
      if (!transcriber) {
        throw new AiUnavailableError('Voice notes need a Groq key (Groq transcribes speech); none is set.');
      }
      let transcript: string;
      try {
        transcript = await transcriber.transcribe(Buffer.from(audio, 'base64'), contentType, { signal });
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const why = error instanceof ProviderError ? error.message : 'failed';
        throw new AiUnavailableError(`Transcribing the recording failed: Groq ${why}.`);
      }
      if (!transcript)
        return { output: { transcript: '', ideas: [], transcribedBy: transcriber.name }, provider: transcriber.name };
      const answer = await provider.generate(voiceIdeasSchema, voiceIdeasPrompt(transcript.slice(0, 5000)), { signal });
      return {
        output: { transcript: transcript.slice(0, 5000), ideas: answer.value.ideas, transcribedBy: transcriber.name },
        provider: answer.provider,
      };
    }
    case 'critique': {
      const { nodes, edges } = context as { nodes: GraphNodeForModel[]; edges: GraphEdgeForModel[] };
      const answer = await provider.generate(critiqueSchemaFor(nodes), critiquePrompt(nodes, edges), { signal });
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

/** The critique schema for this diagram: a target or connection that is not one of its shapes is an error. */
export function critiqueSchemaFor(nodes: readonly GraphNodeForModel[]) {
  const aliases = new Set(nodes.map((node) => node.alias.toLowerCase()));
  return critiqueOutputSchema.superRefine((critique, ctx) => {
    const used = critique.findings.flatMap((f) => [...f.targets, ...(f.addComponent?.connectTo ?? [])]);
    for (const alias of new Set(used.filter((a) => !aliases.has(a.toLowerCase())))) {
      ctx.addIssue({ code: 'custom', message: `"${alias}" is not one of the shapes; use only aliases from the data` });
    }
  });
}
