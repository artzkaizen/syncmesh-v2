import type { Mesh } from "@syncmesh/client";
import type { Logger } from "@syncmesh/engine";
import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Membership } from "@syncmesh/schema";
import type { ServerRooms } from "@syncmesh/storage";
import type { Temporal } from "@syncmesh/temporal";
import type { Grant } from "@syncmesh/wire";

import { revocations } from "@syncmesh/engine";
import { RESERVED } from "@syncmesh/schema";

import type { DeviceMemory } from "../install-memory.js";

import { membershipKey } from "../access/choice.js";
import { organizationIn } from "./organization.js";

/**
 * Something a restore left that only a person can settle.
 *
 * - `removed`: a removal made after the backup came back from a device, and the app's sign-in
 *   tables, which went back too, list the person as a member again. They stay out until then.
 * - `let-in`: access given after the backup came back, and those tables do not list the person.
 * - `conflict`: a row that came back has a key or a unique value that another row took since.
 */
export type Unsettled = {
  readonly organization: string;
  /** Epoch milliseconds: when what it is about happened. */
  readonly at: number;
} & (
  | { readonly what: "removed" | "let-in"; readonly partition: string; readonly user: string }
  | { readonly what: "conflict"; readonly table: string; readonly key: string }
);

/** How an operator settles one: the person stays out, or is a member as the sign-in tables say. */
export type Settlement = "removed" | "member";

/** What a server lends to have what comes back held against its app's sign-in tables. */
export interface AccessFacts {
  /** What the app says a device's person belongs to now. */
  readonly memberships: (held: Grant) => Promise<readonly Membership[]>;
  /** Ends a device's access to partitions, from now. */
  readonly end: (device: PeerId, partitions: readonly PartitionKey[]) => Promise<void>;
  /** Signs again for every device of somebody, from what they belong to. */
  readonly refresh: (user: string) => Promise<void>;
}

const KEPT = "server.unsettled";
/** How many are kept: a restore that collides with more than this has another trouble. */
const MOST = 1000;
const CONFLICT = "conflict";

interface Kept {
  readonly open: readonly Unsettled[];
  /** Whoever stays out of a partition whatever the app's tables say, as `<partition> <user>`. */
  readonly out: readonly string[];
  /** What an operator has settled, and when: the same thing found again is not asked again. */
  readonly settled: readonly (readonly [what: string, at: number])[];
}
const NOTHING: Kept = { open: [], out: [], settled: [] };

const named = (partition: string, user: string): string => `${partition} ${user}`;

/** What one is about, so the same thing found twice is listed once. */
const about = (each: Unsettled): string =>
  JSON.stringify(
    each.what === "conflict"
      ? [each.what, each.table, each.key]
      : [each.what, each.partition, each.user],
  );

export interface UnsettledDeps {
  readonly mesh: Pick<Mesh, "engine" | "grants">;
  readonly memory: DeviceMemory;
  readonly log: Logger;
  readonly now: () => Temporal.Instant;
  /** When the backup was made, while what came after it may still come back; absent otherwise. */
  readonly backup: () => number | undefined;
  /** When the restored server started: what happened since is its own doing. */
  readonly since: () => number | undefined;
  readonly told: () => void;
}

/** What finds each thing to settle, among the removals and the access that came back. */
function createFinder({
  mesh: { engine, grants },
  since: startedAt,
  facts,
  keepsOut,
  isOut,
  known,
  add,
}: Pick<UnsettledDeps, "mesh" | "since"> & {
  readonly facts: () => AccessFacts | undefined;
  /** An operator said this person stays out. */
  readonly keepsOut: (partition: string, user: string) => boolean;
  readonly isOut: (partition: string, user: string) => boolean;
  readonly known: (found: Unsettled) => boolean;
  readonly add: (found: Unsettled) => Promise<void>;
}) {
  const lists = async (held: Grant, partition: string): Promise<boolean> =>
    (await facts()?.memberships(held))?.some((each) => membershipKey(each) === partition) === true;

  /** Every removal made after the backup, held against who the app says is a member. */
  const removals = async (backup: number): Promise<void> => {
    for (const { device, partition, at } of revocations(engine)) {
      if (at.epochMilliseconds <= backup) continue;
      const held = grants.all().find((grant) => String(grant.device) === device);
      if (held === undefined || keepsOut(partition, held.account)) continue;
      if (!(await lists(held, partition))) continue;
      const found: Unsettled = {
        what: "removed",
        organization: organizationIn(partition),
        partition,
        user: held.account,
        at: at.epochMilliseconds,
      };
      if (known(found)) continue;
      await add(found);
      // SAFETY: a revocation's partition is the key it was filed under
      const key = partition as PartitionKey;
      // written again, now, so it also ends what was signed for them since the server started
      const theirs = grants.all().filter((grant) => grant.account === held.account);
      for (const each of theirs) await facts()?.end(each.device, [key]);
    }
  };

  /** Every access given between the backup and the restore, held against the same. */
  const lettings = async (backup: number): Promise<void> => {
    const since = startedAt() ?? 0;
    for (const held of grants.all()) {
      if (held.device === engine.peerId) continue;
      for (const [partition, { issuedAt, endedAt }] of held.entries) {
        const at = issuedAt.epochMilliseconds;
        if (endedAt !== undefined || at <= backup || at >= since) continue;
        if (partition.startsWith("user:") || isOut(partition, held.account)) continue;
        if (await lists(held, partition)) continue;
        await add({
          what: "let-in",
          organization: organizationIn(partition),
          partition,
          user: held.account,
          at,
        });
      }
    }
  };

  return { removals, lettings };
}

/** What a restore leaves to settle (plan/api-redesign.md, 15.2): found as it comes back, and kept until said. */
export async function openUnsettled(deps: UnsettledDeps) {
  const { mesh, memory, log, told } = deps;
  const { engine, grants } = mesh;
  const read = (await memory.read(KEPT)).unwrap();
  // SAFETY: only `keep` below writes this value, in this form
  let kept = read === undefined || read === "" ? NOTHING : (JSON.parse(read) as Kept);
  let facts: AccessFacts | undefined;
  const keep = async (next: Kept): Promise<void> => {
    kept = next;
    (await memory.keep(KEPT, JSON.stringify(next))).unwrap();
    told();
  };
  const add = async (found: Unsettled): Promise<void> => {
    if (kept.open.length >= MOST || known(found)) return;
    log.warn("access.changed", `a restore left something to settle in ${found.organization}`, {
      fields: { what: found.what },
    });
    await keep({ ...kept, open: [...kept.open, found] });
  };

  /** Whether one is listed already, or was settled after it happened. */
  const known = (found: Unsettled): boolean =>
    kept.open.some((each) => about(each) === about(found)) ||
    kept.settled.some(([what, at]) => what === about(found) && found.at <= at);

  const isOut = (partition: string, user: string): boolean =>
    kept.out.includes(named(partition, user)) ||
    kept.open.some(
      (each) => each.what === "removed" && each.partition === partition && each.user === user,
    );

  const { removals, lettings } = createFinder({
    ...deps,
    facts: () => facts,
    keepsOut: (partition, user) => kept.out.includes(named(partition, user)),
    isOut,
    known,
    add,
  });

  let order: Promise<void> = Promise.resolve();
  const look = (): void => {
    const backup = deps.backup();
    if (backup === undefined || facts === undefined) return;
    order = order
      .then(() => removals(backup))
      .then(() => lettings(backup))
      .catch((cause: unknown) =>
        log.warn("access.failed", "what a restore left could not be held against the sign-in", {
          cause,
        }),
      );
  };
  const offFolds = engine.onFoldBatch((batch) => {
    if (batch.writeTables.has(RESERVED.revocations)) look();
  });
  const offGrants = grants.onRegistered(look);

  return {
    list: (): readonly Unsettled[] => kept.open,
    /** Whether somebody stays out of a partition, whatever the app's tables say. */
    isOut,
    /** Has what comes back held against the app's sign-in tables from here on. */
    follow: (given: AccessFacts): void => {
      facts = given;
      look();
    },
    /** The app's own tables no longer list somebody who was kept out: nothing is left to hold. */
    agreed: async (partition: string, user: string): Promise<void> => {
      const out = kept.out.filter((each) => each !== named(partition, user));
      const open = kept.open.filter(
        (each) => each.what !== "removed" || each.partition !== partition || each.user !== user,
      );
      if (out.length < kept.out.length || open.length < kept.open.length)
        await keep({ ...kept, out, open });
    },
    /** Notes each row that came back and was refused for a key or a value another has. */
    watchRefusals: (onRefused: ServerRooms["onRefused"]): (() => void) =>
      onRefused(({ entry: { event }, tag }) => {
        const { partition } = event;
        if (tag !== CONFLICT || deps.backup() === undefined || partition === undefined) return;
        const [first] = event.changes;
        if (first === undefined) return;
        void add({
          what: CONFLICT,
          organization: organizationIn(partition),
          table: String(first.table),
          key: String(first.key),
          at: event.hlc[0].epochMilliseconds,
        }).catch((cause: unknown) =>
          log.warn("storage.notice", "a row that came back in conflict could not be noted", {
            cause,
          }),
        );
      }),
    /** Settles what is open about one person, or, with nobody named, an organization's conflicts. */
    resolve: async (
      organization: string,
      person: { readonly user: string; readonly as: Settlement } | undefined,
    ): Promise<number> => {
      await order;
      const mine = kept.open.filter(
        (each) =>
          each.organization === organization &&
          (person === undefined
            ? each.what === CONFLICT
            : each.what !== CONFLICT && each.user === person.user),
      );
      const open = kept.open.filter((each) => !mine.includes(each));
      // SAFETY: a partition kept here was a grant's or a revocation's own key
      const partitions = mine.flatMap((each) =>
        each.what === CONFLICT ? [] : [each.partition as PartitionKey],
      );
      const out =
        person?.as === "removed"
          ? [...new Set([...kept.out, ...partitions.map((each) => named(each, person.user))])]
          : kept.out;
      const at = deps.now().epochMilliseconds;
      const settled = [...kept.settled, ...mine.map((each) => [about(each), at] as const)];
      if (mine.length > 0) await keep({ open, out, settled });
      if (person === undefined || facts === undefined) return mine.length;
      if (person.as === "member") await facts.refresh(person.user);
      else
        for (const { account, device } of grants.all())
          if (account === person.user) await facts.end(device, partitions);
      return mine.length;
    },
    close: (): void => {
      offFolds();
      offGrants();
    },
  };
}

export type OpenUnsettled = Awaited<ReturnType<typeof openUnsettled>>;
