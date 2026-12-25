import {
  type AiJobKind,
  type AiProviderName,
  aliasFor,
  applyClusterResult,
  applyDiagramResult,
  applySummaryResult,
  type ClusterInput,
  type CreateAiJob,
  clusterOutputSchema,
  type DiagramInput,
  diagramOutputSchema,
  getObject,
  getObjects,
  normalizeSummary,
  normalizeThemes,
  objectAliasFor,
  type SummaryInput,
  summaryOutputSchema,
} from '@mirro/shared';
import type { SyncServer } from '@mirro/sync';
import { layoutDiagram } from './diagram-layout';

/** A board's live document, as `sync.withBoard` hands it over. */
type Doc = Parameters<typeof getObjects>[0];

/** Text sent to the model is cut to this length (it is data, and long text adds little). */
const MAX_TEXT = 500;
/** A summary reads at most this many objects. */
const MAX_SUMMARY_OBJECTS = 300;

/**
 * What a request becomes on the job, checked against the live board when it is made. Only objects that exist count
 * (the request may name anything), and a summary without a selection becomes the board's written objects, in
 * reading order, so the aliases the model sees are fixed for the life of the job.
 */
export function prepareAiInput(request: CreateAiJob, doc: Doc): { input: unknown } | { error: string } {
  switch (request.kind) {
    case 'cluster': {
      const live = new Set(
        getObjects(doc)
          .filter((o) => o.type === 'sticky')
          .map((o) => o.id),
      );
      const stickyIds = [...new Set(request.input.stickyIds)].filter((id) => live.has(id));
      if (stickyIds.length < 2) return { error: 'select at least two stickies on this board' };
      return { input: { stickyIds } satisfies ClusterInput };
    }
    case 'diagram':
      return { input: request.input satisfies DiagramInput };
    case 'summary': {
      // What people wrote: notes, text and shapes. Frame titles go along as context of the notes inside them
      // (`aiContext`), and connector labels are not notes. A selected frame stands for everything inside it.
      const all = getObjects(doc);
      const wanted = request.input.objectIds ? new Set(request.input.objectIds) : null;
      for (let grew = wanted !== null; grew && wanted; ) {
        const before = wanted.size;
        for (const object of all) if (object.parentId && wanted.has(object.parentId)) wanted.add(object.id);
        grew = wanted.size > before;
      }
      const written = all.filter((o) => o.type !== 'frame' && o.type !== 'connector' && o.text.trim() !== '');
      const chosen = written
        .filter((o) => !wanted || wanted.has(o.id))
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .slice(0, MAX_SUMMARY_OBJECTS);
      if (chosen.length === 0) return { error: 'there is nothing written to summarise' };
      return { input: { objectIds: chosen.map((o) => o.id), viewport: request.input.viewport } satisfies SummaryInput };
    }
  }
}

/**
 * What the worker gets to send to the model: board text under short aliases, never object ids. Null when nothing
 * is left to work on (everything was deleted meanwhile).
 */
export function aiContext(kind: AiJobKind, input: unknown, doc: Doc): unknown | null {
  switch (kind) {
    case 'cluster': {
      const stickies = (input as ClusterInput).stickyIds.flatMap((id, index) => {
        const object = getObject(doc, id);
        return object?.type === 'sticky' ? [{ alias: aliasFor(index), text: object.text.slice(0, MAX_TEXT) }] : [];
      });
      return stickies.length > 0 ? { stickies } : null;
    }
    case 'diagram':
      return { prompt: (input as DiagramInput).prompt };
    case 'summary': {
      const objects = (input as SummaryInput).objectIds.flatMap((id, index) => {
        const object = getObject(doc, id);
        if (!object) return [];
        const frame = object.parentId ? getObject(doc, object.parentId) : undefined;
        return [
          {
            alias: objectAliasFor(index),
            type: object.type,
            text: object.text.slice(0, MAX_TEXT),
            ...(frame?.text ? { frame: frame.text.slice(0, 80) } : {}),
          },
        ];
      });
      return objects.length > 0 ? { objects } : null;
    }
  }
}

/** Version names saved just before an AI edit (section 5). */
export const VERSION_NAMES: Record<AiJobKind, string> = {
  cluster: 'Before AI cluster',
  diagram: 'Before AI diagram',
  summary: 'Before AI summary',
};

export interface ApplyRequest {
  jobId: string;
  boardId: string;
  kind: AiJobKind;
  input: unknown;
  output: unknown;
  provider: AiProviderName;
  requestedBy: string | null;
  requestedByName: string | null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Validates the model's output again (nothing that crosses a process boundary is trusted), and applies it to the
 * live board as ONE edit with its aiBatches record (batch id = job id; applying twice does nothing). The server makes
 * every id and coordinate. Returns the outcome people see, or why it could not be used.
 */
export async function applyAiResult(
  sync: SyncServer,
  request: ApplyRequest,
): Promise<{ outcome: string } | { error: string }> {
  const { jobId, boardId, requestedBy, requestedByName, provider } = request;
  const origin = { origin: { source: 'ai', batchId: jobId } };
  const common = { batchId: jobId, requestedBy, requestedByName, provider };

  switch (request.kind) {
    case 'cluster': {
      const output = clusterOutputSchema.safeParse(request.output);
      if (!output.success) return { error: 'the AI returned something unusable' };
      const themes = normalizeThemes(output.data, (request.input as ClusterInput).stickyIds);
      const result = await sync.withBoard(boardId, {}, (doc) => applyClusterResult(doc, { ...common, themes }, origin));
      if (!result) return { outcome: 'already applied' };
      const skipped = result.skipped ? `, ${result.skipped} skipped (deleted meanwhile)` : '';
      return {
        outcome: `${plural(result.frames.length, 'theme', 'themes')}, ${plural(result.moved, 'sticky', 'stickies')} arranged${skipped}`,
      };
    }
    case 'diagram': {
      const output = diagramOutputSchema.safeParse(request.output);
      if (!output.success) return { error: 'the AI returned a diagram that does not hold together' };
      const layout = await layoutDiagram(output.data);
      const near = (request.input as DiagramInput).viewport;
      const result = await sync.withBoard(boardId, {}, (doc) =>
        applyDiagramResult(doc, { ...common, layout, near }, origin),
      );
      if (!result) return { outcome: 'already applied' };
      const groups = result.groups ? `, ${plural(result.groups, 'group', 'groups')}` : '';
      return {
        outcome: `${plural(result.nodes, 'box', 'boxes')}, ${plural(result.edges, 'connection', 'connections')}${groups}`,
      };
    }
    case 'summary': {
      const output = summaryOutputSchema.safeParse(request.output);
      if (!output.success) return { error: 'the AI returned something unusable' };
      const input = request.input as SummaryInput;
      const result = await sync.withBoard(boardId, {}, (doc) => {
        const objects = input.objectIds.map((id) => {
          const object = getObject(doc, id);
          return object ? { id, text: object.text } : null;
        });
        const summary = normalizeSummary(output.data, objects);
        return applySummaryResult(doc, { ...common, summary, near: input.viewport }, origin);
      });
      if (!result) return { outcome: 'already applied' };
      return {
        outcome: `${plural(result.points, 'point', 'points')}, ${plural(result.actionItems, 'action item', 'action items')}`,
      };
    }
  }
}

/** The output each kind must match, checked before anything is applied. */
export const AI_OUTPUT_SCHEMAS = {
  cluster: clusterOutputSchema,
  diagram: diagramOutputSchema,
  summary: summaryOutputSchema,
} as const satisfies Record<AiJobKind, unknown>;
