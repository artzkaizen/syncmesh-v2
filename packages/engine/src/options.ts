import type {
  EventUser,
  Hlc,
  HlcClock,
  MergeSpec,
  PartitionKey,
  PeerId,
  TableName,
  SchemaVersion,
  SeqNum,
  SyncEvent,
} from "@syncmesh/kernel";
import type { Result } from "@syncmesh/result";
import type { GrantRegistry } from "@syncmesh/wire";

import type { Boot } from "./boot.js";
import type { DocStore } from "./doc-log.js";
import type { DocEngineOptions } from "./doc-path.js";
import type { EngineError, ValidationError } from "./errors.js";
import type { Log } from "./log.js";
import type { NoticeArchive } from "./notices.js";
import type { UnknownHandling } from "./quarantine.js";
import type { DerivedRow, StateStore } from "./state-store.js";
import type { EventStore, StoreFailure, StoredEvent } from "./store.js";
import type { Validator } from "./validate.js";

/**
 * What an engine is configured with, kept beside the engine rather than inside it.
 *
 * Every one of these is a choice an app makes once at boot and never again — where the log
 * lives, how loud an unreadable event is, how deep an undo goes — while `Engine` is the surface
 * it then talks to for the life of the process. Two different lifetimes in one file is how a
 * file that is only ever added to gets there.
 */

export interface EngineOptions extends DocEngineOptions {
  /** Current issuer view for detecting a cutoff overtaken by a newer grant. */
  readonly getGrant?: GrantRegistry["get"];
  readonly notices?: NoticeArchive;
  readonly peerId: PeerId;
  readonly clock: HlcClock;
  readonly store: EventStore;
  readonly merge?: MergeSpec;
  /** How many of this engine's own writes stay revertable. Default 0. */
  readonly undoDepth?: number;
  /** Earliest local write still needing its original bytes for delivery to the key holder. */
  readonly firstUnanswered?: (through: SeqNum) => Promise<Result<SeqNum | undefined, StoreFailure>>;
  /**
   * The app schema this build declares (D31): stamped on every event it writes (key 9) and sent
   * on its cursors frame. A reading for the fleet, never a gate; absent, nothing is stamped.
   */
  readonly schemaVersion?: SchemaVersion;
  /** Runs on a probe before a local write gets a sequence number, and on every received event before it is stored. */
  readonly validate?: Validator;
  /**
   * How loudly this mesh is told about an event no build here can read (D13). Per mesh, never
   * per event: all three settings park it and none of them folds it, so a mesh whose devices were
   * configured by two different people still converges. Default `"warn"`.
   */
  readonly unknownHandling?: UnknownHandling;
  /** Parked events kept per reason before the oldest is dropped — loudly, on `onError`. */
  readonly quarantineLimit?: number;
  /**
   * Who keeps an event this engine judged and did not take. `"memory"`, the default, parks it in
   * the engine and offers it again as state moves: what a device does. With `"caller"` the engine
   * keeps nothing of it: `receiveJudged` reports it with its verdict, and whoever called keeps it
   * and offers it again, which is what a server that keeps its waiting writes in its database
   * does (plan/api-redesign.md, 15.1 part 5).
   */
  readonly parks?: "memory" | "caller";
  /**
   * The key holder: the device whose blanks this engine believes (plan/api-redesign.md, 15.0
   * part 3). A blank signed by anyone else is dropped; absent, every blank is.
   */
  readonly keyHolder?: PeerId | undefined;
  /** Keys the key holder had before the one it has now. */
  readonly retiredHolders?: ReadonlySet<PeerId> | undefined;
  /**
   * Where this engine and everything built on it report (D51): {@link Engine.log} writes to it.
   * Absent, `consoleLog`.
   */
  readonly log?: Log;
  /** The W3C `traceparent` of the work in progress, read when this engine writes an event. */
  readonly traceparent?: () => string | undefined;
  /**
   * An error listener from before the engine exists, subscribed to the same hub `Engine.onError`
   * hands out.
   *
   * `onError` on the engine subscribes just as well for everything after boot, but `openEngine`
   * audits the log for {@link StrandedWrites} *while* it is opening — the one moment a device
   * that rotated its key over a kept log can be told so — and a caller can only subscribe once
   * that call has already returned. The same shape as `RelayRoomOptions.onTelemetry`, for the
   * same reason: a report nobody could have been listening for is a report nobody gets.
   */
  readonly onError?: (error: EngineError) => void;
  /**
   * Where folded rows are kept between runs; absent, every boot refolds the log.
   *
   * It should outlive a restart whenever the log does. A snapshot install records its floor in the
   * log (`EventStore.installedBelow`), and a later boot that finds an empty state over that floor
   * rebuilds from the log without the installed rows and names them (`Engine.rebuiltBelow`, a
   * `$recovery` issue), so a volatile state store over a persistent log fetches them again on
   * every boot (gaps U33).
   */
  readonly stateStore?: StateStore;
  /**
   * Where the engine keeps the rows it has folded while it runs. `"memory"`, the default, holds
   * every row: what a device does. `"on-demand"` holds only the rows of the batch in progress,
   * read from `stateStore` in one query and written back in the batch's transaction, so what the
   * engine uses does not grow with the rows it has folded: what a server over a database does.
   *
   * On demand needs a `stateStore` that declares `load`, and `atomic`. Every read by key of a row
   * the engine does not hold throws `RowNotHeld`, which `Engine.read` answers by loading it; a
   * walk of a whole table throws `TableNotHeld`. Snapshots, digests, repair, purge and the
   * tombstone sweep read the whole state and are not available.
   */
  readonly rows?: "memory" | "on-demand";
  /**
   * With rows on demand, the tables kept whole in memory all the same: small ones that are read
   * by walking them, or by key from code that cannot wait for a read. Loaded when the engine
   * opens. Absent, the reserved tables the ladder reads: `_policy`, `_revocations` and `_links`.
   */
  readonly resident?: readonly TableName[];
  /**
   * Signs an event this engine writes, as the write is made: the entry is stored with the core
   * bytes and the signature beside it, as an event that arrived is. Absent, an own event is
   * stored unsigned and signed as it leaves. A refusal fails the write with it, and nothing of
   * the write is stored: what a sealed partition this engine holds no key for answers.
   */
  readonly sign?: (event: SyncEvent) => Result<StoredEvent, ValidationError>;
  /**
   * Whoever this device's own writes are made for, asked as each is made: the person at it, where
   * its key is the one that may write for itself. A write that says neither its `user` nor
   * `server` names them. Absent, or answering nobody, such a write is the server's own.
   */
  readonly person?: (partition: PartitionKey | undefined) => EventUser | undefined;
  /** What to start from; `openEngine` builds it. Absent, the engine starts empty. */
  readonly boot?: Boot;
  /**
   * Runs a write's store calls in one transaction: the event appended to the log and its rows
   * committed to the state store land together or not at all.
   *
   * **Optional, and the absent case is a protocol rather than a degradation.** Without it each
   * store commits on its own, in an order the write path guarantees: the durable half first — the
   * event, and the operation record that names it — then the derived half, whose commit carries
   * the rows *and* the coverage cursor that says how far they go. A crash between the two leaves
   * the log ahead of the cursor, which is precisely what `openEngine` repairs by replaying
   * `allSince(coverage)`. Nothing is lost; a boot does the work the crash interrupted.
   *
   * The order above is a contract and not an accident — the half that cannot be recomputed
   * commits first. With `atomic`, SQLite commits a transaction over two attached files one file at
   * a time; `openStores`' `atomic` journals the log half into the state file so that a crash
   * between the two is finished at the next open (RFC-0022, U29).
   */
  readonly atomic?: <T>(fn: (scoped: AtomicStores) => Promise<T>) => Promise<T>;
}

/** What a write touches inside `atomic`: the log, the state store and the doc log, where each exists. */
export interface AtomicStores {
  readonly events: EventStore;
  readonly state?: StateStore;
  readonly docs?: DocStore;
}

/**
 * Where a write goes, and the action it belongs to (event keys 10 and 11, RFC-0023 §5.2). `user`
 * is the server's to pass: any other device's write that names somebody is refused.
 */
export interface MutateOptions extends Pick<SyncEvent, "action" | "undoOf" | "user"> {
  /** Rechecks local authorization after waiting for the writer, immediately before append. */
  readonly beforeAppend?: () => void;
  readonly partition?: PartitionKey;
  readonly local?: boolean;
  /**
   * The server makes this write for itself: it names nobody, and the tables' rules, which are the
   * members', do not bind it. Without it, a write made where a person is at work names them
   * ({@link EngineOptions.person}). Says nothing on a device that is not the authority.
   */
  readonly server?: true;
  /**
   * The write records what the database already holds: a row that was there before syncmesh, or one
   * other code wrote with plain SQL. It is not held to its table's `check`, which the row may have
   * been written before. Only the server's own writes may say so.
   */
  readonly recorded?: true;
  /**
   * A stamp this write must be stamped after. A correction names the stamp of the write it
   * overrules: that write was refused, so this engine's clock never took its stamp, and an
   * overwrite stamped at or before it would lose to the very value it corrects.
   */
  readonly after?: Hlc;
  /**
   * Runs inside the same transaction as the append, once the event is built — the operation
   * record's seat (book ch. 10): record and event land together or neither does. A throw here
   * rolls the whole write back.
   */
  readonly record?: (event: SyncEvent) => Promise<void>;
  /**
   * Derived columns the writer computed from the document it is flushing (RFC-0023 §6.3,
   * §16.4): written to the app's rows in the write's transaction, never into the event, and
   * named in the fold batch so a live query reads them with the write.
   */
  readonly derived?: readonly DerivedRow[];
}
