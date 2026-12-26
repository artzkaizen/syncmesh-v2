import type { PeerId, PartitionKey } from "@syncmesh/kernel";
import type { Temporal } from "@syncmesh/temporal";
import type {
  AdmissionAsk,
  CarriedAnswers,
  RouteTable,
  TransportContext,
} from "@syncmesh/transport";
import type { Answer, KeyRing } from "@syncmesh/wire";

import { isWithdrawn } from "@syncmesh/engine";
import { partitionKind } from "@syncmesh/kernel";
import { omitUndefined } from "@syncmesh/result";
import {
  createAnswerCarrier,
  createAdmissionGate,
  createReadGate,
  createRouteTable,
  oneSeatPerPeer,
} from "@syncmesh/transport";
import { createKeyRing } from "@syncmesh/wire";

import type { Direct } from "./direct.js";
import type { MeshShaping } from "./transports.js";

import { openDirect } from "./direct.js";
import { logTraffic } from "./traffic.js";

/**
 * The sealed partitions a device can read (book ch. 14). Keys arrive the one way they can —
 * inside a verified grant addressed to this device — so the registry is the only feed, and a
 * device that never receives one carries every sealed event whole and reads none of it.
 */
export function createGrantKeyRing(
  identity: TransportContext["identity"],
  grants: TransportContext["grants"],
): KeyRing {
  const keys = createKeyRing(identity);
  for (const grant of grants.all()) keys.learn(grant);
  grants.onRegistered((grant) => keys.learn(grant));
  return keys;
}

/**
 * The key holder's answers as this device's links take them (plan/api-redesign.md, 15.1 part 4):
 * its own go to its ledger, and another device's are carried to it, kept across a restart where
 * the device keeps a ledger. A mesh with no ledger still carries, in memory.
 */
const answerCarrier = (
  base: Pick<Parameters<typeof createTransportContext>[0], "identity" | "authority" | "answered">,
) =>
  createAnswerCarrier({
    self: base.identity.peerId,
    keyHolder: base.authority,
    onAnswer: (answer) => base.answered?.onAnswer(answer),
    ...omitUndefined({ kept: base.answered?.carried }),
  });

/**
 * The context every transport on this device starts with, and the two tables it shares.
 *
 * Both are the device's rather than any one medium's: a route learned over BLE is one the access
 * point may advertise, and a peer reachable on two media is one conversation. Built here rather
 * than in the mesh so that what a transport is handed has one owner.
 */
export function createTransportContext(base: {
  readonly engine: TransportContext["engine"];
  readonly identity: TransportContext["identity"];
  readonly grants: TransportContext["grants"];
  readonly now: () => Temporal.Instant;
  readonly onPresence: NonNullable<TransportContext["onPresence"]>;
  /** A join completed somewhere (RFC-0019); what `$recovery.rebuild` waits on. */
  readonly onSnapshot: NonNullable<TransportContext["onSnapshot"]>;
  readonly onGrantRequest?: TransportContext["onGrantRequest"];
  readonly asks?: TransportContext["asks"];
  /** This device's storage lineage, so what it holds can be signed for (D28). */
  readonly incarnation?: TransportContext["incarnation"];
  /** Where a peer's signed custody of this device's own writes lands (D28). */
  readonly onReceipt?: TransportContext["onReceipt"];
  /** Where a peer's signed refusal of this device's own writes lands (D32). */
  readonly onRefusal?: TransportContext["onRefusal"];
  /** Where a holder's proven lineage lands, retiring what it signed out of another (D28 §2). */
  readonly onLineage?: TransportContext["onLineage"];
  /** Where the key holder's answers to this device's writes land, and what is still unanswered. */
  readonly answered?: {
    readonly onAnswer: (answer: Answer) => void;
    readonly unanswered: NonNullable<TransportContext["unanswered"]>;
    /** Where the answers this device carries for others are kept across a restart. */
    readonly carried?: CarriedAnswers;
  };
  /** This device answers for the authority itself; every other learns the way to one. */
  readonly servesAuthority: boolean;
  /** What this device can read of the sealed partitions (book ch. 14). */
  readonly keys: KeyRing;
  /** Our own partitions, for the door's grant-derived default. */
  readonly partitions: () => readonly string[];
  /** How this device shapes its part of the mesh, including who may form a link at all. */
  readonly shaping?: MeshShaping;
  /**
   * The issuer of a granted mesh, which turns on the read gate (D40): every link then sends a
   * peer only what its verified grant covers. Absent, the mesh is ungranted and links carry all.
   */
  readonly issuer?: PeerId;
  readonly authority?: PeerId;
  /** The kinds whose content is sealed, which a link may carry to a peer that cannot read them. */
  readonly sealedKinds?: ReadonlySet<string>;
  /** The authority-visibility tables (D24), which no peer-to-peer link here carries. */
  readonly withheld?: TransportContext["withheld"];
  /** Tells the app, then purges, what a transport found this device is now refused (D45). */
  readonly purge?: TransportContext["purge"];
  /** The mesh's record of peers this device is below the compaction floor of (D46). */
  readonly rejoins?: TransportContext["rejoins"];
  /** Whose checkpoint certificate this device believes: what lets a snapshot be vouched for. */
  readonly trust?: TransportContext["trust"];
  /** The checkpoint this device relays with any state it serves. */
  readonly certificate?: TransportContext["certificate"];
  /** The documents behind the rows of a snapshot, as checkpoints in its pages (E30 P5). */
  readonly snapshotDocs?: TransportContext["snapshotDocs"];
}): TransportContext & { readonly routes: RouteTable; readonly direct: Direct } {
  const routes = createRouteTable({ self: base.identity.peerId, now: base.now });
  if (base.servesAuthority) routes.serve("authority");
  /**
   * The door (book ch. 14). It needs no configuration to be useful: the grant is this door too,
   * so a peer holding one that overlaps our partitions is worth a handshake and everyone else is
   * a stranger whose slot, battery and handshake we keep.
   */
  const gate = createAdmissionGate({
    grants: base.grants,
    partitions: base.partitions,
    asking: () => base.asks?.() !== undefined,
    ...omitUndefined({ group: base.shaping?.group, handler: base.shaping?.admit }),
  });
  const { sessions, direct } = openDirect({
    ranking: base.shaping?.ranking,
    watch: logTraffic(base.engine.log),
  });
  const revoked = (peer: PeerId, partition: PartitionKey) =>
    isWithdrawn(base.engine, base.grants.get(peer), partition, peer);
  const context = {
    engine: base.engine,
    identity: base.identity,
    grants: base.grants,
    routes,
    direct,
    sessions,
    requiresSealedEvents: !!base.sealedKinds?.size,
    crypto: {
      ...base.keys.crypto(),
      requiresSeal: (partition: PartitionKey) => !!base.sealedKinds?.has(partitionKind(partition)),
      canSend: (partition: PartitionKey) =>
        !base.sealedKinds?.has(partitionKind(partition)) ||
        (base.keys.currentKey(partition) !== undefined &&
          base.grants.get(base.identity.peerId)?.partitions.includes(partition) === true &&
          !revoked(base.identity.peerId, partition)),
    },
    admits: oneSeatPerPeer(
      // the ask's own rung wins: spreading it *under* a fixed `proven` — which is what this did —
      // silently promoted every cheap dial-rung question to the strict one, so the ladder had two
      // rungs in `gate.ts` and one everywhere it was actually asked
      async (ask: AdmissionAsk) => (await gate.admit({ stage: "proven", ...ask })) === "allow",
      (peer) => sessions.get(peer) !== undefined,
    ),
    now: base.now,
    onPresence: base.onPresence,
    onSnapshot: base.onSnapshot,
  };
  const { onGrantRequest, asks } = base;
  Object.assign(context, omitUndefined({ onGrantRequest, asks }));
  // the custody half (D28, D32): each given or left out whole, never passed as `undefined`
  const { incarnation, onReceipt, onRefusal, onLineage } = base;
  Object.assign(context, omitUndefined({ incarnation, onReceipt, onRefusal, onLineage }));
  // the key holder's answers (plan/api-redesign.md, 15.1 part 4): this device's own go to its
  // ledger, and another device's are carried to it. A mesh with no ledger still carries
  const answers = answerCarrier(base);
  Object.assign(context, omitUndefined({ answers, unanswered: base.answered?.unanswered }));
  if (base.withheld !== undefined) Object.assign(context, { withheld: base.withheld });
  if (base.purge !== undefined) Object.assign(context, { purge: base.purge });
  if (base.rejoins !== undefined) Object.assign(context, { rejoins: base.rejoins });
  // both were passed here and dropped before D46: no snapshot a mesh took was ever vouched for
  if (base.trust !== undefined) Object.assign(context, { trust: base.trust });
  if (base.certificate !== undefined) Object.assign(context, { certificate: base.certificate });
  if (base.snapshotDocs !== undefined) Object.assign(context, { snapshotDocs: base.snapshotDocs });
  if (base.issuer !== undefined) {
    const sealedKinds = base.sealedKinds ?? new Set<string>();
    const readGate = createReadGate({
      grants: base.grants,
      revoked,
      ...omitUndefined({ authority: base.authority }),
      self: base.identity.peerId,
      issuer: base.issuer,
      sealed: (partition) => sealedKinds.has(partitionKind(partition)),
    });
    Object.assign(context, { readGate });
  }
  return context;
}
