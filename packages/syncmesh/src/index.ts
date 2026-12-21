/**
 * What a shared file and a client import: the words a schema is written in, and `createClient`.
 *
 * `sharedKey` (a group with no server) and the file sizes `MB` and `GB` are in the plan's list
 * and are not built.
 *
 * @module
 */
export {
  deviceOnly,
  everyone,
  partition,
  personal,
  ranked,
  syncSchema,
  unranked,
} from "@syncmesh/procedures";
export { createClient } from "@syncmesh/procedures/device";
export type {
  AccessReading,
  Active,
  ActiveMode,
  ActivePartitions,
  Answered,
  CallError,
  Change,
  Client,
  ClientOptions,
  ClientStatus,
  DeviceId,
  ReachedDevice,
  Read,
  ReadAnswer,
  ReadError,
  RecordedWrite,
  Rehearsal,
  Wait,
  Write,
  WriteError,
  WriteStatus,
} from "@syncmesh/procedures/device";
