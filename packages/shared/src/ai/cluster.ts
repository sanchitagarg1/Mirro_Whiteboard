import type * as Y from 'yjs';
import { getObjects, objectMap } from '../board/document';
import { unionBounds } from '../board/geometry';
import { createObject, type OperationContext } from '../board/operations';
import type { BoardObject } from '../board/types';
import { type AiBatchChange, writeAiBatch } from './batches';
import { type AiProviderName, aliasFor, type ClusterOutput } from './jobs';

export interface ClusterTheme {
  label: string;
  reason: string;
  /** Object ids of the stickies in this theme, in the order given. */
  stickyIds: string[];
}

/**
 * Turns the model's themes into a complete, exact partition (section 6: "The server guarantees each sticky appears
 * exactly once; leftovers go to Other"): unknown and repeated aliases are dropped, empty themes disappear, and every
 * sticky the model left out goes to "Other". ClusterTheme labels that repeat are merged.
 */
export function normalizeThemes(output: ClusterOutput, stickyIds: readonly string[]): ClusterTheme[] {
  const byAlias = new Map(stickyIds.map((id, index) => [aliasFor(index), id]));
  const placed = new Set<string>();
  const themes = new Map<string, ClusterTheme>();
  for (const theme of output.themes) {
    const key = theme.label.toLowerCase();
    let target = themes.get(key);
    for (const alias of theme.aliases) {
      const id = byAlias.get(alias.trim().toLowerCase());
      if (!id || placed.has(id)) continue;
      placed.add(id);
      if (!target) {
        target = { label: theme.label, reason: theme.reason, stickyIds: [] };
        themes.set(key, target);
      }
      target.stickyIds.push(id);
    }
  }
  const leftovers = stickyIds.filter((id) => !placed.has(id));
  if (leftovers.length > 0) {
    const other = themes.get('other');
    if (other) other.stickyIds.push(...leftovers);
    else themes.set('other', { label: 'Other', reason: 'Not matched to a theme.', stickyIds: leftovers });
  }
  return [...themes.values()];
}

const PADDING = 40;
const GAP = 24;
const FRAME_GAP = 80;
const FRAMES_PER_ROW = 3;
const CLEARANCE = 200;

export interface ClusterResult {
  frames: string[];
  moved: number;
  /** Stickies deleted (or no longer stickies) by the time the result arrived: left alone. */
  skipped: number;
}

/**
 * Applies a clustering as ONE edit (section 6): a labelled frame per theme, laid out in a tidy grid in free space to
 * the right of everything on the board, with the original stickies moved into them (positions read live, deleted ones
 * skipped). The same transaction writes the `aiBatches` record with every object created and every field changed,
 * which is what lets anyone undo it later. Applying the same batch id twice does nothing.
 */
export function applyClusterResult(
  doc: Y.Doc,
  {
    batchId,
    themes,
    requestedBy,
    requestedByName,
    provider,
  }: {
    batchId: string;
    themes: ClusterTheme[];
    requestedBy: string | null;
    requestedByName: string | null;
    provider: AiProviderName;
  },
  { origin }: OperationContext,
): ClusterResult | null {
  return doc.transact(() => {
    if (doc.getMap('aiBatches').has(batchId)) return null; // already applied (a retry, or a second submit)
    const all = getObjects(doc);
    const byId = new Map(all.map((object) => [object.id, object]));
    const live = themes
      .map((theme) => ({ ...theme, stickies: theme.stickyIds.map((id) => byId.get(id)).filter(isSticky) }))
      .filter((theme) => theme.stickies.length > 0);
    const skipped =
      themes.reduce((sum, theme) => sum + theme.stickyIds.length, 0) -
      live.reduce((sum, theme) => sum + theme.stickies.length, 0);

    // Free space: to the right of everything on the board (stickies being moved included, so nothing overlaps).
    const bounds = unionBounds(all.map((o) => ({ minX: o.x, minY: o.y, maxX: o.x + o.w, maxY: o.y + o.h })));
    const startX = bounds ? bounds.maxX + CLEARANCE : 0;
    const startY = bounds ? bounds.minY : 0;

    const frames: string[] = [];
    const createdText: Record<string, string> = {};
    const changes: AiBatchChange[] = [];
    let x = startX;
    let y = startY;
    let rowHeight = 0;
    live.forEach((theme, index) => {
      const cellW = Math.max(...theme.stickies.map((s) => s.w), 1);
      const cellH = Math.max(...theme.stickies.map((s) => s.h), 1);
      const cols = Math.ceil(Math.sqrt(theme.stickies.length));
      const rows = Math.ceil(theme.stickies.length / cols);
      const w = PADDING * 2 + cols * cellW + (cols - 1) * GAP;
      const h = PADDING * 2 + rows * cellH + (rows - 1) * GAP;
      if (index > 0 && index % FRAMES_PER_ROW === 0) {
        x = startX;
        y += rowHeight + FRAME_GAP;
        rowHeight = 0;
      }
      const frameId = createObject(
        doc,
        { type: 'frame', x, y, w, h, text: theme.label },
        { origin, createdBy: null, id: `${batchId}-f${index + 1}` },
      );
      frames.push(frameId);
      createdText[frameId] = theme.label;
      theme.stickies.forEach((sticky, i) => {
        const map = objectMap(doc, sticky.id) as Y.Map<unknown>;
        const next = {
          x: x + PADDING + (i % cols) * (cellW + GAP),
          y: y + PADDING + Math.floor(i / cols) * (cellH + GAP),
          parentId: frameId,
        };
        for (const field of ['x', 'y', 'parentId'] as const) {
          if (sticky[field] === next[field]) continue;
          changes.push({ id: sticky.id, field, before: sticky[field], after: next[field] });
          map.set(field, next[field]);
        }
      });
      x += w + FRAME_GAP;
      rowHeight = Math.max(rowHeight, h);
    });

    writeAiBatch(doc, {
      id: batchId,
      kind: 'cluster',
      requestedBy,
      requestedByName,
      provider,
      created: frames,
      createdText,
      changes,
      summary: `${live.length} theme${live.length === 1 ? '' : 's'}, ${live.reduce((n, t) => n + t.stickies.length, 0)} stickies arranged`,
    });
    return { frames, moved: live.reduce((n, t) => n + t.stickies.length, 0), skipped };
  }, origin);
}

function isSticky(object: BoardObject | undefined): object is BoardObject {
  return object?.type === 'sticky';
}
