/**
 * Solid over a client. A call knows its client, so no primitive here needs a provider. What each
 * one is handed is an accessor, so a signal read inside it (a filter, a page id) asks again.
 *
 * @module
 */
export type { FileReading } from "./file.js";
export { createFile } from "./file.js";
export type { DocSource, OpenedDoc, DocumentReading } from "./document.js";
export { createDocument } from "./document.js";
export type { SyncProviderProps, Topic } from "./primitives.js";
export {
  SyncProvider,
  createCan,
  createDevices,
  createPresence,
  createStatus,
  createWrite,
} from "./primitives.js";
export type { LiveCall, QueryOptions, QueryReading } from "./query.js";
export { createQuery } from "./query.js";
