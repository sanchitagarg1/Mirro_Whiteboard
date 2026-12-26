import { createThread, type Database, threadsOfJob } from '@mirro/db';
import {
  AI_AUTHOR_NAME,
  type AiJobKind,
  type AiProviderName,
  aliasFor,
  applyClusterResult,
  applyDiagramResult,
  applySummaryResult,
  type ClusterInput,
  COMMENT_THREAD_MESSAGE,
  type CommentMessage,
  type CreateAiJob,
  type CritiqueInput,
  clusterOutputSchema,
  critiqueOutputSchema,
  type DiagramInput,
  diagramOutputSchema,
  findingBody,
  getObject,
  getObjects,
  getVotes,
  nodeAliasFor,
  normalizeCritique,
  normalizeSummary,
  normalizeThemes,
  objectAliasFor,
  type SummaryInput,
  summaryOutputSchema,
  voiceResultSchema,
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
    case 'critique': {
      const all = getObjects(doc);
      const wanted = request.input.objectIds ? new Set(request.input.objectIds) : null;
      for (let grew = wanted !== null; grew && wanted; ) {
        const before = wanted.size;
        for (const object of all) if (object.parentId && wanted.has(object.parentId)) wanted.add(object.id);
        grew = wanted.size > before;
      }
      const shapes = all
        .filter((o) => o.type !== 'frame' && o.type !== 'connector' && o.text.trim() !== '')
        .filter((o) => !wanted || wanted.has(o.id))
        .sort((a, b) => a.y - b.y || a.x - b.x)
        .slice(0, MAX_SUMMARY_OBJECTS);
      if (shapes.length < 2) return { error: 'select a diagram (at least two labelled shapes) to review' };
      return {
        input: { objectIds: shapes.map((o) => o.id), viewport: request.input.viewport } satisfies CritiqueInput,
      };
    }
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
    case 'critique': {
      const ids = (input as CritiqueInput).objectIds;
      const aliasOf = new Map(ids.map((id, index) => [id, nodeAliasFor(index)]));
      const nodes = ids.flatMap((id, index) => {
        const object = getObject(doc, id);
        if (!object) return [];
        const frame = object.parentId ? getObject(doc, object.parentId) : undefined;
        const role = object.type === 'sticky' || object.type === 'text' ? 'note' : object.type;
        return [
          {
            alias: nodeAliasFor(index),
            shape: role,
            label: object.text.slice(0, MAX_TEXT),
            ...(frame?.text ? { group: frame.text.slice(0, 80) } : {}),
          },
        ];
      });
      const edges = getObjects(doc)
        .filter((o) => o.type === 'connector' && o.from && o.to && aliasOf.has(o.from) && aliasOf.has(o.to))
        .map((o) => ({
          from: aliasOf.get(o.from as string),
          to: aliasOf.get(o.to as string),
          label: o.text.slice(0, 80),
        }));
      return nodes.length >= 2 ? { nodes, edges } : null;
    }
    case 'voice':
      return {}; // the recording itself is added by the claim route (it is stored apart from the board)
    case 'summary': {
      const votes = getVotes(doc).counts; // a guided session's votes say what the group cares about most
      const objects = (input as SummaryInput).objectIds.flatMap((id, index) => {
        const object = getObject(doc, id);
        if (!object) return [];
        const frame = object.parentId ? getObject(doc, object.parentId) : undefined;
        const count = votes.get(id) ?? 0;
        return [
          {
            alias: objectAliasFor(index),
            type: object.type,
            text: object.text.slice(0, MAX_TEXT),
            ...(frame?.text ? { frame: frame.text.slice(0, 80) } : {}),
            ...(count > 0 ? { votes: count } : {}),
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
  critique: 'Before AI critique',
  voice: 'Before voice notes',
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
  database: Database,
  request: ApplyRequest,
): Promise<{ outcome: string; result?: unknown } | { error: string }> {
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
    case 'voice': {
      // Nothing is applied: the ideas go back to the person who recorded them, to preview and add themselves.
      const output = voiceResultSchema.safeParse(request.output);
      if (!output.success) return { error: 'the AI returned something unusable' };
      const ideas = output.data.ideas.length;
      return {
        outcome: ideas ? `${plural(ideas, 'idea', 'ideas')} to review` : 'no ideas heard',
        result: output.data,
      };
    }
    case 'critique': {
      const output = critiqueOutputSchema.safeParse(request.output);
      if (!output.success) return { error: 'the AI returned something unusable' };
      if ((await threadsOfJob(database.db, boardId, jobId)).length > 0) return { outcome: 'already applied' };
      const input = request.input as CritiqueInput;
      const posts = await sync.withBoard(boardId, {}, (doc) => {
        const live = input.objectIds.map((id) => (getObject(doc, id) ? id : null));
        const nameOf = (id: string) => getObject(doc, id)?.text.trim() || 'a shape';
        return normalizeCritique(output.data, live, jobId, provider).map((finding) => {
          const anchor = getObject(doc, finding.targets[0] as string);
          return {
            finding,
            body: findingBody(finding, nameOf),
            objectId: anchor?.id ?? null,
            x: anchor ? anchor.x + anchor.w : 0,
            y: anchor ? anchor.y : 0,
          };
        });
      });
      for (const post of posts) {
        const { thread } = await createThread(database.db, {
          boardId,
          objectId: post.objectId,
          x: post.x,
          y: post.y,
          author: { id: null, name: AI_AUTHOR_NAME },
          body: post.body.slice(0, 4000),
          mentions: [],
          ai: post.finding,
        });
        sync.broadcast(boardId, { type: COMMENT_THREAD_MESSAGE, thread } satisfies CommentMessage);
      }
      return {
        outcome: posts.length
          ? `${plural(posts.length, 'finding', 'findings')} posted as comments`
          : 'no problems found',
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
  critique: critiqueOutputSchema,
  voice: voiceResultSchema,
} as const satisfies Record<AiJobKind, unknown>;
