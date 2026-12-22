import type { PartitionKey } from "@syncmesh/kernel";
import type { Grant, GrantRegistry, GrantRequest } from "@syncmesh/wire";

import { parsePartitionKey } from "@syncmesh/kernel";
import { Result, omitUndefined, panic, TaggedError } from "@syncmesh/result";
import { addToInstant, type Temporal } from "@syncmesh/temporal";
import { equalClaims, issueGrant, verifyGrant } from "@syncmesh/wire";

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
    equalClaims(previous.claims, request.claims ?? {}) &&
    addToInstant(issued, request.validFor).epochMilliseconds ===
      previous.expiresAt.epochMilliseconds &&
    partitions.length === previous.partitions.length &&
    partitions.every((scope, i) => {
      const epoch = options.partitionKeys?.epoch(scope);
      return (
        scope === previous.partitions[i] &&
        (epoch === undefined ||
          previous.keys?.some((k) => k.partition === scope && k.epoch === epoch))
      );
    })
  );
}

/** Only wrap keys for a grant that can supersede both the current wire and any withdrawal. */
export function grantIssuer(registry: GrantRegistry, options: MeshGrantsOptions) {
  const { issuerKey } = options;

  return (request: IssueRequest, issued: Temporal.Instant, stage = false) => {
    if (issuerKey === undefined)
      return panic("createClient was not given `trust.issuerKey`; only the issuer can mint grants");
    return Result.gen(function* () {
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
      const previous = registry.get(request.device);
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
      const { account, device, role, roles, claims, validFor } = request;
      const full = {
        ...omitUndefined({ role, roles, claims }),
        account,
        device,
        partitions,
        validFor,
        now: issued,
        // what it held goes on being said: earlier writes are judged by it, on every device
        replaces: registry.latest(device),
        withdrawnAt: (partition: PartitionKey) => options.standing?.revokedAt?.(device, partition),
      } satisfies GrantRequest;
      // the grant is the key's only carrier: what it admits to, sealed, it hands the keys for
      const keys = yield* Result.try({
        try: () => options.partitionKeys?.wrap(request.device, partitions) ?? [],
        catch: (cause) =>
          new GrantPreparationFailed({ message: "Partition keys unavailable", cause }),
      });
      const wire = issueGrant(issuerKey, keys.length === 0 ? full : { ...full, keys });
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
