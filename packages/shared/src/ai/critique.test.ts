import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { getObject, getObjects } from '../board/document';
import { createObject } from '../board/operations';
import { getAiBatch } from './batches';
import {
  applyCritiqueFix,
  type CritiqueOutput,
  critiqueOutputSchema,
  findingBody,
  normalizeCritique,
} from './critique';
import { undoAiBatch } from './undo';

const output: CritiqueOutput = {
  findings: [
    {
      category: 'single-point-of-failure',
      severity: 'high',
      title: 'One database for everything',
      reasoning: 'Both services depend on it.',
      fix: 'Add a replica.',
      targets: ['n2', 'N9'],
      addComponent: { label: 'Read replica', kind: 'database', connectTo: ['n2'], edgeLabel: 'replicates' },
    },
    {
      category: 'cost',
      severity: 'low',
      title: 'Invented target',
      reasoning: 'r',
      fix: 'f',
      targets: ['n42'],
      addComponent: null,
    },
    {
      category: 'caching',
      severity: 'medium',
      title: 'No cache',
      reasoning: 'r',
      fix: 'f',
      targets: ['n1'],
      addComponent: { label: 'Cache', kind: 'database', connectTo: ['n77'], edgeLabel: '' },
    },
  ],
};

describe('design critique (Bonus 1)', () => {
  it('keeps only valid target object ids; a finding without one is dropped, a fix without a real link has no component', () => {
    expect(critiqueOutputSchema.safeParse(output).success).toBe(true);
    const findings = normalizeCritique(output, ['api', 'db', null], 'job', 'groq');
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      jobId: 'job',
      provider: 'groq',
      targets: ['db'],
      addComponent: { label: 'Read replica', connectTo: ['db'] },
      fixBatchId: null,
    });
    expect(findings[1]).toMatchObject({ title: 'No cache', targets: ['api'], addComponent: null });
    expect(
      findingBody({ ...(findings[0] as NonNullable<(typeof findings)[0]>), targets: ['db', 'api'] }, (id) =>
        id.toUpperCase(),
      ),
    ).toBe(
      'High · Single point of failure: One database for everything\n\nBoth services depend on it.\n\nSuggested fix: Add a replica.\n\nAlso concerns: API',
    );
  });

  it('rejects findings without targets and unknown categories (the model is told on its retry)', () => {
    const bad = { findings: [{ ...output.findings[0], targets: [] }] };
    expect(critiqueOutputSchema.safeParse(bad).success).toBe(false);
    expect(critiqueOutputSchema.safeParse({ findings: [{ ...output.findings[0], category: 'vibes' }] }).success).toBe(
      false,
    );
  });

  it('"Apply fix" adds the component next to its shapes, connected to them, as one undoable AI batch', () => {
    const doc = new Y.Doc();
    const api = createObject(doc, { type: 'rect', x: 0, y: 0, w: 180, h: 80, text: 'API' }, { origin: 'setup' });
    const db = createObject(doc, { type: 'ellipse', x: 400, y: 0, w: 180, h: 90, text: 'DB' }, { origin: 'setup' });
    const [finding] = normalizeCritique(output, [api, db], 'job', 'demo');
    if (!finding) throw new Error('no finding');
    let transactions = 0;
    doc.on('afterTransaction', () => transactions++);
    const result = applyCritiqueFix(
      doc,
      { batchId: 'thread-fix', finding, requestedBy: 'u', requestedByName: 'Ana' },
      { origin: 'ai-fix' },
    );
    expect(transactions).toBe(1);
    expect(result?.created).toEqual(['thread-fix-n1', 'thread-fix-e1']);
    expect(getObject(doc, 'thread-fix-n1')).toMatchObject({ type: 'ellipse', text: 'Read replica', color: 'blue' });
    expect(getObject(doc, 'thread-fix-e1')).toMatchObject({
      type: 'connector',
      from: 'thread-fix-n1',
      to: db,
      text: 'replicates',
    });
    const added = getObject(doc, 'thread-fix-n1');
    for (const other of [getObject(doc, api), getObject(doc, db)]) {
      const apart =
        (added?.x ?? 0) >= (other?.x ?? 0) + (other?.w ?? 0) ||
        (other?.x ?? 0) >= (added?.x ?? 0) + (added?.w ?? 0) ||
        (added?.y ?? 0) >= (other?.y ?? 0) + (other?.h ?? 0) ||
        (other?.y ?? 0) >= (added?.y ?? 0) + (added?.h ?? 0);
      expect(apart).toBe(true); // placed in free space, not on top of the design
    }
    expect(getAiBatch(doc, 'thread-fix')).toMatchObject({ kind: 'critique', requestedByName: 'Ana', provider: 'demo' });
    expect(
      applyCritiqueFix(
        doc,
        { batchId: 'thread-fix', finding, requestedBy: null, requestedByName: null },
        { origin: 'x' },
      ),
    ).toBeNull();

    undoAiBatch(doc, 'thread-fix', { origin: 'u', by: null });
    expect(
      getObjects(doc)
        .map((o) => o.text)
        .sort(),
    ).toEqual(['API', 'DB']);
  });
});
