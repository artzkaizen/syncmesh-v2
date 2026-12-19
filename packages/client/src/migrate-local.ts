import type { PeerId } from "@syncmesh/kernel";
import type { SqlDriver } from "@syncmesh/storage";
import type { LocalProtection } from "@syncmesh/wire";

import { StoreFailure } from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { blobHash, inTransaction, logTable, sqlBlobStore, sqlEpochStore } from "@syncmesh/storage";
import { bytesToHex, hexToBytes, bytesEqual } from "@syncmesh/wire";

import { draftsDdl } from "./drafts.js";

/** Copies a quiesced store to an empty destination. Keep the source and both envelopes until verification. */
export function migrateLocalRecords(options: {
  readonly source: SqlDriver;
  readonly destination: SqlDriver;
  /** Omit only for an explicitly plaintext source. */
  readonly previous?: LocalProtection;
  readonly next: LocalProtection;
  readonly drafts?: boolean;
  readonly blobs?: boolean;
  /** Issuer histories require the previous protection and a separate issuer namespace. */
  readonly issuer?: PeerId;
}) {
  const { source, destination, previous, next, issuer } = options;
  const table = (driver: SqlDriver, name: string) =>
    logTable(name, driver.dialect === "postgres" ? "attached" : driver.log);
  const mark = (n: number) => (destination.dialect === "postgres" ? "$" + n : "?");
  const values = (n: number) => Array.from({ length: n }, (_, i) => mark(i + 1)).join(",");
  const seal = (name: string, stored: Uint8Array) => {
    const plain = previous ? previous.open(name, stored) : stored;
    const body = next.seal(name, plain);
    if (!bytesEqual(next.open(name, body), plain))
      throw new TypeError("Destination verification failed");
    return body;
  };
  const copyBlob = async (src: string, hash: string, origin: string) => {
    const [row] = await source.all(
      `SELECT bytes FROM ${src} WHERE hash=${source.dialect === "postgres" ? "$1" : "?"}`,
      [String(hash)],
    );
    const stored = row?.[0];
    if (!(stored instanceof Uint8Array) || !(origin === "mine" || origin === "cached"))
      throw new TypeError("Invalid source blob");
    const name = "blob/" + hash;
    const sealed = seal(name, stored);
    if (blobHash(next.open(name, sealed)) !== hash) throw new TypeError("Blob hash mismatch");
    return sealed;
  };
  return Result.tryPromise({
    try: async () => {
      if (source === destination || !destination.transaction)
        throw new TypeError("Use a separate transactional destination");
      if (!issuer && !options.blobs && !options.drafts)
        throw new TypeError("Select records to migrate");
      if (issuer && !previous) throw new TypeError("Issuer migration requires the old key");
      if (options.drafts) await destination.run(draftsDdl);
      if (options.blobs) (await sqlBlobStore(destination, next)).unwrap();
      if (issuer) (await sqlEpochStore(destination, issuer)).unwrap();
      return inTransaction(destination, async () => {
        const counts = { drafts: 0, blobs: 0, epochs: 0 };
        const empty = async (name: string) => {
          if ((await destination.all(`SELECT 1 FROM ${name} LIMIT 1`)).length)
            throw new TypeError("Destination already contains records");
        };
        if (options.drafts) {
          await empty("syncmesh_drafts");
          for (const [key, value, expires] of await source.all(
            "SELECT key,value,expires_at FROM syncmesh_drafts",
          )) {
            const stored = previous
              ? hexToBytes(String(value)).unwrap()
              : new TextEncoder().encode(String(value));
            await destination.run(
              `INSERT INTO syncmesh_drafts(key,value,expires_at) VALUES (${values(3)})`,
              [String(key), bytesToHex(seal("draft/" + key, stored)), expires ?? null],
            );
            counts.drafts++;
          }
        }
        if (options.blobs) {
          const target = table(destination, "blobs");
          await empty(target);
          const src = table(source, "blobs");
          for (const [hash, origin] of await source.all(`SELECT hash,origin FROM ${src}`)) {
            const sealed = await copyBlob(src, String(hash), String(origin));
            await destination.run(
              `INSERT INTO ${target}(hash,bytes,origin) VALUES (${values(3)})`,
              [String(hash), sealed, String(origin)],
            );
            counts.blobs++;
          }
        }
        if (issuer) {
          const target = table(destination, "key_epochs");
          await empty(target);
          for (const [scope, epoch, stored] of await source.all(
            `SELECT scope,epoch,sealed FROM ${table(source, "key_epochs")} WHERE issuer=${source.dialect === "postgres" ? "$1" : "?"}`,
            [issuer],
          )) {
            if (!(stored instanceof Uint8Array)) throw new TypeError("Invalid history");
            const sealed = seal(`epochs/${String(scope)}/${Number(epoch)}`, stored);
            await destination.run(
              `INSERT INTO ${target}(issuer,scope,epoch,sealed) VALUES (${values(4)})`,
              [issuer, String(scope), Number(epoch), sealed],
            );
            counts.epochs++;
          }
        }
        return counts;
      });
    },
    catch: (cause) => new StoreFailure({ message: "Local record migration failed", cause }),
  });
}
