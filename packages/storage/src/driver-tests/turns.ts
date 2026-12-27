import type { SuiteCase } from "@syncmesh/engine";

import { equal } from "@syncmesh/engine";
import { createIdentity, issueAnswer, verifyAnswer } from "@syncmesh/wire";

import type { SqlDriver } from "../driver.js";
import type { OpenDriver } from "./index.js";

import { answerStore } from "../answer-store.js";
import { sqlBlobHomes } from "../blob-homes.js";
import { blobHash, sqlBlobStore } from "../blob.js";
import { sqlGrantStore } from "../grant-store.js";
import { operationStore } from "../operation-store.js";
import { inTransaction } from "../sql.js";
import { A, B, seq, at } from "./fixtures.js";

const HOLDER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 70 + i)).unwrap();

const signed = (author: typeof A, n: number, verdict: "accepted" | "refused" = "accepted") => {
  const wire = issueAnswer(HOLDER, { author, seq: seq(n), verdict, now: at(10) });
  return { wire, answer: verifyAnswer(wire).unwrap() };
};

/** Long enough for a statement that does not wait for its turn to have run. */
const aWhile = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

/**
 * Runs `write` while somebody else's transaction is open on the connection, then rolls that
 * transaction back, as a rehearsal of a write always is.
 */
const besideRollback = async <T>(driver: SqlDriver, write: () => Promise<T>): Promise<T> => {
  let opened = (): void => undefined;
  let release = (): void => undefined;
  const open = new Promise<void>((resolve) => (opened = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const rehearsal = inTransaction(driver, async () => {
    opened();
    await gate;
    throw new Error("rolled back");
  });
  rehearsal.catch(() => undefined);
  await open;
  const written = write();
  await aWhile();
  release();
  await rehearsal.catch(() => undefined);
  return written;
};

/**
 * What a store writes by itself is not part of a transaction somebody else has open on the
 * connection: rolled back with it, a write that answered `ok` would be gone.
 */
export function turnCases(openDriver: OpenDriver): readonly SuiteCase[] {
  return [
    {
      name: "turns: an answer kept while a rehearsal is open outlives its rollback",
      run: async () => {
        const driver = await openDriver("turns-answers");
        const store = (await answerStore(driver)).unwrap();
        const own = signed(A, 1);
        const carried = signed(B, 1);
        const kept = await besideRollback(driver, () =>
          Promise.all([
            store.keep(own.answer),
            store.keepRefused(A, seq(2), Uint8Array.of(1, 2)),
            store.carried.keep(carried.answer, carried.wire),
          ]),
        );
        equal(
          kept.map((each) => each.isOk()),
          [true, true, true],
          "every write said it was kept",
        );
        equal((await store.get(A, seq(1))).unwrap()?.verdict, "accepted", "the answer");
        equal((await store.refused(A, seq(2))).unwrap(), Uint8Array.of(1, 2), "the refused write");
        equal((await store.carried.all()).unwrap().length, 1, "the carried answer");

        (await store.keep(signed(A, 2, "refused").answer)).unwrap();
        (await besideRollback(driver, () => store.dismiss(A, seq(2)))).unwrap();
        equal((await store.allRefused()).unwrap(), [], "the dismissal");
        await driver.close?.();
      },
    },
    {
      name: "turns: what the ledger hears of a write outlives a rehearsal's rollback",
      run: async () => {
        const driver = await openDriver("turns-ledger");
        const store = (await operationStore(driver)).unwrap();
        (await store.record({ id: "op", peer: A, seq: seq(1), label: "l", atMs: 1 })).unwrap();
        await besideRollback(driver, () =>
          Promise.all([
            store.acknowledge(B, A, seq(1), 5),
            store.refuse(B, A, seq(1), { reason: "refused", verdict: "NoGrant" }, 5),
            store.correct(A, seq(1), "row", "why"),
          ]),
        );
        equal((await store.receipts(A, seq(1))).unwrap().length, 1, "the receipt");
        equal((await store.refusals(A, seq(1))).unwrap().length, 1, "the refusal");
        equal((await store.get("op")).unwrap()?.correction?.reason, "why", "the correction");
        await driver.close?.();
      },
    },
    {
      name: "turns: a grant and a file kept while a rehearsal is open outlive its rollback",
      run: async () => {
        const driver = await openDriver("turns-kept");
        const grants = (await sqlGrantStore(driver)).unwrap();
        const blobs = (await sqlBlobStore(driver)).unwrap();
        const homes = (await sqlBlobHomes(driver)).unwrap();
        const bytes = Uint8Array.of(7, 8, 9);
        const hash = blobHash(bytes);
        await besideRollback(driver, () =>
          Promise.all([
            grants.put(A, Uint8Array.of(4)),
            blobs.put(bytes),
            homes.add(hash, undefined),
          ]),
        );
        equal((await grants.all()).unwrap(), [Uint8Array.of(4)], "the grant");
        equal((await blobs.get(hash)).unwrap(), bytes, "the only copy of the file");
        equal((await homes.of(hash)).unwrap(), [undefined], "where it may be read");
        (await besideRollback(driver, () => grants.delete(A))).unwrap();
        equal((await grants.all()).unwrap(), [], "the grant forgotten");
        await driver.close?.();
      },
    },
  ];
}
