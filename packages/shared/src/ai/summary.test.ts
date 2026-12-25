import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from '../board/document';
import { getAiBatch } from './batches';
import {
  applySummaryResult,
  normalizeSummary,
  type SummaryOutput,
  summaryOutputSchema,
  summaryToMarkdown,
  UNASSIGNED,
} from './summary';

const objects = [
  { id: 'A', text: 'Decided: launch on Monday' },
  { id: 'B', text: 'Who owns the migration?' },
  { id: 'C', text: 'Priya will update the docs by Friday' },
  { id: 'D', text: 'Fix the login bug' },
];

const output: SummaryOutput = {
  overview: 'A planning board for the launch.',
  themes: [
    { text: 'Launch timing', sources: ['o1', 'o99'] },
    { text: 'Made up', sources: ['o42'] },
  ],
  decisions: [{ text: 'Launch on Monday', sources: ['O1'] }],
  openQuestions: [{ text: 'Migration owner', sources: ['o2'] }],
  actionItems: [
    { task: 'Update the docs', owner: 'Priya', due: 'Friday', sources: ['o3'] },
    { task: 'Fix the login bug', owner: 'Sam', due: 'tomorrow', sources: ['o4'] },
    { task: 'Ghost task', owner: null, due: null, sources: ['o7'] },
  ],
};

describe('summary (section 6 (c))', () => {
  it('maps sources to object ids, drops points without one, and never invents an owner or a due date', () => {
    expect(summaryOutputSchema.safeParse(output).success).toBe(true);
    const summary = normalizeSummary(output, objects);
    expect(summary.themes).toEqual([{ text: 'Launch timing', sources: ['A'] }]); // "Made up" had no real source
    expect(summary.decisions).toEqual([{ text: 'Launch on Monday', sources: ['A'] }]);
    expect(summary.openQuestions).toEqual([{ text: 'Migration owner', sources: ['B'] }]);
    expect(summary.actionItems).toEqual([
      { text: 'Update the docs', sources: ['C'], owner: 'Priya', due: 'Friday' }, // both written on the sticky
      { text: 'Fix the login bug', sources: ['D'], owner: UNASSIGNED, due: null }, // "Sam", "tomorrow": invented
    ]);
  });

  it('every point needs at least one source (the model is told on its retry)', () => {
    const noSources = { ...output, themes: [{ text: 'x', sources: [] }] };
    expect(summaryOutputSchema.safeParse(noSources).success).toBe(false);
  });

  it('copies as Markdown with every section, the owners and each point’s sources', () => {
    const markdown = summaryToMarkdown(normalizeSummary(output, objects));
    expect(markdown).toContain('## Overview\n\nA planning board for the launch.');
    expect(markdown).toContain('## Decisions\n\n- Launch on Monday _(sources: A)_');
    expect(markdown).toContain('- [ ] Update the docs (owner: Priya, due Friday) _(sources: C)_');
    expect(markdown).toContain('- [ ] Fix the login bug (owner: Unassigned) _(sources: D)_');
  });

  it('lands as a frame with editable text and one sticky per action item, as one batch with the summary', () => {
    const doc = new Y.Doc();
    const summary = normalizeSummary(output, objects);
    const result = applySummaryResult(
      doc,
      {
        batchId: 'job',
        summary,
        near: { x: 0, y: 0, w: 1200, h: 800 },
        requestedBy: 'u',
        requestedByName: 'Ana',
        provider: 'demo',
      },
      { origin: 'ai' },
    );
    expect(result).toMatchObject({ points: 3, actionItems: 2 });
    expect(getObject(doc, 'job-frame')).toMatchObject({ type: 'frame', text: 'Summary' });
    expect(getObject(doc, 'job-text')?.text).toContain('Decisions\n• Launch on Monday');
    expect(getObject(doc, 'job-a2')).toMatchObject({
      type: 'sticky',
      text: 'Fix the login bug\nOwner: Unassigned',
      parentId: 'job-frame',
    });
    expect(getObjects(doc)).toHaveLength(4);
    expect(getAiBatch(doc, 'job')).toMatchObject({ kind: 'summary', result: summary });
  });
});
