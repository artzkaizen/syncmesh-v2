/**
 * React over a device's client, as plan/api-redesign.md 5.6 gives it. A call knows its client, so
 * no hook here needs a provider. The `syncmesh/react` entry exports these names.
 *
 * @module
 */
export type { SyncProviderProps, Topic } from "./hooks.js";
export { SyncProvider, useCan, useDevices, usePresence, useStatus, useWrite } from "./hooks.js";
export type { FileReading } from "./use-file.js";
export { useFile } from "./use-file.js";
export type { QueryReading } from "./use-query.js";
export { useQuery, useSuspenseQuery } from "./use-query.js";
// a document column, opened: today's hook under the name the plan gives it
export { useDoc as useDocument } from "../use-doc.js";
