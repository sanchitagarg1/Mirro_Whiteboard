import type * as Y from 'yjs';
import { z } from 'zod';
import { FONT_SIZES } from '../board/display-list';
import { createObject, type OperationContext } from '../board/operations';
import { aiBatchesMap, writeAiBatch } from './batches';
import type { AiProviderName, ViewportBox } from './jobs';
import { findFreeSpot, occupiedBoxes } from './place';

/** The alias the model sees for the object at `index` in a summary request (o1, o2...). */
export const objectAliasFor = (index: number) => `o${index + 1}`;

const sources = z.array(z.string().max(12)).min(1).max(20);
const point = z.strictObject({ text: z.string().trim().min(1).max(240), sources });

/**
 * Section 6 (c): overview, themes, decisions, open questions, action items (task, owner if stated on the board, due
 * date if stated). Every point lists the aliases of the objects it comes from.
 */
export const summaryOutputSchema = z.strictObject({
  overview: z.string().trim().min(1).max(600),
  themes: z.array(point).max(8),
  decisions: z.array(point).max(10),
  openQuestions: z.array(point).max(10),
  actionItems: z
    .array(
      z.strictObject({
        task: z.string().trim().min(1).max(200),
        owner: z.string().trim().max(60).nullable(),
        due: z.string().trim().max(40).nullable(),
        sources,
      }),
    )
    .max(15),
});
export type SummaryOutput = z.infer<typeof summaryOutputSchema>;

export const UNASSIGNED = 'Unassigned';

export interface SummaryPoint {
  text: string;
  /** Object ids on the board. */
  sources: string[];
}

export interface Summary {
  overview: string;
  themes: SummaryPoint[];
  decisions: SummaryPoint[];
  openQuestions: SummaryPoint[];
  actionItems: Array<SummaryPoint & { owner: string; due: string | null }>;
}

const normal = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Turns the model's answer into what lands on the board, enforcing section 6 rather than trusting the model:
 * aliases become object ids (unknown ones dropped), a point left without any source is dropped, an owner is kept
 * only if that name is written in one of the item's source objects ("Never invent an owner; write 'Unassigned'"),
 * and a due date only if it is written there too. `objects` is in alias order; null marks one deleted meanwhile
 * (its alias stays taken, and points citing only it are dropped).
 */
export function normalizeSummary(
  output: SummaryOutput,
  objects: ReadonlyArray<{ id: string; text: string } | null>,
): Summary {
  const byAlias = new Map(objects.map((object, index) => [objectAliasFor(index), object]));
  const resolve = (aliases: string[]) => [
    ...new Set(aliases.flatMap((alias) => byAlias.get(alias.trim().toLowerCase())?.id ?? [])),
  ];
  const textOf = new Map(objects.flatMap((object) => (object ? [[object.id, normal(object.text)] as const] : [])));
  const stated = (value: string | null, ids: string[]) => {
    if (!value) return false;
    const wanted = normal(value).replace(/^@/, '');
    return wanted.length > 0 && ids.some((id) => textOf.get(id)?.includes(wanted));
  };
  const points = (list: Array<{ text: string; sources: string[] }>) =>
    list.map((p) => ({ text: p.text, sources: resolve(p.sources) })).filter((p) => p.sources.length > 0);

  return {
    overview: output.overview,
    themes: points(output.themes),
    decisions: points(output.decisions),
    openQuestions: points(output.openQuestions),
    actionItems: output.actionItems
      .map((item) => {
        const ids = resolve(item.sources);
        return {
          text: item.task,
          sources: ids,
          owner: item.owner && stated(item.owner, ids) ? item.owner.replace(/^@/, '') : UNASSIGNED,
          due: item.due && stated(item.due, ids) ? item.due : null,
        };
      })
      .filter((item) => item.sources.length > 0),
  };
}

const SECTIONS = [
  ['themes', 'Themes'],
  ['decisions', 'Decisions'],
  ['openQuestions', 'Open questions'],
] as const;

/** "Copy as Markdown" (section 6), with every point's source object ids. */
export function summaryToMarkdown(summary: Summary): string {
  const cite = (ids: string[]) => ` _(sources: ${ids.join(', ')})_`;
  const lines = ['# Board summary', '', '## Overview', '', summary.overview, ''];
  for (const [key, title] of SECTIONS) {
    lines.push(`## ${title}`, '');
    if (summary[key].length === 0) lines.push('- None.');
    for (const point of summary[key]) lines.push(`- ${point.text}${cite(point.sources)}`);
    lines.push('');
  }
  lines.push('## Action items', '');
  if (summary.actionItems.length === 0) lines.push('- None.');
  for (const item of summary.actionItems) {
    const due = item.due ? `, due ${item.due}` : '';
    lines.push(`- [ ] ${item.text} (owner: ${item.owner}${due})${cite(item.sources)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** The summary as editable text on the board (the sources are in the panel, where clicking one shows it). */
export function summaryToText(summary: Summary): string {
  const parts = [`Overview\n${summary.overview}`];
  for (const [key, title] of SECTIONS) {
    const body = summary[key].length ? summary[key].map((p) => `• ${p.text}`).join('\n') : '• None.';
    parts.push(`${title}\n${body}`);
  }
  return parts.join('\n\n');
}

export interface SummaryResult {
  created: string[];
  points: number;
  actionItems: number;
}

const TEXT_W = 520;
const STICKY = { w: 200, h: 160 };
const PADDING = 40;
const GAP = 24;

/**
 * Puts a summary on the board as ONE edit (section 6): a "Summary" frame holding the summary as editable text and
 * one sticky per action item ("task / Owner / Due"), in the free space nearest the requester's view. The batch record
 * keeps the structured summary (`result`), so the panel can list every point's sources after a reload too.
 */
export function applySummaryResult(
  doc: Y.Doc,
  {
    batchId,
    summary,
    near,
    requestedBy,
    requestedByName,
    provider,
  }: {
    batchId: string;
    summary: Summary;
    near: ViewportBox;
    requestedBy: string | null;
    requestedByName: string | null;
    provider: AiProviderName;
  },
  { origin }: OperationContext,
): SummaryResult | null {
  return doc.transact(() => {
    if (aiBatchesMap(doc).has(batchId)) return null;
    const body = summaryToText(summary);
    // Text objects are drawn at FONT_SIZES.text with a 1.3 line height; wrapping is estimated on the safe side
    // (an average character is about half the font size wide, plus slack for words that do not fit at a line end).
    const charsPerLine = Math.floor(TEXT_W / (FONT_SIZES.text * 0.6));
    const lines = body.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / charsPerLine)), 0);
    const textH = Math.max(120, Math.ceil(lines * FONT_SIZES.text * 1.3) + FONT_SIZES.text);
    const perRow = Math.max(1, Math.floor((TEXT_W + GAP) / (STICKY.w + GAP)));
    const rows = Math.ceil(summary.actionItems.length / perRow);
    const frameW = TEXT_W + PADDING * 2;
    const frameH = PADDING * 2 + textH + (rows ? GAP + rows * STICKY.h + (rows - 1) * GAP : 0);
    const at = findFreeSpot(occupiedBoxes(doc), { w: frameW, h: frameH }, near);

    const created: string[] = [];
    const createdText: Record<string, string> = {};
    const add = (id: string, text: string) => {
      created.push(id);
      createdText[id] = text;
    };
    const frame = createObject(
      doc,
      { type: 'frame', x: at.x, y: at.y, w: frameW, h: frameH, text: 'Summary' },
      { origin, createdBy: null, id: `${batchId}-frame` },
    );
    add(frame, 'Summary');
    const text = createObject(
      doc,
      { type: 'text', x: at.x + PADDING, y: at.y + PADDING, w: TEXT_W, h: textH, text: body, parentId: frame },
      { origin, createdBy: null, id: `${batchId}-text` },
    );
    add(text, body);
    summary.actionItems.forEach((item, index) => {
      const label = `${item.text}\nOwner: ${item.owner}${item.due ? `\nDue: ${item.due}` : ''}`;
      const id = createObject(
        doc,
        {
          type: 'sticky',
          x: at.x + PADDING + (index % perRow) * (STICKY.w + GAP),
          y: at.y + PADDING + textH + GAP + Math.floor(index / perRow) * (STICKY.h + GAP),
          w: STICKY.w,
          h: STICKY.h,
          text: label,
          color: 'yellow',
          parentId: frame,
        },
        { origin, createdBy: null, id: `${batchId}-a${index + 1}` },
      );
      add(id, label);
    });

    const points = summary.themes.length + summary.decisions.length + summary.openQuestions.length;
    writeAiBatch(doc, {
      id: batchId,
      kind: 'summary',
      requestedBy,
      requestedByName,
      provider,
      created,
      createdText,
      changes: [],
      summary: `Summary with ${points} points and ${summary.actionItems.length} action items`,
      result: summary,
    });
    return { created, points, actionItems: summary.actionItems.length };
  }, origin);
}
