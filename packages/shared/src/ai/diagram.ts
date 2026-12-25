import type * as Y from 'yjs';
import { z } from 'zod';
import type { ObjectColor } from '../board/colors';
import { createObject, type OperationContext } from '../board/operations';
import type { ObjectType } from '../board/types';
import { aiBatchesMap, writeAiBatch } from './batches';
import type { AiProviderName, ViewportBox } from './jobs';
import { findFreeSpot, occupiedBoxes } from './place';

/** What a box in a diagram is. Each kind is drawn as a normal board object (section 6: rects, ellipses, text). */
export const DIAGRAM_NODE_KINDS = ['service', 'database', 'queue', 'client', 'external', 'note'] as const;
export type DiagramNodeKind = (typeof DIAGRAM_NODE_KINDS)[number];

const key = z.string().trim().min(1).max(24);

/**
 * Section 6 (b): the model returns nodes (label, kind), edges (from, to, label) and groups only. No coordinates,
 * no ids of ours: the server lays it out and makes every id. The checks below reject dangling edges and other
 * inconsistencies; as schema refinements, they reach the model as the validation error of its one retry.
 */
export const diagramOutputSchema = z
  .strictObject({
    nodes: z
      .array(z.strictObject({ id: key, label: z.string().trim().min(1).max(60), kind: z.enum(DIAGRAM_NODE_KINDS) }))
      .min(1)
      .max(40),
    edges: z.array(z.strictObject({ from: key, to: key, label: z.string().trim().max(40) })).max(80),
    groups: z
      .array(z.strictObject({ label: z.string().trim().min(1).max(60), nodes: z.array(key).min(1).max(40) }))
      .max(10),
  })
  .superRefine((diagram, ctx) => {
    for (const problem of diagramProblems(diagram)) ctx.addIssue({ code: 'custom', message: problem });
  });
export type DiagramOutput = z.infer<typeof diagramOutputSchema>;

/** Everything wrong with a diagram's structure, in words the model can act on. Empty when it is consistent. */
export function diagramProblems(diagram: {
  nodes: Array<{ id: string }>;
  edges: Array<{ from: string; to: string }>;
  groups: Array<{ label: string; nodes: string[] }>;
}): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const node of diagram.nodes) {
    if (ids.has(node.id)) problems.push(`node id "${node.id}" is used twice; every node needs its own id`);
    ids.add(node.id);
  }
  diagram.edges.forEach((edge, index) => {
    for (const end of [edge.from, edge.to]) {
      if (!ids.has(end)) problems.push(`edge ${index + 1} points to "${end}", which is not a node id (dangling edge)`);
    }
    if (edge.from === edge.to) problems.push(`edge ${index + 1} connects "${edge.from}" to itself`);
  });
  const grouped = new Map<string, string>();
  for (const group of diagram.groups) {
    for (const id of group.nodes) {
      if (!ids.has(id)) problems.push(`group "${group.label}" lists "${id}", which is not a node id`);
      const other = grouped.get(id);
      if (other !== undefined && other !== group.label) {
        problems.push(`node "${id}" is in two groups ("${other}" and "${group.label}"); put it in one`);
      }
      grouped.set(id, group.label);
    }
  }
  return problems;
}

/** A diagram laid out (by the server, with ELK): positions relative to the layout's top-left corner. */
export interface DiagramLayout {
  width: number;
  height: number;
  groups: Array<{ key: string; label: string; x: number; y: number; w: number; h: number }>;
  nodes: Array<{
    key: string;
    label: string;
    kind: DiagramNodeKind;
    group: string | null;
    x: number;
    y: number;
    w: number;
    h: number;
  }>;
  edges: Array<{ from: string; to: string; label: string }>;
}

/** How each kind is drawn. */
export const NODE_STYLE: Record<
  DiagramNodeKind,
  { type: ObjectType; color: ObjectColor | null; w: number; h: number }
> = {
  service: { type: 'rect', color: 'teal', w: 180, h: 80 },
  database: { type: 'ellipse', color: 'blue', w: 180, h: 90 },
  queue: { type: 'rect', color: 'orange', w: 180, h: 70 },
  client: { type: 'ellipse', color: 'green', w: 170, h: 80 },
  external: { type: 'rect', color: 'gray', w: 180, h: 80 },
  note: { type: 'text', color: null, w: 200, h: 60 },
};

export interface DiagramResult {
  created: string[];
  nodes: number;
  edges: number;
  groups: number;
}

/**
 * Puts a laid-out diagram on the board as ONE edit, in the free space nearest the requester's view: a frame per
 * group, a rect, ellipse or text per node (inside its group's frame), and a connector bound to the two node ids per
 * edge (its geometry is computed while drawing, section 4). The same transaction writes the aiBatches record, so the
 * whole diagram can be undone by anyone. Applying the same batch id twice does nothing.
 */
export function applyDiagramResult(
  doc: Y.Doc,
  {
    batchId,
    layout,
    near,
    requestedBy,
    requestedByName,
    provider,
  }: {
    batchId: string;
    layout: DiagramLayout;
    near: ViewportBox;
    requestedBy: string | null;
    requestedByName: string | null;
    provider: AiProviderName;
  },
  { origin }: OperationContext,
): DiagramResult | null {
  return doc.transact(() => {
    if (aiBatchesMap(doc).has(batchId)) return null;
    const at = findFreeSpot(occupiedBoxes(doc), { w: layout.width, h: layout.height }, near);
    const created: string[] = [];
    const createdText: Record<string, string> = {};
    const add = (id: string, text: string) => {
      created.push(id);
      createdText[id] = text;
    };

    const frameOf = new Map<string, string>();
    layout.groups.forEach((group, index) => {
      const id = createObject(
        doc,
        { type: 'frame', x: at.x + group.x, y: at.y + group.y, w: group.w, h: group.h, text: group.label },
        { origin, createdBy: null, id: `${batchId}-g${index + 1}` },
      );
      frameOf.set(group.key, id);
      add(id, group.label);
    });

    const nodeId = new Map<string, string>();
    layout.nodes.forEach((node, index) => {
      const style = NODE_STYLE[node.kind];
      const parentId = node.group ? frameOf.get(node.group) : undefined;
      const id = createObject(
        doc,
        {
          type: style.type,
          x: at.x + node.x,
          y: at.y + node.y,
          w: node.w,
          h: node.h,
          text: node.label,
          color: style.color,
          ...(parentId ? { parentId } : {}),
        },
        { origin, createdBy: null, id: `${batchId}-n${index + 1}` },
      );
      nodeId.set(node.key, id);
      add(id, node.label);
    });

    const centre = (key: string) => {
      const node = layout.nodes.find((candidate) => candidate.key === key);
      return node ? { x: at.x + node.x + node.w / 2, y: at.y + node.y + node.h / 2 } : { x: at.x, y: at.y };
    };
    let edges = 0;
    layout.edges.forEach((edge, index) => {
      const from = nodeId.get(edge.from);
      const to = nodeId.get(edge.to);
      if (!from || !to) return; // never a dangling connector (checked before; kept as a guard)
      const start = centre(edge.from);
      const end = centre(edge.to);
      const id = createObject(
        doc,
        {
          type: 'connector',
          x: start.x,
          y: start.y,
          w: end.x - start.x,
          h: end.y - start.y,
          text: edge.label,
          from,
          to,
        },
        { origin, createdBy: null, id: `${batchId}-e${index + 1}` },
      );
      add(id, edge.label);
      edges++;
    });

    const summary = `${layout.nodes.length} boxes, ${edges} connections${layout.groups.length ? `, ${layout.groups.length} groups` : ''}`;
    writeAiBatch(doc, {
      id: batchId,
      kind: 'diagram',
      requestedBy,
      requestedByName,
      provider,
      created,
      createdText,
      changes: [],
      summary,
    });
    return { created, nodes: layout.nodes.length, edges, groups: layout.groups.length };
  }, origin);
}
