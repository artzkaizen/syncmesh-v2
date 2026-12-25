/**
 * Octane over a client. A call knows its client, so no hook here needs a provider.
 *
 * @module
 */
export type { SyncProviderProps, Topic } from "./hooks.js";
export { SyncProvider, useCan, useDevices, usePresence, useStatus, useWrite } from "./hooks.js";
export type { FileReading } from "./use-file.js";
export { useFile } from "./use-file.js";
export type { QueryReading } from "./use-live-query.js";
export { useQuery, useSuspenseQuery } from "./use-query.js";
export type { DocSource, OpenedDoc, UseDocument } from "./use-document.js";
export { useDocument } from "./use-document.js";
