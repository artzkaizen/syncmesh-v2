import type { PartitionKey, PeerId, SyncEvent } from "@syncmesh/kernel";
import type { Identity, GrantRegistry } from "@syncmesh/wire";

import { Result, TaggedError } from "@syncmesh/result";
import { RESERVED } from "@syncmesh/schema";
import { Temporal } from "@syncmesh/temporal";
import {
  decodeAndVerify,
  decodeCbor,
  newContentKey,
  sealPayload,
  openPayload,
  wrapKey,
  unwrapKey,
  encodeCbor,
  hexToBytes,
  randomBytes,
  signEvent,
  verify,
} from "@syncmesh/wire";

import type { Engine } from "./engine.js";

import { liveEntry } from "./access.js";
import { column, revokedAt, revokeDevice, revocationKey, type Revocation } from "./authority.js";

/** The authority cannot serve a notice or the device cannot accept it. */
export class NoticeRejected extends TaggedError("NoticeRejected")<{
  /** A verified request reached an unavailable authority. Retry with a fresh challenge. */
  retryable?: boolean;
  cause?: unknown;
  message: string;
}> {}

/** Persist the request (including at) before dispatch. Retry only the failed items. */
export async function revokeDevices(
  engine: Engine,
  requests: readonly (Revocation & { at: Temporal.Instant })[],
  registry?: Pick<GrantRegistry, "get">,
) {
  const outcomes = [];
  for (const request of requests) {
    const { partition, device, at } = request;
    const held = () =>
      (revokedAt(engine, partition, device)?.epochMilliseconds ?? -Infinity) >=
      at.epochMilliseconds;
    const result = held() ? undefined : await revokeDevice(engine, request);
    const grant = (registry?.get ?? engine.getGrant)?.(device);
    const entry = grant && liveEntry(grant, partition);
    const cutoff = revokedAt(engine, partition, device);
    if (result?.isErr() && !held())
      outcomes.push({ request, status: "failed" as const, error: result.error });
    else if (entry && cutoff && entry.issuedAt.epochMilliseconds > cutoff.epochMilliseconds)
      outcomes.push({ request, status: "superseded" as const, issuedAt: entry.issuedAt, cutoff });
    else if (result?.isOk())
      outcomes.push({ request, status: "committed" as const, event: result.value });
    else outcomes.push({ request, status: "held" as const });
  }
  return outcomes;
}

/** Record runs in the authority log transaction. The index must outlive log trimming. */
export interface NoticeArchive {
  readonly record: (partition: PartitionKey, device: PeerId, event: SyncEvent) => Promise<void>;
  readonly read: (partition: PartitionKey, device: PeerId) => Promise<Uint8Array | undefined>;
}

/** All three values must be pinned independently of the notice response. */
export interface NoticeTarget {
  readonly authority: PeerId;
  readonly device: PeerId;
  readonly partition: PartitionKey;
}

/** Only an exact authority withdrawal for this recipient can bypass a peer read gate. */
export const targetTime = (event: SyncEvent, target: NoticeTarget) => {
  if (
    event.peerId !== target.authority ||
    event.procedure !== "_revocations.write" ||
    event.partition !== target.partition ||
    event.changes.length !== 1 ||
    event.local
  )
    return;
  const [change] = event.changes;
  const key = revocationKey(target.partition, target.device);
  if (
    change?.kind !== "insert" ||
    change.table !== RESERVED.revocations ||
    change.key !== key ||
    change.row.size !== 3 ||
    change.row.get(column("id")) !== key ||
    !change.row.has(column("reason"))
  )
    return;
  const at = change.row.get(column("at"));
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- wire cell narrowing
  return typeof at === "number" && Number.isSafeInteger(at) ? at : undefined;
};

/** Read the latest archived event, consulting retained log entries only for legacy stores. */
async function latest(engine: Engine, signer: Identity, target: NoticeTarget) {
  const { partition, device } = target;

  const at = revokedAt(engine, partition, device)?.epochMilliseconds;
  if (at === undefined) return;
  const archived = await engine.notices?.read(partition, device);
  if (archived) {
    if (targetTime(decodeAndVerify(archived).unwrap().event, target) !== at)
      throw new TypeError("Stale notice archive");
    return archived;
  }
  // Existing logs and portable stores without an archive can still serve retained events.
  const entries = (await engine.eventsSince(new Map(), { partitions: [partition] })).unwrap();
  const entry = [...entries].reverse().find(({ event }) => targetTime(event, target) === at);
  if (!entry)
    throw new NoticeRejected({
      message: "Revocation unavailable. Restore the retained authority log",
    });
  return signEvent(entry.event, signer).wire;
}

const proof = (target: NoticeTarget, nonce: Uint8Array) =>
  encodeCbor([
    "syncmesh/notice/request/1",
    target.authority,
    target.device,
    target.partition,
    nonce,
  ]);

/** Freshness window for one exchange, measured by the issuing authority. */
export const NOTICE_LIFETIME = Temporal.Duration.from({ seconds: 30 });

const rejected = (cause: unknown) =>
  cause instanceof NoticeRejected
    ? cause
    : new NoticeRejected({ message: "Invalid or unavailable notice", cause });

/** Issue one challenge per authenticated retrieval attempt. The host expires unused challenges. */
export function noticeChallenge(
  engine: Engine,
  signer: Identity,
  target: NoticeTarget,
  now = () => Temporal.Now.instant(),
) {
  if (engine.peerId !== signer.peerId || signer.peerId !== target.authority)
    return Result.err(new NoticeRejected({ message: "Wrong authority" }));
  const recipient = hexToBytes(target.device);
  if (recipient.isErr() || recipient.value.length !== 32)
    return Result.err(new NoticeRejected({ message: "Invalid notice recipient" }));
  const nonce = randomBytes(32);
  const expires = now().add(NOTICE_LIFETIME);
  let used = false;
  return Result.ok({
    nonce,
    expires,
    async answer(signature: Uint8Array) {
      if (
        used ||
        Temporal.Instant.compare(now(), expires) >= 0 ||
        !verify(proof(target, nonce), signature, recipient.value)
      )
        return Result.err(new NoticeRejected({ message: "Invalid notice proof" }));
      used = true;
      return Result.tryPromise({
        try: async () => {
          const wire = await latest(engine, signer, target);
          if (!wire) return;
          const key = newContentKey();
          try {
            return encodeCbor([
              wrapKey(target.device, key),
              sealPayload(key, wire, proof(target, nonce)),
            ]);
          } finally {
            key.fill(0);
          }
        },
        catch: (cause) =>
          new NoticeRejected({
            message: "Authority could not serve the notice",
            retryable: true,
            cause,
          }),
      });
    },
  });
}

/** Bind the recipient's proof to the authority, device, partition and exact challenge. */
export function proveNotice(device: Identity, target: NoticeTarget, nonce: Uint8Array) {
  if (target.device !== device.peerId || nonce.length !== 32)
    return Result.err(new NoticeRejected({ message: "Invalid notice challenge" }));
  return Result.ok(device.sign(proof(target, nonce)));
}

/** Idempotent delivery through the ordinary validator, including its durable quarantine path. */
export function applyNotice(engine: Engine, target: NoticeTarget, wire: Uint8Array) {
  return Result.tryPromise({
    try: async () => {
      if (engine.peerId !== target.device) throw new NoticeRejected({ message: "Wrong recipient" });
      const entry = decodeAndVerify(wire).unwrap();
      const at = targetTime(entry.event, target);
      if (at === undefined)
        throw new NoticeRejected({ message: "Not a revocation for this workspace and device" });
      const held = () => revokedAt(engine, target.partition, target.device)?.epochMilliseconds;
      if ((held() ?? -Infinity) >= at) return false;
      const report = (await engine.receive(entry)).unwrap();
      if ((held() ?? -Infinity) < at)
        throw new NoticeRejected({ message: "Revocation not folded. Keep locked and retry" });
      return report.folded > 0;
    },
    catch: rejected,
  });
}

/** Opens the recipient-only response to one challenge. Pass its signed event to applyNotice. */
export function openNotice(
  device: Identity,
  target: NoticeTarget,
  nonce: Uint8Array,
  response: Uint8Array,
) {
  return Result.try({
    try: () => {
      const box = decodeCbor(response).unwrap();
      if (
        device.peerId !== target.device ||
        !Array.isArray(box) ||
        box.length !== 2 ||
        !(box[0] instanceof Uint8Array) ||
        !(box[1] instanceof Uint8Array)
      )
        throw new TypeError("Invalid notice envelope");
      const key = unwrapKey(device, box[0]).unwrap();
      try {
        return openPayload(key, box[1], proof(target, nonce)).unwrap();
      } finally {
        key.fill(0);
      }
    },
    catch: rejected,
  });
}
