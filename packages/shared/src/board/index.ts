// Public surface of the board document model. The raw Yjs maps (objectsMap, metaMap, objectMap) are deliberately
// not exported: section 4 requires every change to go through these typed operations.
export * from './clipboard';
export * from './colors';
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
export { applyTemplate, TEMPLATE_IDS, TEMPLATES, type TemplateId, type TemplateInfo } from './templates';
export * from './text-cursor';
export * from './text-layout';
export * from './types';
export * from './undo';
export * from './validation';
export { compareByZ, isValidZ } from './z-order';
