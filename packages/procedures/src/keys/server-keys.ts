import type { Trust } from "@syncmesh/client";
import type { Logger, RetiredAuthority } from "@syncmesh/engine";
import type { PeerId } from "@syncmesh/kernel";
import type { IssuedAccess, SqlDriver } from "@syncmesh/storage";
import type { Identity, SignedRecord } from "@syncmesh/wire";

import { parsePeerId, parseSeqNum } from "@syncmesh/kernel";
import { lastWrite, openIssuedAccess, sqlGrantStore } from "@syncmesh/storage";
import { Temporal } from "@syncmesh/temporal";
import {
  bytesToHex,
  createIdentity,
  hexToBytes,
  isKeyRecord,
  joinGrant,
  parseGrant,
  randomBytes,
  readGrantOrigin,
  sha256,
  signServerKey,
  splitGrant,
  verify,
} from "@syncmesh/wire";

import type { ServerSecret } from "./secret.js";

import { fromBase64, toBase64 } from "../bytes.js";
import { openMemory } from "../install-memory.js";
import { expectKey } from "./detach.js";

/** Where a server keeps which key it writes with, beside its own data. */
const KEPT = "server.keys";
/** What `syncmesh restored` leaves for the next start. */
const RESTORED = "server.restored";

/** Notes for the next start that this database went back to a backup of a time. */
export const declareRestored = async (
  driver: SqlDriver,
  backup: Temporal.Instant,
): Promise<void> => {
  (await openMemory(driver).keep(RESTORED, backup.toString())).unwrap();
};

/** Which keys this server has had, as its database keeps it. No private half is in it. */
interface KeptKeys {
  readonly signing: PeerId;
  readonly server: PeerId;
  /** What the server's own key is made from beside the secret; absent while the two are one key. */
  readonly nonce?: string;
  readonly n: number;
  readonly retired: readonly { readonly peer: PeerId; readonly through?: number }[];
  readonly earlier: readonly { readonly key: PeerId; readonly until: number }[];
  /** The signing key's word for the server's key, as it is handed to devices. */
  readonly record?: readonly [core: string, sig: string];
  readonly restored?: number;
}

/** What a server signs with and what it asks devices to believe. */
export interface ServerKeys {
  /** The key the server writes with. */
  readonly identity: Identity;
  readonly trust: Trust;
  /** What a device is told when it first asks; nothing for a server that has only ever had one key. */
  readonly told: ToldKeys | undefined;
  /** The key that signed access until now was stolen, since when, and has just been replaced. */
  readonly stolen?: ServerSecret["stolen"];
  /** The database went back to a backup of this time, and this is the first start since. */
  readonly restored?: Temporal.Instant | undefined;
  /** Every access the server signs is noted, so one it never signed can be told. */
  readonly issued: IssuedAccess;
  /** The partitions the server's own node held under the key before this one. */
  readonly served: readonly string[];
}

/** The server's keys as an answer carries them. */
export interface ToldKeys {
  readonly recovery?: PeerId | undefined;
  readonly signing: PeerId;
  readonly records: readonly SignedRecord[];
}

const last = (through: number | undefined): RetiredAuthority["through"] =>
  parseSeqNum(through ?? Number.MAX_SAFE_INTEGER).unwrap();

/**
 * The key a server writes with, made from its signing key and what its database keeps beside it:
 * neither one alone gives it. A signature is always the same for the same bytes, and no other use
 * of the key signs these.
 */
const derive = (signing: Identity, nonce: string): Identity =>
  createIdentity(
    sha256(signing.sign(new TextEncoder().encode(`syncmesh/server-key/${nonce}`))),
  ).unwrap();

/**
 * Signs again, under the new key, every access the old one signed: what each says, and since
 * when, is unchanged. After a theft only what this server noted it signed is; the rest goes.
 */
async function signAgain(
  driver: SqlDriver,
  old: { readonly signing: PeerId; readonly server: PeerId },
  signing: Identity,
  issued: IssuedAccess | undefined,
  log: Logger,
): Promise<readonly string[]> {
  const served = new Set<string>();
  const store = (await sqlGrantStore(driver)).unwrap();
  let dropped = 0;
  for (const wire of (await store.all()).unwrap()) {
    const records: SignedRecord[] = [];
    for (const record of splitGrant(wire).unwrapOr([])) {
      if (isKeyRecord(record)) continue;
      const theirs = verify(record.core, record.sig, hexToBytes(old.signing).unwrap());
      if (!theirs || (issued !== undefined && !(await issued.has(record.core)))) dropped += 1;
      else records.push({ core: record.core, sig: signing.sign(record.core) });
    }
    (await store.drop(wire)).unwrap();
    const [first] = records;
    if (first === undefined) continue;
    const again = joinGrant(records);
    const device = readGrantOrigin(again).unwrapOr(undefined)?.device;
    if (device === undefined) continue;
    (await store.put(device, again)).unwrap();
    if (device === old.server)
      for (const partition of parseGrant(again, signing.peerId)
        .map((grant) => grant.partitions)
        .unwrapOr([]))
        served.add(partition);
  }
  if (dropped > 0)
    log.warn("auth.key", `${dropped} records of access this server did not sign were left behind`);
  return [...served];
}

/* oxlint-disable anti-slop/no-runtime-typeof -- what this server itself kept, read back */
const readKept = (text: string | undefined): KeptKeys | undefined => {
  if (text === undefined || text === "") return undefined;
  // SAFETY: only `keepKeys` below writes this value, in this form
  const kept = JSON.parse(text) as KeptKeys;
  return parsePeerId(kept.signing).isOk() && parsePeerId(kept.server).isOk() ? kept : undefined;
};
/* oxlint-enable anti-slop/no-runtime-typeof */

const DAYS = 24 * 60 * 60 * 1000;

/** A secret without its seed: a development key, which its database keeps, has none to hand over. */
type AskedSecret = Omit<ServerSecret, "seed">;

/** What changes at this start, beside the secret: whose word it was, and when the backup is from. */
interface Change {
  readonly secret: AskedSecret;
  readonly now: Temporal.Instant;
  readonly restored: Temporal.Instant | undefined;
}

/** The keys a server had, and the ones it has from this start on. */
const nextKeys = async (
  driver: SqlDriver,
  held: KeptKeys,
  { secret, now, restored }: Change,
): Promise<{ readonly kept: KeptKeys; readonly identity: Identity }> => {
  const { signing, stolen } = secret;
  const replaced = held.signing !== signing.peerId;
  // a restored server cannot tell what it wrote after the backup, so that key ends nowhere it can say
  const through = restored === undefined ? await lastWrite(driver, held.server) : undefined;
  const nonce = restored === undefined ? undefined : bytesToHex(randomBytes(16));
  const identity = nonce === undefined ? signing : derive(signing, nonce);
  const n = held.n + 1;
  const retired = [
    { peer: held.server, ...(through !== undefined && { through }) },
    ...held.retired,
  ];
  const record = signServerKey(signing, {
    n,
    key: identity.peerId,
    at: now,
    retired: retired.map(({ peer, through: at }) =>
      at === undefined ? { peer } : { peer, through: last(at) },
    ),
    restored,
  });
  const until = now.epochMilliseconds + 7 * DAYS;
  return {
    identity,
    kept: {
      signing: signing.peerId,
      server: identity.peerId,
      ...(nonce !== undefined && { nonce }),
      n,
      retired,
      earlier: [
        ...(replaced && stolen === undefined ? [{ key: held.signing, until }] : []),
        ...held.earlier.filter((each) => each.until > now.epochMilliseconds),
      ],
      record: [toBase64(record.core), toBase64(record.sig)],
      ...(restored !== undefined && { restored: restored.epochMilliseconds }),
    },
  };
};

/** Everything that says which keys the server has: each replacement of its secret, and its own last word. */
const heldRecords = (
  secret: Pick<ServerSecret, "records">,
  { record }: Pick<KeptKeys, "record">,
): readonly SignedRecord[] => [
  ...secret.records,
  ...(record === undefined ? [] : [{ core: fromBase64(record[0]), sig: fromBase64(record[1]) }]),
];

/** What the server's own node believes, and what it hands on with every access. */
const keptTrust = (
  kept: KeptKeys,
  held: {
    readonly signing: Identity;
    readonly identity: Identity;
    readonly records: readonly SignedRecord[];
  },
): Trust => ({
  issuer: held.signing.peerId,
  issuerKey: held.signing,
  authority: held.identity.peerId,
  retired: kept.retired.map(({ peer, through }) => ({ peer, through: last(through) })),
  earlier: kept.earlier.map(({ key, until }) => ({
    key,
    until: Temporal.Instant.fromEpochMilliseconds(until),
  })),
  ...(held.records.length > 0 && { keys: () => held.records }),
});

/** When the backup is from, where an operator said this database went back to one. */
const readRestored = (asked: string | undefined): Temporal.Instant | undefined =>
  asked === undefined || asked === "" ? undefined : Temporal.Instant.from(asked);

/**
 * Settles which keys a server starts with. The first start notes the ones it has. One whose
 * secret was replaced, or whose database went back to a backup, writes under a new key from then
 * on, says so in a record its signing key signs, and signs every access it had signed again.
 */
export async function settleServerKeys(given: {
  readonly secret: AskedSecret;
  readonly driver: SqlDriver;
  readonly now: () => Temporal.Instant;
  readonly log: Logger;
}): Promise<ServerKeys> {
  const { secret, driver, log } = given;
  const { signing, stolen } = secret;
  const memory = openMemory(driver);
  const issued = await openIssuedAccess(driver);
  const now = given.now();
  await expectKey(memory, signing);
  const read = readKept((await memory.read(KEPT)).unwrap());
  const restored = readRestored((await memory.read(RESTORED)).unwrap());
  let kept: KeptKeys = read ?? {
    signing: signing.peerId,
    server: signing.peerId,
    n: 0,
    retired: [],
    earlier: [],
  };
  let served: readonly string[] = [];
  const replaced = kept.signing !== signing.peerId;
  if (replaced || restored !== undefined) {
    const next = await nextKeys(driver, kept, { secret, now, restored });
    const before = { signing: kept.signing, server: kept.server };
    served = await signAgain(
      driver,
      before,
      signing,
      replaced && stolen !== undefined ? issued : undefined,
      log,
    );
    kept = next.kept;
    log.warn(
      "auth.key",
      replaced
        ? "this server signs with a new key: what the one before it signed has been signed again"
        : "this server's database went back to a backup: it writes under a new key from now on",
    );
  }
  (await memory.keep(KEPT, JSON.stringify(kept))).unwrap();
  if (restored !== undefined) (await memory.keep(RESTORED, "")).unwrap();
  const identity = kept.nonce === undefined ? signing : derive(signing, kept.nonce);
  const records = heldRecords(secret, kept);
  const plain = secret.recovery === undefined && records.length === 0;
  return {
    identity,
    issued,
    served,
    stolen: replaced ? stolen : undefined,
    restored,
    told: plain ? undefined : { recovery: secret.recovery, signing: signing.peerId, records },
    trust: keptTrust(kept, { signing, identity, records }),
  };
}
