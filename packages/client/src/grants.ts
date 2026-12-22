import type { Engine, Log, Logger, RowLookup, StoreFailure } from "@syncmesh/engine";
import type { JsonValue, PartitionKey, PeerId } from "@syncmesh/kernel";
import type { InvalidPartitionKey } from "@syncmesh/kernel";
import type { GrantStore, SqlDriver } from "@syncmesh/storage";
import type { Grant, GrantError, GrantRegistry, Identity, PartitionKeys } from "@syncmesh/wire";

import { createLogger, graceMillis, revokedAt, ruleClaims } from "@syncmesh/engine";
import { Result, TaggedError, omitUndefined, panic } from "@syncmesh/result";
import { sqlGrantStore } from "@syncmesh/storage";
import { Temporal, addToInstant } from "@syncmesh/temporal";
import { readGrantOrigin } from "@syncmesh/wire";

import { createGrantRetry } from "./grant-retry.js";
import {
  grantIssuer,
  type DeviceOfAnother,
  type GrantClockConflict,
  GrantPreparationFailed,
} from "./issue.js";

/** What flow B's approval screen fills in; `now` and the signature come from the mesh. */
export interface IssueRequest {
  readonly account: string;
  /** From the grant-request frame — attacker-writable, and binding it here is exactly the point. */
  readonly device: PeerId;
  /** The role held in every partition {@link IssueRequest.roles} does not name. */
  readonly role?: string;
  /** The role held in each partition, by its key: `{ "organization:acme": "admin" }`. */
  readonly roles?: Readonly<Record<string, string>>;
  /**
   * The partitions the device is in from now on. One it was in and that is not here is ended: its
   * grant goes on saying what its holder was there, so what they wrote before stays valid.
   */
  readonly partitions: readonly string[];
  readonly claims?: Readonly<Record<string, JsonValue>>;
  readonly validFor: Temporal.Duration;
}

/** `renew` was asked about a device this registry holds nothing for, so there is nothing to copy. */
export class NoGrantHeld extends TaggedError("NoGrantHeld")<{
  device: PeerId;
  message: string;
}> {}

/** `renew` was asked to readmit a device an authority revoked; a deliberate `issue` still may. */
export class DeviceRevoked extends TaggedError("DeviceRevoked")<{
  device: PeerId;
  partition: string;
  message: string;
}> {}

/** Why nothing was signed, and nothing registered. */
export type IssueError =
  | InvalidPartitionKey
  | GrantError
  | GrantClockConflict
  | GrantPreparationFailed
  | DeviceOfAnother;

/** The registry every mesh has, plus minting where this process holds the issuer key. */
export interface MeshGrants extends GrantRegistry {
  /** Mints, registers locally (the issuer must validate the grantee too), and returns the wire bytes to send. Panics unless `createClient` was given `trust.issuerKey`. */
  readonly issue: (request: IssueRequest) => Result<Uint8Array, IssueError>;
  /**
   * Grants that lapse inside `within`, soonest first, counting the ones that already have.
   *
   * The renewal loop D08 asks for, minus the timer: an authority calls this on whatever schedule
   * suits it — a poll, a wake-up, the top of a sync session — and `renew`s what comes back. Short
   * validity is only a containment for a stolen device if renewal is cheap, and a timer owned by
   * this library would be one nobody could test or align with their own scheduler.
   */
  readonly expiring: (within: Temporal.Duration) => readonly Grant[];
  /**
   * Re-issues the grant held for a device on the same account, role, partitions and claims, with
   * `validFor` measured afresh from now. The whole point is that a caller never restates the
   * request: derive it by hand and sooner or later one path drops `claims`, and the device
   * silently loses the `allow` rules that read them.
   */
  readonly renew: (
    device: PeerId,
    validFor: Temporal.Duration,
  ) => Result<Uint8Array, IssueError | NoGrantHeld | DeviceRevoked>;
  /**
   * Rotates a sealed partition's content key and re-issues every held grant that still names it,
   * each to its current expiry, so the members carry the new epoch (D40). The removal comes
   * first — `issue` the departing device a grant without the partition — and this second: the
   * departed keeps what it already read and opens nothing written after. Answers the wires it
   * minted, each already registered and so on its way to every link as `issue`'s are; panics
   * unless `createClient` was given `trust.issuerKey` and `trust.partitionKeys`.
   *
   * @example
   * ```ts
   * mesh.grants.issue({ ...bob, partitions: ["team:acme"] }); // Bob leaves HR
   * mesh.grants.rekey(hr); // everyone still in HR now carries epoch 2
   * ```
   */
  readonly rekey: (partition: PartitionKey) => Result<readonly Uint8Array[], IssueError>;
  /** Re-issue current durable epochs after a rotation or interrupted delivery. */
  readonly redistribute: (partition: PartitionKey) => Result<readonly Uint8Array[], IssueError>;
}

/**
 * What renewal must know about a device besides its grant, and cannot learn from the registry:
 * both facts live in synced rows, and `MeshGrants` holds no engine.
 *
 * Without `revokedAt`, the loop `expiring` prescribes **readmits every device the authority
 * revoked** — `renew` re-mints with a fresh `issuedAt`, and a grant issued after a revocation is
 * one the rung deliberately lets through, because that is how a deliberate re-issue readmits.
 * Automatic renewal must not be that path. A person calling `issue` still is.
 */
export interface GrantStanding {
  /** When this device's powers were withdrawn in an instance, if they were. */
  readonly revokedAt?: (device: PeerId, partition: PartitionKey) => Temporal.Instant | undefined;
  /** How much sooner than `expiresAt` an instance stops trusting a grant, if it says (RFC-0016). */
  readonly graceMillis?: (partition: PartitionKey) => number | undefined;
}

export interface MeshGrantsOptions {
  readonly pendingRemoval?: (device: PeerId, partition: PartitionKey) => boolean;
  readonly issuerKey?: Identity;
  /** The issuer's content keys for sealed partitions (D40); every minted grant carries its share. */
  readonly partitionKeys?: PartitionKeys;
  readonly now: () => Temporal.Instant;
  /** The vouched fields a rule of the partition reads: what a grant's past keeps of each standing. */
  readonly reads?: (partition: PartitionKey) => ReadonlySet<string>;
  /** Absent, renewal sees only grants — right for a mesh with no authority, wrong for one with. */
  readonly standing?: GrantStanding;
  /** Where a minted grant is said, once the engine it is said through exists. */
  readonly log?: () => Logger | undefined;
}

/** What a load of stored grants found: how many came back, and how many the registry refused. */
export interface GrantsRestored {
  /** Settles once every grant registered or forgotten so far is written: what a stop waits on. */
  readonly saved: () => Promise<void>;
  readonly restored: number;
  /** Grants that no longer verify — expired, almost always — dropped from the store on the way past. */
  readonly dropped: number;
}

/**
 * Fills the registry from the store, then keeps the two in step for the rest of the session.
 *
 * Every stored wire goes back in through `register`, so the issuer's signature is checked again
 * and an expired grant does not return: a store cannot launder a grant into something the
 * registry would not have accepted from a peer. What fails to come back is deleted rather than
 * left to be re-read on every boot.
 */
export async function rememberGrants(
  registry: GrantRegistry,
  store: GrantStore,
  settled: () => Promise<void> = () => Promise.resolve(),
  log: Logger = createLogger(),
): Promise<Result<GrantsRestored, StoreFailure>> {
  /** A grant write that failed is said: the grant holds for this run and is gone after a restart. */
  const said = (written: Result<void, StoreFailure>): void => {
    if (written.isErr())
      log.warn("mesh.grant.unsaved", "a grant could not be saved", { cause: written.error });
  };
  const stored = await store.all();
  if (stored.isErr()) return stored;
  let restored = 0;
  let dropped = 0;
  for (const wire of stored.value) {
    const grant = registry.register(wire);
    if (grant.isOk()) {
      restored += 1;
      continue;
    }
    dropped += 1;
    // the device this wire named is unreadable now, so the only handle on it is the wire itself;
    // `readGrantOrigin` reads the core without verifying, which is all a delete needs
    const origin = readGrantOrigin(wire);
    if (origin.isOk()) await store.delete(origin.value.device);
  }
  // one queue, so a later grant is never overwritten by an earlier one still waiting; each waits
  // for `settled` — the purge a narrowing grant starts (D45) — so a narrower grant is kept only
  // once what it took away is gone: a device stopped in between restarts on the wider grant and
  // learns of the narrowing again from the next session that carries it
  let saving: Promise<void> = Promise.resolve();
  registry.onRegistered((grant, wire) => {
    saving = saving.then(settled).then(async () => said(await store.put(grant.device, wire)));
  });
  registry.onForgotten((device) => {
    saving = saving.then(async () => said(await store.delete(device)));
  });
  return Result.ok({ restored, dropped, saved: () => saving });
}

/** Says a signed record of somebody's access that this build cannot read, and so left out. */
export const createUnreadReport = (log: Log | undefined) => (cause: GrantError) =>
  createLogger(log).warn(
    "mesh.grant.unread",
    "a signed record of a device's access cannot be read, so what was held before it still stands",
    { cause },
  );

/** The grants this device already knew, back from its own database; nothing to restore without one. */
export async function restoreGrants(
  registry: GrantRegistry,
  booted: { readonly driver?: SqlDriver | undefined; readonly engine: Pick<Engine, "log"> },
  settled?: () => Promise<void>,
): Promise<Result<() => Promise<void>, StoreFailure>> {
  if (booted.driver === undefined) return Result.ok(() => Promise.resolve());
  const store = await sqlGrantStore(booted.driver);
  if (store.isErr()) return store;
  const remembered = await rememberGrants(registry, store.value, settled, booted.engine.log);
  return remembered.map(({ saved }) => saved);
}

/**
 * The two synced facts renewal needs, read off whichever engine exists by the time it is asked.
 * Before boot there is none and both answer "nothing known", which is the honest answer for a
 * mesh that has not opened its log yet — and renewal cannot run before then anyway.
 */
const createStanding = (getEngine: () => Engine | undefined): GrantStanding => ({
  revokedAt: (device, partition) => {
    const engine = getEngine();
    return engine === undefined ? undefined : revokedAt(engine, partition, device);
  },
  graceMillis: (partition) => {
    const engine = getEngine();
    if (engine === undefined) return undefined;
    return graceMillis(partition, engine.row);
  },
});

/**
 * The registry plus its renewal seams, and the one call that closes the loop once an engine
 * exists. Grants are built before the engine that holds the rows renewal must consult — the
 * validator needs `getGrant` to boot — so the dependency runs backwards for exactly that window,
 * and `bind` is where it is repaid rather than a construction order nobody can follow. `bind`
 * also starts {@link createGrantRetry} on that engine, and answers what closes it.
 */
export function openGrants(
  registry: GrantRegistry,
  options: MeshGrantsOptions & { readonly schema?: Parameters<typeof ruleClaims>[0] },
) {
  let engine: Engine | undefined;
  const { schema } = options;
  const rows: RowLookup = (table, key) => engine?.row(table, key);
  const grants = createMeshGrants(registry, {
    ...options,
    ...(schema !== undefined && {
      reads: (partition: PartitionKey) => ruleClaims(schema, partition, rows),
    }),
    standing: createStanding(() => engine),
    log: () => engine?.log,
  });
  const bind = (booted: Engine) => {
    engine = booted;
    return createGrantRetry(booted, registry);
  };
  return { grants, bind };
}

/** What re-issues a grant as it stands: the same account, vouched fields and role per partition. */
const renewal = (held: Grant, validFor: Temporal.Duration): IssueRequest => {
  const { account, device, partitions, roles, claims, role } = held;
  const request = { account, device, partitions, roles, claims, validFor };
  return role === undefined ? request : { ...request, role };
};

export function createMeshGrants(registry: GrantRegistry, options: MeshGrantsOptions): MeshGrants {
  const { now } = options;
  const mint = grantIssuer(registry, options);
  const issue: MeshGrants["issue"] = (request) => {
    const minted = mint(request, now());
    if (minted.isOk())
      options.log?.()?.info("mesh.grant.issued", "a grant was issued", {
        fields: omitUndefined({
          device: request.device,
          account: request.account,
          role: request.role,
          roles: request.roles === undefined ? undefined : JSON.stringify(request.roles),
          partitions: request.partitions.map(String).join(","),
        }),
      });
    return minted;
  };
  const standing = options.standing ?? {};

  /** The instant an instance stops trusting this grant: its expiry, less whatever grace it declares. */
  const cutoff = (grant: Grant): Temporal.Instant => {
    const graces = grant.partitions.map((p) => standing.graceMillis?.(p) ?? 0);
    // the strictest instance decides: a grant refused anywhere is one worth renewing everywhere
    return grant.expiresAt.subtract({ milliseconds: Math.max(0, ...graces) });
  };

  /** The instance that withdrew this device's powers since the grant was issued, if one did. */
  const revokedIn = (grant: Grant): PartitionKey | undefined =>
    grant.partitions.find((partition) => {
      if (options.pendingRemoval?.(grant.device, partition)) return true;
      const at = standing.revokedAt?.(grant.device, partition);
      const { issuedAt } = grant.entries.get(partition) ?? grant;
      return at !== undefined && Temporal.Instant.compare(issuedAt, at) <= 0;
    });

  const expiring: MeshGrants["expiring"] = (within) => {
    const deadline = addToInstant(now(), within);
    return (
      registry
        .all()
        .filter((grant) => Temporal.Instant.compare(cutoff(grant), deadline) <= 0)
        // a revoked device is not "expiring", it is finished: listing it invites the loop to
        // readmit it, and a caller reading this list has no way to know it should not
        .filter((grant) => revokedIn(grant) === undefined)
        .sort((a, b) => Temporal.Instant.compare(cutoff(a), cutoff(b)))
    );
  };

  const renew: MeshGrants["renew"] = (device, validFor) => {
    // `all`, not `get`: a grant that lapsed while the device was dark is the one most worth
    // renewing, and reading it back is not a right — the re-issue is signed here either way
    const held = registry.all().find((grant) => grant.device === device);
    if (held === undefined)
      return Result.err(new NoGrantHeld({ device, message: `no grant held for ${device}` }));
    const revoked = revokedIn(held);
    if (revoked !== undefined) {
      return Result.err(
        new DeviceRevoked({
          device,
          partition: String(revoked),
          message: `${device} was revoked from ${String(revoked)}; issue a fresh grant to readmit it`,
        }),
      );
    }
    return issue(renewal(held, validFor));
  };

  const rekey: MeshGrants["rekey"] = (partition) => {
    const keys = options.partitionKeys;
    if (keys === undefined)
      return panic(
        "createClient was not given `trust.partitionKeys`; only the issuer holds sealed keys",
      );
    keys.rotate(partition);
    return redistribute(partition);
  };
  const redistribute: MeshGrants["redistribute"] = (partition) => {
    return Result.gen(function* () {
      if (!options.partitionKeys?.epoch(partition))
        return Result.err(
          new GrantPreparationFailed({ message: "Load the partition epoch before redistribution" }),
        );
      const wires: Uint8Array[] = [];
      const instant = now();
      for (const held of registry.all()) {
        if (!held.partitions.includes(partition) || revokedIn(held) !== undefined) continue;
        // to its current expiry: a rotation is not a renewal, and must not extend anyone's grant
        const left = instant.until(held.expiresAt);
        if (left.sign <= 0) continue;
        wires.push(yield* mint(renewal(held, left), instant, true));
      }
      // Validate every target before notifying a single registry listener.
      for (const wire of wires) yield* registry.register(wire);
      return Result.ok(wires);
    });
  };

  return { ...registry, issue, expiring, renew, rekey, redistribute };
}
