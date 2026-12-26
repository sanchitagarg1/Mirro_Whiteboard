// Public surface of the board document model. The raw Yjs maps (objectsMap, metaMap, objectMap) are deliberately
// not exported: section 4 requires every change to go through these typed operations.
export * from './clipboard';
export * from './colors';
export * from './diff';
export * from './display-list';
export { getObject, getObjects, getSchemaVersion, readObject, SCHEMA_VERSION } from './document';
export * from './geometry';
export * from './hit-test';
export { observeObjects } from './observe';
export {
  type AlignMode,
  alignObjects,
  bringToFront,
  createObject,
  deleteObject,
  deleteObjects,
  editText,
  endPoint,
  initBoard,
  moveObjects,
  type OperationContext,
  OperationError,
  type OperationErrorCode,
  type Origin,
  resizeObject,
  restoreObjects,
  sendToBack,
  setText,
  textEdit,
  updateObject,
} from './operations';
export {
  createNoteSchema,
  editNoteSchema,
  endSession,
  getSession,
  getVotes,
  observeSession,
  type PrivateNoteForReveal,
  type PrivateNoteInfo,
  revealNotes,
  SESSION_KIND_INFO,
  SESSION_KINDS,
  SESSION_LIMITS,
  SESSION_NOTES_MESSAGE,
  SESSION_STEPS,
  SESSION_TIMER_MAX,
  type SessionAction,
  type SessionColumn,
  type SessionKind,
  type SessionKindInfo,
  type SessionNotesMessage,
  type SessionState,
  type SessionStep,
  sessionActionSchema,
  sessionStickies,
  setSessionStep,
  setSessionTimer,
  startSession,
  toggleVote,
  type VoteResult,
  type Votes,
} from './session';
export { applyTemplate, TEMPLATE_IDS, TEMPLATES, type TemplateId, type TemplateInfo } from './templates';
export * from './text-cursor';
export * from './text-layout';
export * from './types';
export * from './undo';
export * from './validation';
export { compareByZ, isValidZ } from './z-order';
