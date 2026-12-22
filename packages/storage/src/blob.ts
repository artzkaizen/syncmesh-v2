import type { Brand, PartitionKey } from "@syncmesh/kernel";

import { sha256 } from "@noble/hashes/sha2.js";
import { Result, TaggedError } from "@syncmesh/result";
import { bytesToHex, type LocalProtection } from "@syncmesh/wire";

import type { SqlDriver } from "./driver.js";

import { driverDialect, logTable, namespaceDdl, logPlacement } from "./dialect.js";
import { attempt, turnTakingDriver } from "./sql.js";

/**
 * Bytes that do not belong in a log (D18): a photo in the event log blocks convergence for
 * everything behind it and replicates to every peer forever. So a row carries the sha-256 and
 * the bytes travel on their own channel, content-addressed — the hash *is* the identity, which
 * makes a put idempotent, a re-upload after a loss free, and two rows referencing one photo
 * reference one set of bytes.
 */

/** A blob's identity: the lowercase hex sha-256 of its bytes, and nothing else about it. */
export type BlobHash = Brand<string, "BlobHash">;

/** The bytes do not hash to the name they arrived under — junk trying to squat a hash. */
export class BlobCorrupt extends TaggedError("BlobCorrupt")<{
  hash: string;
  message: string;
}> {}

/** Nobody reachable holds these bytes. Recoverable: any peer that still has them can put them back. */
export class BlobNotFound extends TaggedError("BlobNotFound")<{
  hash: string;
  message: string;
}> {}

/** The fetch outlived its deadline; the reference is still good, the route was not. */
export class BlobTimeout extends TaggedError("BlobTimeout")<{ hash: string; message: string }> {}

export type BlobError = BlobCorrupt | BlobNotFound | BlobTimeout;

/**
 * A put the far end would not keep: the partition it was billed to already holds `used` bytes of
 * a `limit` it may not pass. Nothing was stored, so the bytes are still only the author's — an
 * app tells the person their upload did not fit, or frees room and puts again (D18).
 *
 * `partition` is absent for a put that named none; those share one budget of their own.
 */
export class BlobQuotaExceeded extends TaggedError("BlobQuotaExceeded")<{
  hash: string;
  partition: PartitionKey | undefined;
  limit: number;
  used: number;
  message: string;
}> {}

/**
 * A put a grant-gated room would not keep (D44): this device's grant does not name the partition
 * the bytes were billed to. Nothing was stored there, so the bytes are still only the author's.
 */
export class BlobNotGranted extends TaggedError("BlobNotGranted")<{
  hash: string;
  partition: PartitionKey;
  message: string;
}> {}

/** A blob name as the wire spells it: 64 lowercase hex digits, the length of a sha-256. */
export const BLOB_HASH_HEX = /^[0-9a-f]{64}$/;

/**
 * Whether a value is spelled like a blob name. Spelling is all it checks — a row cell that reads
 * this way may name bytes nobody ever put, which is why a reference is only ever a reason to
 * keep, never a reason to fetch.
 */
export const isBlobHash = (value: string): value is BlobHash => BLOB_HASH_HEX.test(value);

/**
 * Every blob name a value spells, however deep: a cell holds JSON, an opaque change whatever CBOR
 * read. A reference is defined by spelling alone ({@link isBlobHash}), so this is what both a
 * relay keeping blobs and a device purging them read a row with. Walked with a stack rather than
 * recursion, because the depth is the sender's choice.
 */
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof -- a reference is defined over whatever a cell holds, an opaque change's CBOR included, which no schema here describes: the walk reads spelling, never meaning, and `isBlobHash` is the parse it hands each string to */
export function* blobNamesIn(value: unknown): Generator<BlobHash> {
  const stack = [value];
  while (stack.length > 0) {
    const next = stack.pop();
    if (typeof next === "string") {
      if (isBlobHash(next)) yield next;
    } else if (Array.isArray(next) || next instanceof Map)
      for (const item of next.values()) stack.push(item);
    else if (typeof next === "object" && next !== null && !(next instanceof Uint8Array))
      for (const item of Object.values(next)) stack.push(item);
  }
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

/** The sha-256 of the bytes, in the wire's lowercase hex — the blob's whole identity. */
export const blobHash = (bytes: Uint8Array): BlobHash =>
  // SAFETY: bytesToHex emits lowercase hex, which is exactly the BlobHash invariant
  bytesToHex(sha256(bytes)) as BlobHash;

/**
 * The bytes back, only if they are the ones the hash names. A reference is a **proof** of
 * content, not a promise about whoever served it, so this runs on every fetch and every put —
 * a relay that skipped it would let anyone poison any hash.
 */
export const verifyBlob = (hash: BlobHash, bytes: Uint8Array): Result<Uint8Array, BlobCorrupt> =>
  blobHash(bytes) === hash
    ? Result.ok(bytes)
    : Result.err(
        new BlobCorrupt({
          hash: String(hash),
          message: "the bytes are not the ones this hash names",
        }),
      );

/** Where bytes live at one hop — a relay's durable home, or a device's evictable cache (D18). */
export interface BlobStore {
  /**
   * Stores the bytes under their own hash and returns it; storing twice is storing once.
   *
   * **This device made these**, which is what makes them irreplaceable: nobody else has them yet,
   * so evicting them loses them and a backup that skips them is not a backup. See {@link origin}.
   */
  readonly put: (bytes: Uint8Array) => Promise<Result<BlobHash, BlobError>>;
  /**
   * Stores bytes that arrived under a name, verifying **before** storing so junk cannot squat it.
   *
   * **These came from somewhere**, so they are a cache: whoever sent them still has them, and
   * dropping them costs a fetch rather than the bytes.
   */
  readonly putAt: (hash: BlobHash, bytes: Uint8Array) => Promise<Result<void, BlobError>>;
  readonly get: (hash: BlobHash) => Promise<Result<Uint8Array, BlobError>>;
  readonly has: (hash: BlobHash) => Promise<boolean>;
  /** Forgets these bytes here; a store that is a cache may do this whenever it likes. */
  readonly delete: (hash: BlobHash) => Promise<void>;
  /**
   * Where these bytes came from, which is the whole of what may be dropped and what may not.
   *
   * `undefined` for bytes this store does not hold. Bytes stored by `put` stay `mine` when the
   * same bytes arrive again through `putAt`. A store with no record of origin must answer `mine`,
   * the safe direction: it never licenses an eviction.
   */
  readonly origin: (hash: BlobHash) => Promise<BlobOrigin | undefined>;
  /**
   * Every hash this device is the only holder of — what a backup must include, and what an
   * eviction sweep must leave alone (RFC-0022).
   *
   * The complement is the cache: bytes that arrived under a name, which whoever sent them still
   * has. Moving blobs out of the log relocates the backup obligation rather than removing it,
   * and this is the list that says which half of them it is.
   */
  readonly irreplaceable: () => Promise<readonly BlobHash[]>;
}

/**
 * Whether these bytes exist anywhere else.
 *
 * `mine` is a local creation that has not been handed to anyone: the only copy. `cached` arrived
 * under its name from a peer that still holds it, so it can be fetched again and is free to drop
 * under pressure. The distinction is not a policy — it is which method stored them.
 */
export type BlobOrigin = "mine" | "cached";

const missing = (hash: BlobHash) =>
  Result.err(new BlobNotFound({ hash: String(hash), message: "no bytes here under that hash" }));

/** A store that lives as long as the process: a device's cache, and what tests run against. */
export function memoryBlobStore(): BlobStore {
  const held = new Map<string, Uint8Array>();
  // the hashes `put` stored; an echo through `putAt` does not demote one, as in `sqlBlobStore`
  const mine = new Set<string>();
  return {
    put: (bytes) => {
      const hash = blobHash(bytes);
      held.set(hash, Uint8Array.from(bytes));
      mine.add(hash);
      return Promise.resolve(Result.ok(hash));
    },
    putAt: (hash, bytes) =>
      Promise.resolve(
        verifyBlob(hash, bytes).map(() => void held.set(hash, Uint8Array.from(bytes))),
      ),
    get: (hash) => {
      const bytes = held.get(hash);
      return Promise.resolve(bytes === undefined ? missing(hash) : verifyBlob(hash, bytes));
    },
    has: (hash) => Promise.resolve(held.has(hash)),
    delete: (hash) => {
      held.delete(hash);
      mine.delete(hash);
      return Promise.resolve();
    },
    origin: (hash) =>
      Promise.resolve(held.has(hash) ? (mine.has(hash) ? "mine" : "cached") : undefined),
    irreplaceable: () =>
      // SAFETY: the keys are the hashes `put` stored them under
      Promise.resolve([...mine] as BlobHash[]),
  };
}

/**
 * Bytes in the database the rest of the mesh already uses — a relay's durable home, or a device
 * that wants its photos back after a restart. The table is the mesh's own, not the app's.
 */
export function sqlBlobStore(
  driver: SqlDriver,
  protection?: LocalProtection,
): Promise<Result<BlobStore, BlobError>> {
  const { placeholder: p, name: dialect } = driverDialect(driver);
  const TABLE = logTable("blobs", logPlacement(driver));
  const bytes = driver.dialect === "postgres" ? "BYTEA" : "BLOB";
  // a put is idempotent because the name is the content: the second one has nothing to change
  const insert =
    driver.dialect === "postgres"
      ? `INSERT INTO ${TABLE} (hash, bytes, origin) VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING`
      : `INSERT OR IGNORE INTO ${TABLE} (hash, bytes, origin) VALUES (?, ?, ?)`;
  const own = turnTakingDriver(driver);
  /**
   * A blob this device made, arriving again from a peer, stays `mine`.
   *
   * The insert above ignores the conflict, so the row keeps whatever origin it had — which is the
   * direction that matters. Demoting it to `cached` on an echo of our own bytes would license an
   * eviction of the only copy, and the peer that sent it may have got it from us.
   */
  const written = async (
    hash: BlobHash,
    raw: Uint8Array,
    origin: BlobOrigin,
  ): Promise<Result<void, BlobError>> => {
    const verified = verifyBlob(hash, raw);
    if (verified.isErr()) return Result.err<void, BlobError>(verified.error);
    const done = await attempt("blob put failed", () =>
      own.run(insert, [
        String(hash),
        protection ? protection.seal("blob/" + hash, raw) : raw,
        origin,
      ]),
    );
    if (done.isOk() && protection) {
      const held = await store.get(hash);
      if (held.isErr()) return Result.err(held.error);
    }
    return done.mapError<BlobError>(
      (failure) => new BlobNotFound({ hash: String(hash), message: failure.message }),
    );
  };

  const store: BlobStore = {
    put: async (raw) => {
      const hash = blobHash(raw);
      return (await written(hash, raw, "mine")).map(() => hash);
    },
    putAt: (hash, raw) => written(hash, raw, "cached"),
    get: async (hash) => {
      const rows = await own.all(`SELECT bytes FROM ${TABLE} WHERE hash = ${p(1)}`, [String(hash)]);
      const cell = rows[0]?.[0];
      if (!(cell instanceof Uint8Array)) return missing(hash);
      return Result.try({
        try: () => (protection ? protection.open("blob/" + hash, cell) : cell),
        catch: () => new BlobCorrupt({ hash, message: "Cannot open protected blob" }),
      }).andThen((raw) => verifyBlob(hash, raw));
    },
    has: async (hash) =>
      protection
        ? (await store.get(hash)).isOk()
        : (await own.all(`SELECT 1 FROM ${TABLE} WHERE hash = ${p(1)}`, [String(hash)])).length > 0,
    delete: async (hash) => {
      await own.run(`DELETE FROM ${TABLE} WHERE hash = ${p(1)}`, [String(hash)]);
    },
    origin: async (hash) => {
      const rows = await own.all(`SELECT origin FROM ${TABLE} WHERE hash = ${p(1)}`, [
        String(hash),
      ]);
      // SAFETY: the column is written only by `written` above, from `BlobOrigin`
      return rows[0]?.[0] === undefined ? undefined : (String(rows[0][0]) as BlobOrigin);
    },
    irreplaceable: async () => {
      const rows = await own.all(`SELECT hash FROM ${TABLE} WHERE origin = ${p(1)}`, ["mine"]);
      // SAFETY: the column is this store's own hash column, written from `BlobHash`
      return rows.map((row) => String(row[0]) as BlobHash);
    },
  };
  // the namespace first: this store is opened on its own by callers that never opened a log
  const ddl = [
    ...namespaceDdl(dialect),
    `CREATE TABLE IF NOT EXISTS ${TABLE} (hash TEXT PRIMARY KEY, bytes ${bytes} NOT NULL, origin TEXT NOT NULL)`,
  ];
  return (async () => {
    for (const sql of ddl) await driver.run(sql);
    return Result.ok<BlobStore, BlobError>(store);
  })();
}
