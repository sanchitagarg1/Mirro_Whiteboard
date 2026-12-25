import type * as Y from 'yjs';
import { findFreeSpot, occupiedBoxes } from '../ai/place';
import type { ObjectColor } from './colors';
import { createObject, type OperationContext } from './operations';
import type { ObjectType } from './types';

/** Templates (section 2, good to have: "retro and user journey templates"). */
export const TEMPLATE_IDS = ['retro', 'user-journey'] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface TemplateInfo {
  id: TemplateId;
  name: string;
  description: string;
}

export const TEMPLATES: readonly TemplateInfo[] = [
  {
    id: 'retro',
    name: 'Retrospective',
    description: 'What went well, what could be better, and actions: three columns with a starter note in each.',
  },
  {
    id: 'user-journey',
    name: 'User journey',
    description:
      'Five stages across, and lanes for what people do, think and feel, their pain points and opportunities.',
  },
];

interface Part {
  key: string;
  parent?: string;
  type: ObjectType;
  x: number;
  y: number;
  w: number;
  h: number;
  text: string;
  color?: ObjectColor;
}

function retro(): Part[] {
  const columns: Array<[string, ObjectColor, string]> = [
    ['What went well', 'green', 'Something that helped us'],
    ['What could be better', 'orange', 'Something that slowed us down'],
    ['Actions', 'blue', 'One change to try next time. Owner: ... Due: ...'],
  ];
  const parts: Part[] = [{ key: 'title', type: 'text', x: 0, y: 0, w: 700, h: 40, text: 'Retrospective' }];
  columns.forEach(([label, color, starter], index) => {
    const x = index * 460;
    parts.push({ key: `col${index}`, type: 'frame', x, y: 90, w: 420, h: 560, text: label });
    parts.push({
      key: `note${index}`,
      parent: `col${index}`,
      type: 'sticky',
      x: x + 30,
      y: 130,
      w: 200,
      h: 150,
      text: starter,
      color,
    });
  });
  return parts;
}

function userJourney(): Part[] {
  const stages = ['Discover', 'Sign up', 'First use', 'Pay', 'Come back'];
  const lanes = ['Doing', 'Thinking', 'Feeling', 'Pain points', 'Opportunities'];
  const left = 40;
  const cell = { w: 220, gap: 20 };
  const parts: Part[] = [
    { key: 'title', type: 'text', x: 0, y: 0, w: 900, h: 40, text: 'User journey: who, and what they want' },
  ];
  stages.forEach((stage, index) => {
    parts.push({
      key: `stage${index}`,
      type: 'rect',
      x: left + index * (cell.w + cell.gap),
      y: 70,
      w: cell.w,
      h: 56,
      text: stage,
      color: 'gray',
    });
  });
  const width = left + stages.length * (cell.w + cell.gap);
  lanes.forEach((lane, index) => {
    parts.push({ key: `lane${index}`, type: 'frame', x: 0, y: 170 + index * 200, w: width, h: 170, text: lane });
  });
  return parts;
}

const BUILDERS: Record<TemplateId, () => Part[]> = { retro, 'user-journey': userJourney };

/**
 * Adds a template in the free space nearest the person's view, as one change of theirs (their origin, one
 * transaction), so Ctrl+Z removes it in one step. Returns the new ids.
 */
export function applyTemplate(
  doc: Y.Doc,
  id: TemplateId,
  near: { x: number; y: number; w: number; h: number },
  { origin, createdBy = null }: OperationContext & { createdBy?: string | null },
): string[] {
  const parts = BUILDERS[id]();
  const size = {
    w: Math.max(...parts.map((part) => part.x + part.w)),
    h: Math.max(...parts.map((part) => part.y + part.h)),
  };
  return doc.transact(() => {
    const at = findFreeSpot(occupiedBoxes(doc), size, near);
    const ids = new Map<string, string>();
    // Frames first, so everything inside them is created after (and their parent exists).
    const ordered = [...parts].sort((a, b) => Number(b.type === 'frame') - Number(a.type === 'frame'));
    for (const part of ordered) {
      const parentId = part.parent ? ids.get(part.parent) : undefined;
      ids.set(
        part.key,
        createObject(
          doc,
          {
            type: part.type,
            x: at.x + part.x,
            y: at.y + part.y,
            w: part.w,
            h: part.h,
            text: part.text,
            ...(part.color ? { color: part.color } : {}),
            ...(parentId ? { parentId } : {}),
          },
          { origin, createdBy },
        ),
      );
    }
    return parts.map((part) => ids.get(part.key) as string);
  }, origin);
}
