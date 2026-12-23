/**
 * What a shared file and a client import: the words a schema is written in, and `createClient`.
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
export { createClient } from "./client.js";
export { GB, MB, columns, fileRef, sharedKey, writeStatus } from "@syncmesh/procedures/device";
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
  DocumentAddress,
  DocumentRef,
  Documents,
  FileError,
  FileRef,
  FileSource,
  FileStanding,
  Files,
  Group,
  GroupAccess,
  GroupMember,
  OpenDocument,
  ReachedDevice,
  Read,
  ReadAnswer,
  ReadError,
  RecordedWrite,
  Recovery,
  Rehearsal,
  RowWriteStatus,
  StoredFile,
  Wait,
  Write,
  WriteError,
  WriteStatus,
} from "@syncmesh/procedures/device";
