// Public surface of the board document model. The raw Yjs maps (objectsMap, metaMap, objectMap) are deliberately
// not exported: section 4 requires every change to go through these typed operations.
export { getObject, getObjects, getSchemaVersion, readObject, SCHEMA_VERSION } from './document';
export {
  bringToFront,
  createObject,
  deleteObject,
  deleteObjects,
  endPoint,
  initBoard,
  moveObjects,
  type OperationContext,
  OperationError,
  type OperationErrorCode,
  type Origin,
  sendToBack,
  setText,
  updateObject,
} from './operations';
export * from './types';
export * from './validation';
export { compareByZ, isValidZ } from './z-order';
