import type {
  EngineError,
  EventStore,
  Log,
  Narrowed,
  RetiredAuthority,
  StateStore,
} from "@syncmesh/engine";
import type { PeerId, PartitionKey } from "@syncmesh/kernel";
import type { ColumnsMap, PresenceMap, Schema } from "@syncmesh/schema";
import type {
  WriteLimit,
  BlobStore,
  ScopedStoreSet,
  SqlDialect,
  SqlDriver,
  StoreScope,
  Stores,
  StrictCapture,
} from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Transport, TransportContext } from "@syncmesh/transport";
import type {
  Entropy,
  GrantRegistryOptions,
  Identity,
  KeyRing,
  PartitionKeys,
  LocalProtection,
} from "@syncmesh/wire";

import type { SessionProvider } from "./auth.js";
import type { BatterySetting, Phone } from "./battery.js";
import type { MeshDocuments } from "./documents.js";
import type { Knock, MeshShaping } from "./transports.js";

/**
 * Everything one mesh is constructed from — **grouped by the decision, not flattened into a bag.**
 *
 * Four groups, because there were always four decisions: where the data lives (`storage`), who is
 * trusted (`trust`), what the radios are (`transports`, `knocks`, `mesh`, `admission`), and who is
 * calling (`auth`). An app passes these to `createClient` from `@syncmesh/procedures`, which takes the
 * same shape with `identity` optional and `procedures` beside it.
 *
 * **No tenant, workspace or shop appears here.** Scope is input, never construction (book ch. 3);
 * a client is built once and every call says which replica it is about.
 */
export interface MeshOptions<
  C extends ColumnsMap,
  D extends SqlDialect = "sqlite",
  PC extends PresenceMap = Record<string, never>,
> {
  readonly schema: Schema<C, PC>;
  readonly identity: Identity;
  /**
   * Where this node's data lives: {@link sqlite}, or {@link postgres} for a node that materializes
   * into a database somebody else also reads. The platform's own SQLite when unasked.
   */
  readonly storage?: Storage & { readonly dialect: D };
  /**
   * Shipped config, identical on every peer: who signs grants, and whose writes may correct.
   *
   * **Never runtime-derived** — a peer whose verdict depended on which keys it happened to carry
   * would disagree with its own mesh forever.
   */
  readonly trust?: Trust;
  /**
   * Who the user is, and how to prove it (book ch. 14). Every handle then acts as that
   * principal by default, so a call site never names one — a device has one caller, and letting
   * a call site pick is how "acting as" bugs ship. Absent, the device acts as nobody in
   * particular and only the schema's structural checks apply.
   */
  readonly auth?: SessionProvider;
  /** Started at construction (D12); `transports.add/remove` reshape the set later (book ch. 8). */
  readonly transports?: readonly Transport[];
  /**
   * Whether the transports open at construction. Default `true`. With `false` the engine and
   * stores boot and nothing is dialled until `start()`; `transports.add` before then queues the
   * medium to open with the rest, and `ready()`/`settled()` wait for the start.
   */
  readonly start?: boolean;
  /**
   * The platform signals that mean *look at your links again* (see {@link Knock}) — an app
   * returning to the foreground, a network becoming reachable (`@syncmesh/react-native` ships both).
   *
   * Recovery is the library's job, not the app's: named once, the mesh subscribes for as long as
   * it runs and tells every medium to re-check its link when one of them fires. Absent — every
   * server, and any device where nothing sleeps — nothing subscribes and nothing changes.
   *
   * These are *signals*, not a policy. Each one only ever says "something outside changed"; what to
   * do about it belongs to the medium: the relay hangs up an orphaned socket and redials with its
   * backoff reset, the radio stops and restarts discovery.
   */
  readonly knocks?: readonly Knock[];
  /** Whether this device would rather be quick or save its battery. Default `"balanced"`. */
  readonly battery?: BatterySetting;
  /** What the phone says of its battery and whether the app is open; absent, it is plugged in. */
  readonly phone?: Phone;
  /** Fleet shaping (book ch. 17): periodic re-peering, and what belongs to the room rather than a medium. */
  readonly mesh?: MeshShaping;
  /**
   * An **override only**: an ungranted peer asked to exist on some link. By default admission is
   * derived from grants — an overlapping grant, or a peer asking for one, else deny. This is for
   * the rule a deployment adds on top ("no BLE on site"), or forwarding the ask to an issuer, never
   * the rule that makes the default work. Untrusted input.
   */
  readonly admission?: TransportContext["onGrantRequest"];
  /** What this device asks to be let in with, read on every link; `undefined` while it does not ask. */
  readonly asks?: TransportContext["asks"];
  /**
   * A signed checkpoint to offer with any state this node serves (RFC-0019, book ch. 4).
   *
   * Read per call rather than held, because the thing it stands for moves: a certificate names a
   * `stateHash` and the coverage that produced it, so the newest one is the only one that matches
   * what this device would send now. Only a holder of the issuer key can mint one — but any node
   * may *forward* the one it was given, which is how state travels further than the authority
   * that vouched.
   */
  readonly certificate?: TransportContext["certificate"];
  /**
   * The engine's CSPRNG, for the one moment it is needed before any key exists: device keys and
   * handshake nonces. Defaults to `globalThis.crypto.getRandomValues`; pass `expo-crypto`'s on
   * React Native, where there is no global one.
   */
  readonly entropy?: Entropy;
  /**
   * This device was just told it may no longer read something it holds (D45): its own grant now
   * names fewer partitions, or the authority's gate re-paged it and withheld rows of these tables.
   * Runs before anything is removed — tell the person — and is awaited; a throw is warned about
   * and the purge goes ahead. Then the device drops those rows, the events of other devices that
   * wrote them, their doc logs, and the cached blobs only those rows named unless this device
   * made them. Its own writes are kept.
   *
   * Return promptly: a row narrowing found by a relay re-page waits on this hook inside that
   * relay session, so sync from it stalls until the hook settles. Show the notice and return;
   * do not wait for the person to dismiss it.
   *
   * Hygiene on an honest device, not a security boundary: a modified client keeps what it was
   * sent. A later widening brings the rows back by re-paging.
   */
  readonly onNarrowed?: (narrowed: Narrowed) => Promise<void> | void;
  /**
   * Everything the engine under this mesh reports, from before there is a mesh to report it on.
   *
   * `engine.onError` subscribes just as well for the life of the process, and for almost
   * everything that is the right door. This one exists for the reports that happen *while the
   * mesh opens*, which a caller cannot have subscribed to, because the call they would subscribe
   * through has not returned yet — and the report that matters most is exactly there.
   * `openEngine` audits the log for `StrandedWrites` while it opens, because opening a log under
   * a key that did not write all of it is the moment those writes become undeliverable and the
   * last moment anyone could still be told.
   *
   * A thrower is not contained here: this runs inside boot, and a listener that throws takes the
   * open down with it. Keep it to reporting.
   */
  readonly onError?: (error: EngineError) => void;
  /**
   * Where everything this node reports goes (D51): what it used to print, its grants issued and
   * revoked, each event it writes and folds, and every telemetry event at `debug`. Absent,
   * `consoleLog`: warnings and errors on the console, and nothing below them.
   */
  readonly log?: Log;
  /**
   * The W3C `traceparent` of the work in progress, read when this node writes an event so the
   * write's log entry links to it. `activeTraceparent` from `@syncmesh/otel` reads OpenTelemetry's.
   */
  readonly traceparent?: () => string | undefined;
  readonly now?: () => Temporal.Instant;
  /**
   * How far ahead of this device's clock a peer's stamp may run and still be folded (D34).
   * Default five minutes. A stamp beyond it is parked, not dropped, and admitted on a retry once
   * the clock has caught up; the device's own clock is clamped to the same bound when it adopts a
   * remote one. Set identically on every peer, like every other rung of the ladder.
   */
  readonly clockDrift?: Temporal.Duration;
  readonly undoDepth?: number;
  /** The most one write of this device may carry; absent, there is no limit but the frame it travels in. */
  readonly writeLimit?: WriteLimit;
  /**
   * This node is a server with nobody at it: where it holds the authority's key, what it writes for
   * itself names nobody and is bound by no table's rules. `createServer` says so. Any other node
   * with that key, an owner's phone, writes as its person, signed in or not.
   */
  readonly server?: true;
  /**
   * How long after a document's `replace()` its lineage counts as settled (gaps U21): a replace
   * this device writes later anchors the lineage walk there, and every genesis stamped at or
   * below the anchor leaves the document's lineage cell on every peer, so the cell stays bounded.
   * A device that held an older replace unsent for longer finds it off the walk. Default 30 days.
   */
  readonly lineageSettleAfter?: Temporal.Duration;
  /**
   * The document runtime (RFC-0023 §4.3): the adapters this device opens its document columns
   * with, as `mesh.docs`. Absent, document columns fold, are kept and forwarded, and none opens.
   */
  readonly documents?: MeshDocuments;
}

/** Who this mesh trusts, and the private halves only the peer that *is* one of them holds. */
export interface Trust {
  /** The peer whose signature grants must carry; absent, the mesh runs ungranted — schema checks only. */
  readonly issuer?: PeerId;
  /** The peer whose events may write `global` tables — shipped in config like the issuer's. */
  readonly authority?: PeerId;
  /**
   * Authorities trusted before a key rotation, each through the sequence number of its last event
   * then: that history stays the authority's on a device that replays it, and nothing it signs
   * after is admitted.
   */
  readonly retired?: readonly RetiredAuthority[];
  /** Keys that signed access before `issuer` or beside it, each believed for what it signed by a time. */
  readonly earlier?: GrantRegistryOptions["earlier"];
  /** The records of the server's keys this device holds, which the access it hands on carries. */
  readonly keys?: GrantRegistryOptions["keys"];
  /** Told of such records as they arrive with somebody's access. */
  readonly onKeys?: GrantRegistryOptions["onKeys"];
  /** The issuer's private half. Only the org's root of trust holds this; it unlocks `grants.issue`. */
  readonly issuerKey?: Identity;
  /** Consult the host's withdrawal journal before automatic renewal or redistribution. */
  readonly pendingRemoval?: (device: PeerId, partition: PartitionKey) => boolean;
  /**
   * The issuer's content keys for sealed partitions (D40), the other secret only the issuer holds.
   * Given, every grant `grants.issue` and `grants.renew` mint carries the keys for the sealed
   * partitions it names, wrapped to its device, and `grants.rekey` rotates one. Persist its
   * `held()`: it is the only copy.
   */
  readonly partitionKeys?: PartitionKeys;
  /**
   * Content keys a server seals its own writes with in a partition it does not read: what it
   * writes there is stored sealed, as a member's is, and is folded into nothing.
   */
  readonly lent?: Pick<KeyRing, "currentKey" | "crypto">;
  /** The account's private half. Only a device vouching for itself holds this; it unlocks `accounts.link`. */
  readonly accountKey?: Identity;
  /**
   * Read `_links` rows where no grant is held, so `owner()` answers across a person's devices in
   * the two rungs that have no issuer (D21). Set identically on every peer like `issuer` and
   * `authority` — never gated on holding {@link Trust.accountKey}, or a peer's verdict would
   * depend on which keys it happens to carry and two peers would disagree forever. Rollout is
   * one-way: a peer with this off admits strictly more, never less.
   */
  readonly accounts?: boolean;
}

/**
 * Where a device's data lives, as one answer instead of seven fields.
 *
 * `dir` alone is the ordinary case: the platform opens its own SQLite there — OPFS-backed WASM in
 * a browser, a file under Bun and Node. Everything else on this type is an escape hatch for a
 * caller who has already opened something, and each stays **theirs to close**, which is the
 * property that makes one database per tenant possible (D07).
 */
export interface SqliteStorage {
  readonly dialect: "sqlite";
  /** Where the default store's file goes (one SQLite file per identity). Default `.syncmesh`. */
  readonly dir?: string;
  /** Your own connection: tables and capture are installed on it and it becomes the log too. */
  readonly driver?: SqlDriver;
  /**
   * Refuse a write to a synced table made outside a mesh write — raw SQL on the connection, an
   * ORM call outside `mesh.write` — rather than let the row change with no event to carry it
   * (gaps U5). Default `true`; `false`, or `{ except: [table] }` for the tables something else
   * writes, or `{ stage: [table] }` to file such writes for `stagedChangeSource` (RFC-0025).
   * Applies where the mesh installs the tables: a `driver`, or the platform default. Staging is
   * for an authority's store: the events a sweep becomes are signed by the engine that runs
   * `startCapture`, so on a device they carry the device's signature and its grants.
   */
  readonly strict?: StrictCapture;
  /**
   * This database is a server's only store (plan/api-redesign.md, 15.1): its log is kept by room
   * and in arrival order with every event signed as it is written, its rows are read when a
   * batch needs them and never loaded whole, and a database that holds a log in the earlier
   * layout is refused in a sentence. For a server; a device keeps every row in memory.
   */
  readonly oneCopy?: boolean;
  /**
   * Stores someone else opened — what `scopedStores().open(scope)` hands back (D07).
   *
   * This is how a device runs **one mesh per top-level instance, over one database each**: an
   * org's log, state and tables live in a file that holds nothing of any other org, so leaving
   * one is closing a mesh, `forget(scope)`, and deleting a file. They stay yours to close, like a
   * `driver`, because the set that opened them is what knows when they are finished with.
   */
  readonly stores?: Stores;
  /**
   * The set those `stores` came from, and how to delete one scope's files — what lets
   * `recovery.stores` shed a store this device no longer holds a grant for (book ch. 13).
   *
   * Absent, there is no sweep: a mesh over one driver has nothing to shed but itself. The
   * deletion is yours for the same reason the set is — only the caller knows where the files are.
   */
  readonly sweep?: {
    readonly set: ScopedStoreSet;
    readonly remove: (scope: StoreScope) => Promise<void>;
  };
  /**
   * The event log alone — a mesh with no SQL tables and no `on()`. Memory is never a default:
   * ask with `createMemoryEventStore()`.
   */
  readonly store?: EventStore;
  readonly stateStore?: StateStore;
  /** Protect draft values using a host-provisioned local key. */
  readonly draftProtection?: LocalProtection;
  /** Where fetched bytes are cached (D18); absent, an in-memory cache for the process. */
  readonly blobs?: BlobStore;
}

/**
 * Postgres, for the node whose folded rows are somebody else's tables too.
 *
 * The same store as {@link SqliteStorage} in every way that matters to the engine — a log, the
 * rows it folds to, and the capture that turns a write into an event — and the difference is who
 * else is reading. The fold materializes *into your schema*, and a `SELECT` from a report, a cron
 * job or another service sees what the mesh agreed on without asking the mesh anything (book
 * ch. 18).
 *
 * **The driver is the dialect.** `postgresDriver` from `@syncmesh/postgres` carries
 * `dialect: "postgres"` and every layer below reads it off the connection, so a mismatch between
 * what a caller asked for and what they handed over is not representable.
 */
export interface PostgresStorage {
  readonly dialect: "postgres";
  /** The connection this node folds into — yours to open, and yours to close. */
  readonly driver: SqlDriver & { readonly dialect: "postgres" };
  /**
   * Compile the schema's `read` rules into the database's own row-level policies on boot.
   *
   * Belt and braces rather than the enforcement itself: every receiver already checks `allow` at
   * the fold, and this puts the same rules where a hand-written `SELECT` on the same connection
   * cannot get around them. The role the app connects with must not be a superuser or BYPASSRLS,
   * or Postgres itself waves it through.
   */
  readonly rls?: boolean;
  /**
   * Refuse a write to a synced table made outside a mesh write (gaps U5): a guard trigger raises
   * on it, and on a `TRUNCATE` of one. Default `true`; `{ except: [table] }` for the tables an
   * external writer owns, whose writes then reach no peer; `{ stage: [table] }` for a table it
   * writes alongside the mesh, whose writes `stagedChangeSource` sweeps into events (RFC-0025);
   * the writer's role needs only its grants on the table, since the filing function runs as the
   * role that installed it. A role that can set `syncmesh.armed` itself can get past it. The
   * triggers are `ENABLE ALWAYS`, which needs the table's owner at install, and a data-only
   * `pg_restore` or a `COPY` into a synced table needs `--disable-triggers`.
   */
  readonly strict?: StrictCapture;
  /**
   * This database is a server's only store (plan/api-redesign.md, 15.1): its log is kept by room
   * and in arrival order with every event signed as it is written, its rows are read when a
   * batch needs them and never loaded whole, and a database that holds a log in the earlier
   * layout is refused in a sentence. For a server; a device keeps every row in memory.
   */
  readonly oneCopy?: boolean;
  /** Protect draft values using a host-provisioned local key. */
  readonly draftProtection?: LocalProtection;
  /** Where fetched bytes are cached (D18); absent, an in-memory cache for the process. */
  readonly blobs?: BlobStore;
}

/** Where a node's data lives — one of the two answers, told apart by the connection it names. */
export type Storage = SqliteStorage | PostgresStorage;

/**
 * SQLite on this device, wherever this device keeps it.
 *
 * @example
 * const client = createClient({ schema, procedures, storage: sqlite({ dir: ".rounds" }) });
 */
export const sqlite = (options: Omit<SqliteStorage, "dialect"> = {}): SqliteStorage => ({
  dialect: "sqlite",
  ...options,
});

/**
 * Postgres on a connection you opened.
 *
 * @example
 * import { postgres } from "@syncmesh/procedures";
 * import { postgresDriver } from "@syncmesh/postgres";
 *
 * const server = await createServer({
 *   schema,
 *   procedures,
 *   handlers,
 *   storage: postgres({ driver: postgresDriver(sql), rls: true }),
 * });
 */
export const postgres = (options: Omit<PostgresStorage, "dialect">): PostgresStorage => ({
  dialect: "postgres",
  ...options,
});
