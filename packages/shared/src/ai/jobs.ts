import { z } from 'zod';

/**
 * AI jobs (section 6). A job is created by the API, claimed and run by the worker (which calls the model), and its
 * result is applied by the server as one edit. The job id is also the batch id, so a retry can never apply twice.
 */
export const AI_JOB_KINDS = ['cluster', 'diagram', 'summary', 'critique', 'voice'] as const;
export type AiJobKind = (typeof AI_JOB_KINDS)[number];

/** Section 6's states, in order. The last three are final. */
export const AI_JOB_STATES = [
  'queued',
  'reading',
  'thinking',
  'arranging',
  'applying',
  'done',
  'failed',
  'cancelled',
] as const;
export type AiJobState = (typeof AI_JOB_STATES)[number];
export const FINAL_AI_JOB_STATES: readonly AiJobState[] = ['done', 'failed', 'cancelled'];

/** Which model produced a result. "demo" is the built-in deterministic provider, used only when no key is set. */
export const AI_PROVIDERS = ['gemini', 'groq', 'demo'] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

/** What a person asks for. */
export const clusterInputSchema = z.strictObject({
  stickyIds: z
    .array(z.string().min(1).max(64))
    .min(2, 'select at least two stickies to cluster')
    .max(500, 'cluster at most 500 stickies at a time'),
});
export type ClusterInput = z.infer<typeof clusterInputSchema>;

/**
 * The part of the board the requester is looking at, in board coordinates: a diagram or a summary lands in the free
 * space nearest to it (section 6).
 */
export const viewportSchema = z.strictObject({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().positive(),
  h: z.number().finite().positive(),
});
export type ViewportBox = z.infer<typeof viewportSchema>;

/** Section 6 (b): "Test with 'draw the architecture of a URL shortener'." */
export const diagramInputSchema = z.strictObject({
  prompt: z.string().trim().min(3, 'describe the diagram in a few words').max(1000),
  viewport: viewportSchema,
});
export type DiagramInput = z.infer<typeof diagramInputSchema>;

/** Section 6 (c). Without object ids, the whole board is summarised (the server fills them in). */
export const summaryInputSchema = z.strictObject({
  objectIds: z.array(z.string().min(1).max(64)).max(500).optional(),
  viewport: viewportSchema,
});
/** Bonus 1, "Critique my system design": the selected diagram, or the whole board without a selection. */
export const critiqueInputSchema = z.strictObject({
  objectIds: z.array(z.string().min(1).max(64)).max(500).optional(),
  viewport: viewportSchema,
});
/** As stored on the job: the exact shapes and connectors read (their order gives the aliases n1, n2...). */
export type CritiqueInput = { objectIds: string[]; viewport: ViewportBox };

/** As stored on the job: always the exact objects (their order gives the aliases o1, o2...). */
export type SummaryInput = { objectIds: string[]; viewport: ViewportBox };

export const createAiJobSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cluster'), input: clusterInputSchema }),
  z.strictObject({ kind: z.literal('diagram'), input: diagramInputSchema }),
  z.strictObject({ kind: z.literal('summary'), input: summaryInputSchema }),
  z.strictObject({ kind: z.literal('critique'), input: critiqueInputSchema }),
]);
export type CreateAiJob = z.infer<typeof createAiJobSchema>;

/** What the model must return for clustering: themes over short aliases (s1, s2...), never object ids. */
export const clusterOutputSchema = z.strictObject({
  themes: z
    .array(
      z.strictObject({
        label: z.string().trim().min(1).max(60),
        reason: z.string().trim().max(240),
        aliases: z.array(z.string().max(12)).max(500),
      }),
    )
    .max(12),
});
export type ClusterOutput = z.infer<typeof clusterOutputSchema>;

/** A job as people on the board see it (the progress panel, the broadcast). */
export interface AiJobInfo {
  id: string;
  boardId: string;
  kind: AiJobKind;
  state: AiJobState;
  requestedBy: string | null;
  requestedByName: string | null;
  provider: AiProviderName | null;
  error: string | null;
  /** A short account of what was applied, when done ("4 themes, 12 stickies arranged"). */
  outcome: string | null;
  /** What a job hands back instead of a board edit (voice: the transcript and ideas to preview). */
  result: unknown;
  createdAt: string;
  updatedAt: string;
}

/** The stateless message the server broadcasts to everyone on the board when a job changes. */
export const AI_JOB_MESSAGE = 'ai-job';
export interface AiJobMessage {
  type: typeof AI_JOB_MESSAGE;
  job: AiJobInfo;
}

/** The alias the model sees for the sticky at `index` in the request (s1, s2...). */
export const aliasFor = (index: number) => `s${index + 1}`;

/**
 * Which provider the worker runs, as the interface shows it ("Demo AI, no key set" for demo). `online` is false when
 * no worker has called in for a while: jobs then wait in the queue.
 */
export interface AiWorkerInfo {
  provider: AiProviderName | null;
  online: boolean;
}
