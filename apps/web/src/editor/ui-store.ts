import type { ObjectColor } from '@mirro/shared';
import { createStore } from 'zustand/vanilla';

/**
 * UI-only state for one open board (section 3: Zustand for UI state only). Board objects and cursors are never here;
 * the selection is a list of ids, the document itself stays in Yjs.
 */
export type Tool = 'select' | 'hand' | 'sticky' | 'rect' | 'ellipse' | 'text' | 'connector' | 'frame';

export interface UiState {
  tool: Tool;
  /** Colour for new stickies and the colour buttons' current choice. */
  color: ObjectColor;
  selection: string[];
  /** The object whose text is being edited (step 13), if any. */
  editingId: string | null;
}

export type UiStore = ReturnType<typeof createUiStore>;

export function createUiStore() {
  return createStore<UiState>()(() => ({ tool: 'select', color: 'yellow', selection: [], editingId: null }));
}

/** Keyboard shortcut for each tool (section 7). */
export const TOOL_KEYS: Record<string, Tool> = {
  v: 'select',
  h: 'hand',
  n: 'sticky',
  r: 'rect',
  o: 'ellipse',
  t: 'text',
  c: 'connector',
  f: 'frame',
};
