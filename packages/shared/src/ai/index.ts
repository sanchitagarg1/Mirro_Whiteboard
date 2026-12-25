// The AI facilitator's shared pieces (section 6): job definitions and schemas, applying results as one edit, and the
// aiBatches records that make AI edits undoable for everyone.
export { type AiBatch, type AiBatchChange, getAiBatch, listAiBatches, observeAiBatches } from './batches';
export { applyClusterResult, type ClusterResult, type ClusterTheme, normalizeThemes } from './cluster';
export {
  applyDiagramResult,
  DIAGRAM_NODE_KINDS,
  type DiagramLayout,
  type DiagramNodeKind,
  type DiagramOutput,
  type DiagramResult,
  diagramOutputSchema,
  diagramProblems,
  NODE_STYLE,
} from './diagram';
export * from './jobs';
export { findFreeSpot, occupiedBoxes } from './place';
export {
  applySummaryResult,
  normalizeSummary,
  objectAliasFor,
  type Summary,
  type SummaryOutput,
  type SummaryPoint,
  type SummaryResult,
  summaryOutputSchema,
  summaryToMarkdown,
  summaryToText,
  UNASSIGNED,
} from './summary';
export { type AiUndoContext, type AiUndoReport, describeKept, redoAiBatch, undoAiBatch } from './undo';
