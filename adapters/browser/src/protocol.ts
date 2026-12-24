/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type -- this file *is* the thread boundary: a `postMessage` hands over `unknown`, the `kind` is the parse, and a serialized tagged error has no shape until the class that declared it revives (`adapters/sqlite-wasm`'s protocol.ts disables the same two for the same reason) */

import type { AppPhase, ForcedMedium, MeshStatus, PeerGraph } from "@syncmesh/client";
import type { ProxyMethod, ProxyResult } from "@syncmesh/drizzle";
import type { MoveRequest } from "@syncmesh/engine";
import type { Principal } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { AccessReading } from "@syncmesh/procedures/device";
import type { WirePort } from "@syncmesh/sqlite-wasm";
import type { OperationRow, ReceiptRow, RefusalRow, SqlRow } from "@syncmesh/storage";
import type { LinkEvent, Route, TransportKind } from "@syncmesh/transport";

import {
  EmptyMutation,
  LocalOnly,
  NoGrant,
  PartitionNotGranted,
  PolicyDenied,
  ReadOnlyPartition,
  RetiredWrite,
  SchemaViolation,
  StoreFailure,
  TableDropped,
  UnknownChangeKind,
  UnknownTable,
  WrongPartition,
} from "@syncmesh/engine";
import { TaggedError, createTaggedCatalog } from "@syncmesh/result";

import type {
  DocOpened,
  MemberBody,
  MemberPush,
  PeerReading,
  ResultWire,
  FileReading,
  GroupReading,
} from "./member-protocol.js";
import type { RecoveryReading } from "./recovery-reading.js";

export type { WirePort };

/**
 * A feed the host pushes, rather than a question a client asks.
 *
 * The whole reason this protocol is not the request/reply one `adapters/sqlite-wasm` ships: a
 * live query is a standing interest, and a write in another tab is the host speaking first.
 */
export type Topic =
  | "fold"
  | "ack"
  | "grant"
  | "writes"
  | "inspect"
  | "forced"
  /**
   * Who the device is acting as, pushed rather than asked.
   *
   * A handler is handed `principal` synchronously and a port answers asynchronously, so a window
   * cannot ask at the moment it needs to know. The origin tells every window instead, at connect
   * and whenever the session changes — which is also the honest shape: the principal is the
   * *device's*, and a window has no session of its own to differ with.
   */
  | "auth"
  /**
   * The device's facts about itself — health, media, peers, routes, session — as one
   * {@link DeviceReading}, re-sent whole whenever any of them moves. See `device.ts`.
   */
  | "device"
  /** One link-level fact as it happens; a sequence rather than a state, so not in the reading. */
  | "links"
  /** What the server last said about the device's access, re-sent whole when it changes. */
  | "access"
  /** What is stuck on the device, re-sent whole when it changes. */
  | "recovery"
  /** The group the device is in, re-sent whole when it, who is in it or who asks to be changes. */
  | "group"
  /**
   * A partition the server had finished sending, and no longer has: its key, or `null` for what
   * belongs to none. The connection it came over dropped, so no read of it says `settled`.
   */
  | "uncaught";

/** The mesh methods a follower asks for by name; each answers with plain data or throws. */
export type CallPath =
  | "can"
  | "query"
  | "flush"
  | "ready"
  /** Every source's first pass. */
  | "settled"
  /**
   * The server's last page for one partition, by its key, or for what belongs to none: answered
   * only once it has really arrived, over a connection that stands. On a device that keeps no
   * access, every source's first pass.
   */
  | "caught"
  /** Takes one of the device's last writes back, by the event it became; answers why not, or nothing. */
  | "revert"
  | "running"
  | "principal"
  /** The current {@link DeviceReading}, asked once at connect and again on the first watch. */
  | "device"
  /** This origin's peer id. Never changes, so a window asks once and keeps it. */
  | "self"
  /**
   * Whether the origin holds a tombstone for one row — `Engine.deletedAt`, reduced to a boolean.
   *
   * The stamp itself does not cross and is not wanted here. A `Stamp` carries a
   * `Temporal.Instant`, which a structured clone hands over as a plain object rather than as
   * itself, and both halves inside it are the *deleting device's* — a peer id, not an account,
   * and that device's clock, not this window's. What a window can honestly draw is the boolean.
   */
  | "deleted"
  /**
   * The device's keeper of access: `["reading"]` for what the server last said, and `["refresh"]`,
   * `["work", active]` `["signOut"]` and `["acceptKeys"]` to steer it. A host that keeps no access answers `null`.
   */
  | "access";

/** The four reads of the durable write ledger, by the names `OperationsView` already gives them. */
export type LedgerPath =
  | "get"
  | "byEvent"
  | "unsettled"
  | "soleCustody"
  | "receiptsOf"
  | "vouchesOf"
  | "refusals"
  | "refused"
  | "dismiss";

/** A serialized tagged error as {@link failures} revives it: a field bag with no shape until then. */
export type WireFailure = Record<string, unknown>;

export interface CallBody {
  readonly kind: "call";
  readonly path: CallPath;
  readonly args: readonly unknown[];
}

/**
 * Declares a handle — `mesh.on(instance, { as })` — under a number the *client* chose.
 *
 * The client numbers it because `Mesh.on` answers synchronously and a round trip does not, and a
 * port delivers in order: the declaration is always in front of the first statement that names it.
 * What the tab cannot decide locally is whether the instance is sealed to this device, because the
 * key ring is the leader's — so a sealed partition refuses at the first statement rather than at
 * `on`, and the refusal is the same `PartitionSealed` either way.
 */
export interface OpenHandleBody {
  readonly kind: "handle";
  readonly handle: number;
  readonly instance?: string;
  readonly as?: Principal;
}

/**
 * One statement from a follower's Drizzle, headed for the host handle's capture.
 *
 * `begin`, `commit` and `rollback` arrive here too, exactly as Drizzle emits them, which is what
 * makes `db.transaction()` in a tab open a transaction on the leader's connection.
 */
export interface SqlBody {
  readonly kind: "sql";
  readonly handle: number;
  readonly statement: string;
  readonly params: readonly unknown[];
  readonly method: ProxyMethod;
  /**
   * Which open span this statement came through, absent for an ordinary read.
   *
   * A statement is placed by the sink it came through, and over a port the sink is this number:
   * the tab is the only side that knows whether a `SELECT` belongs to the write it is running or
   * to a live query that happened to fire in the same tick. Without it the host can only ask "is
   * this tab inside something", which answers yes for both and feeds a detail panel's read into a
   * rehearsal's staged `DELETE` — the read then reports the row as gone (`host-handle.ts`).
   */
  readonly span?: number;
}

/**
 * Opens a host-side scope whose body runs in the tab: `under(id, …)` or `rehearse(…)`.
 *
 * Two messages rather than one call because the body is on the wrong thread — the host enters the
 * scope, the tab's statements flow in under it, and {@link LeaveBody} is what closes it. The host
 * holds the handle for the whole span, so nothing another tab sends can land inside it.
 */
export interface EnterBody {
  readonly kind: "enter";
  readonly handle: number;
  readonly mode: "under" | "rehearse";
  /** The token this span's own statements will carry, so the host can tell them apart. */
  readonly span: number;
  readonly operationId?: string;
  /**
   * The procedure the tab is inside, so the write's durable record carries the name a person
   * used rather than the SQL it turned into.
   *
   * It has to cross the port because of where the two halves live: **the procedures run in the
   * tab and the capture runs on the host.** A window calls `api.issues.move(…)` against its own
   * follower mesh, and every statement that produces travels here as a message — by which point
   * the only thing the host can see is `UPDATE issue SET …`. The name exists on the other side
   * of this message or nowhere.
   */
  readonly label?: string;
  /** What that procedure was called with, packed: the host keeps it beside the write's record. */
  readonly input?: string;
}

export interface LeaveBody {
  readonly kind: "leave";
  readonly handle: number;
}

/**
 * One read of the write ledger, answered by the host's own `mesh.operations` or refused.
 *
 * Its own kind rather than another {@link CallPath} because the ledger is a surface that may not
 * be there at all — a mesh over a bare event store keeps none — and "there is no ledger here" is
 * a different sentence from "that row is not in it". A {@link NoWriteLedger} says which.
 */
export interface LedgerBody {
  readonly kind: "ledger";
  readonly path: LedgerPath;
  readonly args: readonly unknown[];
}

/**
 * A read of something this protocol deliberately does not model.
 *
 * The adapter knows the mesh; it does not know what a devtool wants to draw, and encoding that
 * here would make every panel a protocol change. So an inspect ask carries a **name the host's
 * own inspector chose** and an answer this file never inspects — which is why the payload is
 * `unknown` on both ends and why nothing in `@syncmesh/browser` imports `@syncmesh/devtools`.
 *
 * A host that was handed no inspector refuses every one of these with {@link NoInspector}, so a
 * production build is a build where the tab cannot read the mesh's internals at all rather than
 * one where a flag was left unset.
 */
export interface InspectBody {
  readonly kind: "inspect";
  readonly read: string;
  readonly args: readonly unknown[];
}

export interface TopicBody {
  readonly kind: "subscribe" | "unsubscribe";
  readonly topic: Topic;
}

/** One medium's facts as a window may hold them; the controls stay with the device. */
export interface MediumReading {
  readonly name: string;
  readonly kind: TransportKind | undefined;
  /** The peers it has a proven link to; `undefined` where the medium cannot enumerate its links. */
  readonly reaches: readonly PeerId[] | undefined;
}

/** A route with its expiry as epoch nanoseconds: a `Temporal.Instant` does not clone as itself. */
export interface RouteReading extends Omit<Route, "expiresAt"> {
  readonly expiresAt: bigint;
}

/** A link event with its instant flattened, for the same reason as {@link RouteReading}. */
export interface LinkReading extends Omit<LinkEvent, "at"> {
  readonly at: bigint;
}

/**
 * The device's facts about itself, whole, as the host pushes them to every window.
 *
 * Everything in it is a structured-clone value: a `Map` of plain records, arrays of strings,
 * bigints for instants. Nothing in it is a function, which is the line between a fact a window
 * may hold and a control it may not.
 */
export interface DeviceReading {
  readonly status: MeshStatus;
  readonly media: readonly MediumReading[];
  readonly forced: readonly ForcedMedium[];
  readonly peers: PeerGraph;
  /** The requests to move a row the device knows of. */
  readonly moves: readonly MoveRequest[];
  readonly routes: readonly RouteReading[];
  readonly auth: { readonly principal: Principal | null; readonly expiresAt: bigint | null };
}

/**
 * What a {@link CallBody} answers with: plain data, and `null` for the calls that answer nothing.
 *
 * Named rather than `unknown` because it is the whole list — the mesh methods a window is allowed
 * to ask for were chosen for this, and one that answered with a class instance would not cross.
 */
export type CallAnswer =
  | boolean
  | string
  | null
  | readonly SqlRow[]
  | Principal
  | DeviceReading
  | AccessReading
  | undefined;

/** What a {@link LedgerBody} answers with — the ledger's own rows, and `undefined` for a miss. */
export type LedgerAnswer =
  | OperationRow
  | readonly OperationRow[]
  | readonly ReceiptRow[]
  | readonly RefusalRow[]
  | undefined;

/**
 * An inspector's answer, in an envelope this file does not open.
 *
 * Wrapped rather than returned bare so that {@link Answered} stays a closed union: a member typed
 * `unknown` would swallow every other arm and delete the one thing this type is for, which is
 * saying in the type what a host is allowed to say back.
 */
export interface InspectAnswer {
  readonly inspected: unknown;
}

/**
 * Everything a dispatched {@link Ask} can answer with: a call's own answer, a statement's rows, a
 * rehearsal's verdict, a ledger row, an inspector's envelope, or nothing.
 */
export type Answered =
  | CallAnswer
  | ProxyResult
  | LedgerAnswer
  | InspectAnswer
  | MemberAnswer
  | { readonly refused: WireFailure }
  | void;

/** What a {@link MemberBody} answers with: who is at a topic, a file's or a document's outcome, what is stuck. */
export type MemberAnswer =
  | readonly PeerReading[]
  | ResultWire
  | DocOpened
  | RecoveryReading
  | GroupReading
  | Uint8Array
  | FileReading
  | boolean
  | number
  | string
  | null
  | undefined;

export type Ask =
  | CallBody
  | OpenHandleBody
  | SqlBody
  | EnterBody
  | LeaveBody
  | TopicBody
  | LedgerBody
  | InspectBody
  | MemberBody;

/**
 * Where a window stands with the person: shown, or put away (D39, U32).
 *
 * Told rather than asked, with nothing to answer: the host has no `document` of its own, so a
 * window says when its page is hidden or shown, and the origin's mesh is in the background only
 * while every window it serves is.
 */
export interface PhaseBody {
  readonly kind: "phase";
  readonly phase: AppPhase;
}

/**
 * A client's message: an ask paired with the number its reply carries, a window's phase, or the
 * parting word.
 */
export type ClientMessage = ({ readonly id: number } & Ask) | PhaseBody | { readonly kind: "bye" };

/**
 * What the host says. A reply is paired by `id`; an event is not a reply to anything.
 *
 * `commit` is per handle rather than a {@link Topic} because a receipt belongs to the tab whose
 * statement produced it, and the host knows which one that is: it held the handle for that span.
 */
export type HostMessage =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: WireFailure }
  | { readonly kind: "event"; readonly topic: Topic; readonly payload: unknown }
  | { readonly kind: "commit"; readonly handle: number; readonly payload: unknown }
  | MemberPush;

/**
 * The link died with calls still out.
 *
 * Every pending call settles with this rather than hanging, because a tab whose leader closed
 * must re-elect and reconnect, and a promise that never settles is how a UI ends up waiting on a
 * thread that no longer exists.
 */
export class MeshHostGone extends TaggedError("MeshHostGone")<{
  message: string;
}> {}

/** A handle number the host does not hold. Reached by using a handle after the link was replaced. */
export class NoSuchMeshHandle extends TaggedError("NoSuchMeshHandle")<{
  readonly handle: number;
  message: string;
}> {}

/**
 * This origin's mesh keeps no durable write ledger, so there is nothing to read.
 *
 * Distinct from an empty answer on purpose: a window cannot see whether the leader was built over
 * a store or over a bare event log, and a panel that drew "no ledger" as "no writes" would report
 * a mesh that never records anything as one that has never been written to.
 */
export class NoWriteLedger extends TaggedError("NoWriteLedger")<{
  message: string;
}> {}

/**
 * The host serves no inspector, so there is no answer to that read and there never will be.
 *
 * Not a failure to reach the mesh: the mesh is there and answering everything else. A build that
 * passed `serveMesh` no inspector is a build whose tabs cannot read the device's feeds, which is
 * what a production build wants — see {@link InspectBody}.
 */
export class NoInspector extends TaggedError("NoInspector")<{
  readonly read: string;
  message: string;
}> {}

/** The host's own mesh refused the call, and the failure carries no tag of its own. */
export class MeshCallFailed extends TaggedError("MeshCallFailed")<{
  readonly path: string;
  message: string;
}> {}

/**
 * The failures that cross, revived on the tab as the classes it already declares — so
 * `taggedCause(thrown)?._tag === "PolicyDenied"` keeps deciding what it decides today, after a
 * write has been judged on another thread (book ch. 5).
 */
export const failures = createTaggedCatalog([
  MeshHostGone,
  NoSuchMeshHandle,
  MeshCallFailed,
  NoWriteLedger,
  NoInspector,
  StoreFailure,
  PolicyDenied,
  SchemaViolation,
  NoGrant,
  PartitionNotGranted,
  ReadOnlyPartition,
  WrongPartition,
  UnknownTable,
  TableDropped,
  RetiredWrite,
  UnknownChangeKind,
  EmptyMutation,
  LocalOnly,
]);
