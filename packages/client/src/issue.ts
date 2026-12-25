import type { PartitionKey, PeerId } from "@syncmesh/kernel";
import type { Grant, GrantRegistry, GrantRequest } from "@syncmesh/wire";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Result, omitUndefined, panic, TaggedError } from "@syncmesh/result";
import { addToInstant, type Temporal } from "@syncmesh/temporal";
import { equalClaims, issueGrant, unreadRecord, verifyGrant } from "@syncmesh/wire";

import type { IssueRequest, MeshGrantsOptions } from "./grants.js";

/** A changed grant needs a later signed millisecond. Never advance the issuer clock artificially. */
export class GrantClockConflict extends TaggedError("GrantClockConflict")<{
  message: string;
  retryAfter: Temporal.Instant;
}> {}
/** No registry update was made for a failed wrapping or signing operation. */
export class GrantPreparationFailed extends TaggedError("GrantPreparationFailed")<{
  message: string;
  cause?: unknown;
}> {}
/**
 * The device asked for is held for another account. A device's key is one person's: signed for a
 * second, it would hand them the first one's earlier writes to answer for, and whoever hears of
 * the two apart from each other would read them as two different people.
 */
export class DeviceOfAnother extends TaggedError("DeviceOfAnother")<{
  device: PeerId;
  message: string;
}> {}
/** Whether two lists name the same things, in whatever order; a list that is absent names none. */
const sameNames = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
  (a === undefined) === (b === undefined) &&
  [...(a ?? [])].sort().join() === [...(b ?? [])].sort().join();

/** Whether what is held whole is what is asked for, each with the role it is held under. */
const sameWithin = (held: Grant["within"], asked: IssueRequest["within"] = []): boolean => {
  const live = held.filter((each) => each.endedAt === undefined);
  return (
    live.length === asked.length &&
    asked.every((each) =>
      live.some(
        (one) => one.partition === each.partition && one.of === each.of && one.role === each.role,
      ),
    )
  );
};

function matches(
  previous: Grant,
  request: IssueRequest,
  partitions: PartitionKey[],
  issued: Temporal.Instant,
  options: MeshGrantsOptions,
) {
  const role = (scope: PartitionKey) => request.roles?.[scope] ?? request.role;
  return (
    issued.epochMilliseconds === previous.issuedAt.epochMilliseconds &&
    previous.account === request.account &&
    partitions.every((scope) => previous.roles[scope] === role(scope)) &&
    partitions.every((scope) => sameNames(previous.abilities[scope], request.abilities?.[scope])) &&
    equalClaims(previous.claims, request.claims ?? {}) &&
    addToInstant(issued, request.validFor).epochMilliseconds ===
      previous.expiresAt.epochMilliseconds &&
    sameWithin(previous.within, request.within) &&
    partitions.length === previous.named.length &&
    partitions.every((scope, i) => {
      const epoch = options.partitionKeys?.epoch(scope);
      return (
        scope === previous.named[i] &&
        (epoch === undefined ||
          previous.keys?.some((k) => k.partition === scope && k.epoch === epoch))
      );
    })
  );
}

/** The partitions a request names, or why this device may not be signed for them as of `issued`. */
const resolvePartitions = (
  registry: GrantRegistry,
  request: IssueRequest,
  issued: Temporal.Instant,
  options: MeshGrantsOptions,
) =>
  Result.gen(function* () {
    const holder = registry.latest(request.device)?.account;
    if (holder !== undefined && holder !== request.account)
      return Result.err(
        new DeviceOfAnother({
          device: request.device,
          message:
            "this device's access is signed for another account, and a device is one person's: whoever uses it now enrols under a key of their own",
        }),
      );
    const partitions: PartitionKey[] = [];
    for (const p of request.partitions) partitions.push(yield* parsePartitionKey(p));
    for (const partition of partitions) {
      const at = options.standing?.revokedAt?.(request.device, partition);
      if (at && issued.epochMilliseconds <= at.epochMilliseconds)
        return Result.err(
          new GrantClockConflict({
            retryAfter: at,
            message: "Readmission must follow the revocation cutoff",
          }),
        );
    }
    return Result.ok(partitions);
  });

/** Only wrap keys for a grant that can supersede both the current wire and any withdrawal. */
export function grantIssuer(registry: GrantRegistry, options: MeshGrantsOptions) {
  const { issuerKey } = options;

  return (request: IssueRequest, issued: Temporal.Instant, stage = false) => {
    if (issuerKey === undefined)
      return panic("createClient was not given `trust.issuerKey`; only the issuer can mint grants");
    return Result.gen(function* () {
      const partitions = yield* resolvePartitions(registry, request, issued, options);
      const previous = registry.latest(request.device);
      if (previous && issued.epochMilliseconds <= previous.issuedAt.epochMilliseconds) {
        const held = registry.wire(request.device);
        if (held && matches(previous, request, partitions, issued, options)) return Result.ok(held);
        return Result.err(
          new GrantClockConflict({
            retryAfter: previous.issuedAt,
            message: "Retry after the previous issue millisecond",
          }),
        );
      }
      const { account, device, role, roles, abilities, within, outer, claims, validFor } = request;
      const full = {
        ...omitUndefined({ role, roles, abilities, within, outer, claims }),
        account,
        device,
        partitions,
        validFor,
        now: issued,
        // what it held goes on being said: earlier writes are judged by it, on every device
        replaces: registry.latest(device),
        withdrawnAt: (partition: PartitionKey) => options.standing?.revokedAt?.(device, partition),
        ...omitUndefined({ reads: options.reads }),
      } satisfies GrantRequest;
      // the grant is the key's only carrier: what it admits to, sealed, it hands the keys for
      const keys = yield* Result.try({
        try: () => options.partitionKeys?.wrap(request.device, partitions) ?? [],
        catch: (cause) =>
          new GrantPreparationFailed({ message: "Partition keys unavailable", cause }),
      });
      const wire = issueGrant(issuerKey, keys.length === 0 ? full : { ...full, keys });
      // a device leaves out a record it cannot read and goes on believing the one before it
      const cause = unreadRecord(wire, issuerKey.peerId);
      if (cause !== undefined)
        return Result.err(
          new GrantPreparationFailed({
            message: "A record of the grant would not be readable, so none of it was signed over",
            cause,
          }),
        );
      if (stage) {
        yield* verifyGrant(wire, issuerKey.peerId, issued);
        return Result.ok(wire);
      }
      yield* registry.register(wire);
      // with what ended before this, which the new records leave as it was said then
      return Result.ok(registry.wire(device) ?? wire);
    });
  };
}
