import type * as Y from 'yjs';
import { z } from 'zod';
import { getObject } from '../board/document';
import { createObject, type OperationContext } from '../board/operations';
import { aiBatchesMap, writeAiBatch } from './batches';
import { DIAGRAM_NODE_KINDS, type DiagramNodeKind, NODE_STYLE } from './diagram';
import type { AiProviderName } from './jobs';
import { findFreeSpot, occupiedBoxes } from './place';

/**
 * Bonus 1, "Critique my system design" (section 6): the AI reads a selected diagram as a graph and reviews it.
 * Each finding becomes a real comment thread by "Mirro AI", pinned to the shapes it is about; "Apply fix" adds the
 * missing component as an undoable AI batch.
 */
export const CRITIQUE_CATEGORIES = [
  'single-point-of-failure',
  'scaling',
  'consistency',
  'security',
  'caching',
  'observability',
  'cost',
] as const;
export type CritiqueCategory = (typeof CRITIQUE_CATEGORIES)[number];
export const CRITIQUE_SEVERITIES = ['high', 'medium', 'low'] as const;
export type CritiqueSeverity = (typeof CRITIQUE_SEVERITIES)[number];

export const CATEGORY_LABELS: Record<CritiqueCategory, string> = {
  'single-point-of-failure': 'Single point of failure',
  scaling: 'Scaling',
  consistency: 'Data consistency',
  security: 'Security',
  caching: 'Caching',
  observability: 'Observability',
  cost: 'Cost',
};

/** The author of the AI's comment threads. */
export const AI_AUTHOR_NAME = 'Mirro AI';

const alias = z.string().max(12);

/** What the model returns: findings over node aliases (n1, n2...), never object ids. */
export const critiqueOutputSchema = z.strictObject({
  findings: z
    .array(
      z.strictObject({
        category: z.enum(CRITIQUE_CATEGORIES),
        severity: z.enum(CRITIQUE_SEVERITIES),
        title: z.string().trim().min(1).max(80),
        reasoning: z.string().trim().min(1).max(500),
        fix: z.string().trim().min(1).max(300),
        targets: z.array(alias).min(1).max(10),
        /** The component the fix adds, if it adds one: "Apply fix" puts it on the board. */
        addComponent: z
          .strictObject({
            label: z.string().trim().min(1).max(40),
            kind: z.enum(DIAGRAM_NODE_KINDS),
            connectTo: z.array(alias).min(1).max(5),
            edgeLabel: z.string().trim().max(40),
          })
          .nullable(),
      }),
    )
    .max(10),
});
export type CritiqueOutput = z.infer<typeof critiqueOutputSchema>;

/** A finding as stored on its comment thread: targets are object ids, checked to exist when it was posted. */
export interface CritiqueFinding {
  jobId: string;
  /** Which AI found it (shown on the thread, and recorded on the fix batch). */
  provider: AiProviderName;
  category: CritiqueCategory;
  severity: CritiqueSeverity;
  title: string;
  reasoning: string;
  fix: string;
  targets: string[];
  addComponent: { label: string; kind: DiagramNodeKind; connectTo: string[]; edgeLabel: string } | null;
  /** Set once "Apply fix" has added the component (the AI batch's id, so it can be undone). */
  fixBatchId: string | null;
}

/** The alias the model sees for the object at `index` of a critique (n1, n2...). */
export const nodeAliasFor = (index: number) => `n${index + 1}`;

/**
 * Turns the model's findings into what is posted, enforcing "valid target object ids" rather than trusting the
 * model: aliases become object ids, unknown ones are dropped, a finding left without a target is dropped, and a fix
 * component keeps only connections to real objects (none left: no component).
 */
export function normalizeCritique(
  output: CritiqueOutput,
  objectIds: readonly (string | null)[],
  jobId: string,
  provider: AiProviderName,
): CritiqueFinding[] {
  const byAlias = new Map(objectIds.map((id, index) => [nodeAliasFor(index), id]));
  const resolve = (aliases: string[]) => [
    ...new Set(aliases.flatMap((a) => byAlias.get(a.trim().toLowerCase()) ?? [])),
  ];
  return output.findings.flatMap((finding) => {
    const targets = resolve(finding.targets);
    if (targets.length === 0) return [];
    const connectTo = finding.addComponent ? resolve(finding.addComponent.connectTo) : [];
    return [
      {
        jobId,
        provider,
        category: finding.category,
        severity: finding.severity,
        title: finding.title,
        reasoning: finding.reasoning,
        fix: finding.fix,
        targets,
        addComponent: finding.addComponent && connectTo.length > 0 ? { ...finding.addComponent, connectTo } : null,
        fixBatchId: null,
      },
    ];
  });
}

const SEVERITY_LABELS: Record<CritiqueSeverity, string> = { high: 'High', medium: 'Medium', low: 'Low' };

/** The comment text of a finding (the panel also shows its severity and category as badges). */
export function findingBody(finding: CritiqueFinding, nameOf: (id: string) => string): string {
  const others = finding.targets.slice(1).map(nameOf);
  return [
    `${SEVERITY_LABELS[finding.severity]} · ${CATEGORY_LABELS[finding.category]}: ${finding.title}`,
    finding.reasoning,
    `Suggested fix: ${finding.fix}`,
    ...(others.length ? [`Also concerns: ${others.join(', ')}`] : []),
  ].join('\n\n');
}

export interface CritiqueFixResult {
  created: string[];
  nodeId: string;
}

/**
 * "Apply fix" (Bonus 1): adds the finding's missing component next to the shapes it concerns, connected to them, as
 * ONE edit with its aiBatches record, so anyone can undo it like any AI change. The server makes the ids and the
 * position. Null if this fix was already applied (the batch exists) or nothing it connects to is left.
 */
export function applyCritiqueFix(
  doc: Y.Doc,
  {
    batchId,
    finding,
    requestedBy,
    requestedByName,
  }: { batchId: string; finding: CritiqueFinding; requestedBy: string | null; requestedByName: string | null },
  { origin }: OperationContext,
): CritiqueFixResult | null {
  return doc.transact(() => {
    const component = finding.addComponent;
    if (!component || aiBatchesMap(doc).has(batchId)) return null;
    const anchors = [...new Set([...component.connectTo, ...finding.targets])]
      .map((id) => getObject(doc, id))
      .filter((object) => object !== undefined && object.type !== 'connector');
    const linked = component.connectTo.filter((id) => getObject(doc, id));
    if (anchors.length === 0 || linked.length === 0) return null;

    const style = NODE_STYLE[component.kind];
    const minX = Math.min(...anchors.map((o) => o?.x ?? 0));
    const minY = Math.min(...anchors.map((o) => o?.y ?? 0));
    const maxX = Math.max(...anchors.map((o) => (o?.x ?? 0) + (o?.w ?? 0)));
    const maxY = Math.max(...anchors.map((o) => (o?.y ?? 0) + (o?.h ?? 0)));
    // Free space beside what it concerns (the view searched is the area around those shapes).
    const at = findFreeSpot(
      occupiedBoxes(doc),
      { w: style.w, h: style.h },
      {
        x: minX,
        y: minY - style.h - 80,
        w: maxX - minX,
        h: maxY - minY + style.h + 80,
      },
      40,
    );

    const created: string[] = [];
    const createdText: Record<string, string> = {};
    const nodeId = createObject(
      doc,
      { type: style.type, x: at.x, y: at.y, w: style.w, h: style.h, text: component.label, color: style.color },
      { origin, createdBy: null, id: `${batchId}-n1` },
    );
    created.push(nodeId);
    createdText[nodeId] = component.label;
    linked.forEach((targetId, index) => {
      const target = getObject(doc, targetId);
      if (!target) return;
      const start = { x: at.x + style.w / 2, y: at.y + style.h / 2 };
      const end = { x: target.x + target.w / 2, y: target.y + target.h / 2 };
      const id = createObject(
        doc,
        {
          type: 'connector',
          x: start.x,
          y: start.y,
          w: end.x - start.x,
          h: end.y - start.y,
          text: component.edgeLabel,
          from: nodeId,
          to: targetId,
        },
        { origin, createdBy: null, id: `${batchId}-e${index + 1}` },
      );
      created.push(id);
      createdText[id] = component.edgeLabel;
    });

    writeAiBatch(doc, {
      id: batchId,
      kind: 'critique',
      requestedBy,
      requestedByName,
      provider: finding.provider,
      created,
      createdText,
      changes: [],
      summary: `Added "${component.label}" (${CATEGORY_LABELS[finding.category].toLowerCase()} fix)`,
    });
    return { created, nodeId };
  }, origin);
}
