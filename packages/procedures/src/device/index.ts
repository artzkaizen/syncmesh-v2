/**
 * A device's client as plan/api-redesign.md gives it: `client.api`, results that say what a call
 * did, and the members of section 5.5. The `syncmesh` package exports its names from here.
 *
 * @module
 */
export type { AccessDesk, AccessReading } from "./access.js";
export type { Active, ActiveKeep, KeptActive } from "./active.js";
export { memoryKeep, tabKeep } from "./active.js";
export type { ActiveMode, Answered, DeviceApi, Read, ReadAnswer, Rehearsal } from "./api.js";
export type { Carrier, HttpCarrierOptions } from "./carrier.js";
export { httpCarrier } from "./carrier.js";
export type { Schedule } from "./enrol.js";
export type {
  ClientCore,
  ClientDeps,
  Ledger,
  ReachedDevice,
  Seat,
  SeatFacts,
  Watched,
} from "./client.js";
export type { RecordedWrite, Writes } from "./writes.js";
export { assembleClient } from "./client.js";
export type { Client, ClientOptions, DeviceClient, InterimWiring } from "./create.js";
export { bearer, createClient, openClient, openClientOnce } from "./create.js";
export { meetsOthers } from "./joining.js";
export type {
  DocumentAddress,
  DocumentRef,
  Documents,
  Files,
  Members,
  OpenDocument,
  Presence,
  PresenceDeps,
  Recovery,
} from "./members.js";
export { createPresence, fitsColumn, rememberFiles, soleFiles } from "./members.js";
export { FileFailed, FileNotAccepted, FileTooLarge, FileUnavailable } from "../files/errors.js";
export type { FileError } from "../files/errors.js";
export type { FileSource, StoredFile } from "../files/source.js";
export { storedFile } from "../files/source.js";
export { fileRef } from "../files/schema.js";
export { GB, MB } from "@syncmesh/schema";
export type { FileStanding } from "../files/standing.js";
export type { FileRef } from "@syncmesh/schema";
export type { CallError, Declared, DeclaredFailure, ReadError, WriteError } from "./errors.js";
export {
  InputInvalid,
  NoActivePartition,
  NotAllowed,
  NotYet,
  Invalid,
  NeedsUpdate,
  NothingWritten,
  Refused,
  ServerUnreachable,
  SignedOut,
  StoreFailed,
} from "./errors.js";
export type { CopyOpening, KnownOpening, OpenCopy, PerUserDeps } from "./per-user.js";
export { perUserClient, reopeningOnly } from "./per-user.js";
export type { CaughtUp } from "./settling.js";
export { watchCaughtUp } from "./settling.js";
export type { ClientStatus } from "./status-reading.js";
export type { DeviceId, RowWriteStatus, WriteStatus } from "./status.js";
export { writeStatus } from "./status.js";
export { columns } from "@syncmesh/drizzle";
export type { Change, Wait, Write } from "./write.js";
export type { ActivePartitions, ActingUser } from "../acting.js";
export type { Router } from "../procedures.js";
export type {
  Group,
  GroupAccess,
  GroupMember,
  GroupRequest,
  InviteOptions,
  StartedGroup,
} from "./group-types.js";
export type { InspectDoor, InspectedElsewhere } from "./inspect-door.js";
export { ActRefused } from "../duties/act-types.js";
export type { DutyAsks } from "../duties/surface.js";
export { dutyOperations } from "../duties/surface.js";
export { NO_DUTIES } from "./duties.js";
export { GroupRefused, NO_GROUP } from "./group-types.js";
export type { SharedAccess } from "./shared-key.js";
export { sharedKey } from "./shared-key.js";
export type {
  AnyTransport,
  ClientTransports,
  KnownTransport,
  OpenRadios,
  RadioChoice,
  RadioName,
  Radios,
  RadioStatus,
} from "./radios.js";
export {
  awdl,
  ble,
  divideTransports,
  hotspot,
  lan,
  openTransports,
  relay,
  wifiAware,
} from "./radios.js";
