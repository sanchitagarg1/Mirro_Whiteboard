import { type AiUndoReport, getAiBatch, observeAiBatches, redoAiBatch, undoAiBatch } from '@mirro/shared';
import type * as Y from 'yjs';

/** Where an AI batch sits in this person's history: the number of their own undo steps when it arrived. */
interface Marker {
  batchId: string;
  depth: number;
}

export interface AiStep {
  batchId: string;
  action: 'undo' | 'redo';
  report: AiUndoReport;
}

/** Undoing or redoing an AI batch is not one of this person's own steps, so the undo manager does not track it. */
const AI_UNDO_ORIGIN = Object.freeze({ source: 'ai-undo' as const });

/**
 * One ordered undo history for this tab (section 6, "Undo for everyone", point 4): this person's own steps (the
 * Y.UndoManager, which tracks only their local origin) and the AI batches they asked for. Ctrl+Z undoes a batch when
 * it is their most recent action; otherwise it undoes their last own step. Ctrl+Shift+Z redoes in the same order.
 *
 * An AI batch is placed by the length of the undo stack when it arrived. A marker at or above the current length
 * means nothing of theirs came after it (also when steps before it were undone some other way), so it is next.
 * A batch someone else undid meanwhile drops out of this history.
 */
export class BoardHistory {
  /** Who is undoing (recorded on the batch): set by the page once it knows the person. */
  identity: { id: string; name: string } | null = null;
  private undoMarkers: Marker[] = [];
  private redoMarkers: Marker[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly aiListeners = new Set<(step: AiStep) => void>();
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly doc: Y.Doc,
    private readonly undo: Y.UndoManager,
  ) {
    const onChange = () => {
      // A new step of their own (not an undo or a redo) starts a new branch: nothing is left to redo.
      if (!undo.undoing && !undo.redoing) this.redoMarkers = [];
      this.notify();
    };
    const events = ['stack-item-added', 'stack-item-updated', 'stack-item-popped', 'stack-cleared'] as const;
    for (const event of events) undo.on(event, onChange);
    this.cleanups.push(() => {
      for (const event of events) undo.off(event, onChange);
    });
    this.cleanups.push(observeAiBatches(doc, () => this.notify()));
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** An AI result this person asked for (from this tab) was applied: it is now their most recent action. */
  addAiBatch(batchId: string): void {
    if (this.undoMarkers.some((marker) => marker.batchId === batchId)) return;
    this.undo.stopCapturing(); // their next typing must not merge into a step from before the batch
    this.undo.clear(false, true); // a new action: the old redo branch is gone
    this.redoMarkers = [];
    this.undoMarkers.push({ batchId, depth: this.undo.undoStack.length });
    this.notify();
  }

  /** Called after "Undo AI change" or "Redo" from a toast or the panel. */
  onAiStep(listener: (step: AiStep) => void): () => void {
    this.aiListeners.add(listener);
    return () => this.aiListeners.delete(listener);
  }

  canUndo = (): boolean => this.undo.canUndo() || this.top(this.undoMarkers, 'applied') !== undefined;

  canRedo = (): boolean => this.undo.canRedo() || this.top(this.redoMarkers, 'undone') !== undefined;

  /** Ctrl+Z. */
  undoStep(): void {
    const marker = this.top(this.undoMarkers, 'applied');
    if (marker && marker.depth >= this.undo.undoStack.length) this.undoAi(marker.batchId);
    else this.undo.undo();
  }

  /** Ctrl+Shift+Z. */
  redoStep(): void {
    const marker = this.top(this.redoMarkers, 'undone');
    if (marker && marker.depth >= this.undo.redoStack.length) this.redoAi(marker.batchId);
    else this.undo.redo();
  }

  /** "Undo AI change" (anyone who can edit, any batch). Null if it was already undone. */
  undoAi(batchId: string): AiUndoReport | null {
    // Its place in this history is read before the batch changes: listeners run inside the operation.
    const mine = this.take(this.undoMarkers, batchId);
    const report = undoAiBatch(this.doc, batchId, { origin: AI_UNDO_ORIGIN, by: this.identity });
    if (!report) return null;
    if (mine) this.redoMarkers.push({ batchId, depth: this.undo.redoStack.length });
    this.emit({ batchId, action: 'undo', report });
    return report;
  }

  /** "Redo" of an undone AI change. Null if it was not undone. */
  redoAi(batchId: string): AiUndoReport | null {
    const mine = this.take(this.redoMarkers, batchId);
    const report = redoAiBatch(this.doc, batchId, { origin: AI_UNDO_ORIGIN, by: this.identity });
    if (!report) return null;
    if (mine) this.undoMarkers.push({ batchId, depth: this.undo.undoStack.length });
    this.emit({ batchId, action: 'redo', report });
    return report;
  }

  destroy(): void {
    for (const cleanup of this.cleanups) cleanup();
    this.listeners.clear();
    this.aiListeners.clear();
  }

  /**
   * The newest marker whose batch is still in the expected state (batches someone else undid or redid are skipped).
   * Reads only: React calls `canUndo` while operations run, so nothing here may change the history.
   */
  private top(markers: readonly Marker[], status: 'applied' | 'undone'): Marker | undefined {
    for (let index = markers.length - 1; index >= 0; index--) {
      const marker = markers[index] as Marker;
      if (getAiBatch(this.doc, marker.batchId)?.status === status) return marker;
    }
    return undefined;
  }

  private take(markers: Marker[], batchId: string): boolean {
    const index = markers.findIndex((marker) => marker.batchId === batchId);
    if (index === -1) return false;
    markers.splice(index, 1);
    return true;
  }

  private emit(step: AiStep): void {
    for (const listener of this.aiListeners) listener(step);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}
