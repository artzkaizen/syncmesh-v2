import type { SuiteCase } from "@syncmesh/engine";

import { equal } from "@syncmesh/engine";
import { parsePeerId } from "@syncmesh/kernel";
import { Temporal } from "@syncmesh/temporal";
import { createIdentity, issueAnswer, verifyAnswer } from "@syncmesh/wire";

import type { OpenDriver } from "./index.js";

import { answerStore } from "../answer-store.js";
import { carriedAnswerStore } from "../carried-answers.js";
import { sqlEventStore } from "../event-store.js";
import { operationStore } from "../operation-store.js";
import { A, B, seq, event, at } from "./fixtures.js";

const C = parsePeerId("c".repeat(64)).unwrap();

/**
 * The custody ledger on every dialect (D28): a vouch replaces its holder's other lineages, a
 * proven lineage retires them before anything is signed out of it, and a proven run shorter than
 * what the holder signed under the same lineage takes back what it no longer holds. The statements differ per
 * dialect; what they leave behind must not.
 */
export function custodyCases(openDriver: OpenDriver): readonly SuiteCase[] {
  return [
    {
      name: "custody: only the configured holder's final answer releases pending writes for compaction",
      run: async () => {
        const driver = await openDriver("custody-pending");
        const log = (await sqlEventStore(driver)).unwrap();
        const store = (await answerStore(driver)).unwrap();
        const holder = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 50 + i)).unwrap();
        const pending = async (through: number) =>
          (await store.firstUnanswered(A, holder.peerId, seq(through))).unwrap();
        const answer = async (
          start: number,
          end: number,
          verdict: "accepted" | "waiting" | "refused",
          ms: number,
        ) => {
          const wire = issueAnswer(holder, {
            author: A,
            seq: seq(start),
            through: seq(end),
            verdict,
            now: at(ms),
          });
          (await store.keep(verifyAnswer(wire).unwrap())).unwrap();
        };
        (
          await log.appendBatch([
            { event: event(A, 1, 1, { local: true }) },
            { event: event(B, 1, 2) },
            ...[2, 3, 4, 5].map((n) => ({ event: event(A, n, n + 1) })),
          ])
        ).unwrap();
        equal(await pending(5), seq(2), "the first retained synced write");
        await answer(2, 3, "accepted", 10);
        await answer(4, 4, "waiting", 11);
        await answer(5, 5, "accepted", 12);
        equal(await pending(3), undefined, "the covered prefix");
        equal(await pending(5), seq(4), "waiting pins later writes");
        equal((await store.firstUnanswered(A, B, seq(5))).unwrap(), seq(2), "a different holder");
        await answer(4, 4, "refused", 13);
        equal(await pending(5), undefined, "the refusal settles the remaining write");
        await driver.close?.();
      },
    },
    {
      name: "custody: a vouch replaces the holder's other lineage, and a proven lineage retires it unsigned",
      run: async () => {
        const driver = await openDriver("custody-lineage");
        const store = (await operationStore(driver)).unwrap();
        for (const n of [1, 2])
          (
            await store.record({ id: `op-${n}`, peer: A, seq: seq(n), label: "l", atMs: n })
          ).unwrap();
        (await store.vouch(B, A, seq(2), "inc-1", 10)).unwrap();
        (await store.vouch(C, A, seq(1), "inc-9", 10)).unwrap();
        const holders = async (n: number) =>
          (await store.vouches(A, seq(n))).unwrap().map((v) => `${v.holder}/${v.incarnation}`);
        equal((await store.soleCustody()).unwrap().length, 0, "both held before");

        // B rebuilt, holding the first only: its vouch for the second goes with the old lineage
        (await store.vouch(B, A, seq(1), "inc-2", 20)).unwrap();
        equal(await holders(2), [], "the lost lineage's vouch");
        equal(await holders(1), [`${C}/inc-9`, `${B}/inc-2`], "the new lineage's vouch");

        // B proves a third lineage before it signs out of it: nothing of B's counts, C's still does
        (await store.retireLineages(B, "inc-3", A, seq(2))).unwrap();
        equal(await holders(1), [`${C}/inc-9`], "after the retirement");
        equal(
          (await store.soleCustody()).unwrap().map((op) => op.id),
          ["op-2"],
          "sole custody after the retirement",
        );
        await driver.close?.();
      },
    },
    {
      name: "custody: a holder that proves a shorter run under the same lineage keeps only that run",
      run: async () => {
        const driver = await openDriver("custody-shorter");
        const store = (await operationStore(driver)).unwrap();
        for (const n of [1, 2, 3])
          (
            await store.record({ id: `op-${n}`, peer: A, seq: seq(n), label: "l", atMs: n })
          ).unwrap();
        (await store.vouch(B, A, seq(3), "inc-1", 10)).unwrap();
        (await store.vouch(C, A, seq(3), "inc-9", 10)).unwrap();
        (await store.vouch(B, C, seq(1), "inc-1", 10)).unwrap();

        // B's log came back holding A's first only: its vouches above it go, C's and B's for C stay
        (await store.retireLineages(B, "inc-1", A, seq(1))).unwrap();
        const ofB = async (n: number) =>
          (await store.vouches(A, seq(n))).unwrap().filter((v) => v.holder === B).length;
        equal([await ofB(1), await ofB(2), await ofB(3)], [1, 0, 0], "B's vouches for A");
        equal((await store.vouches(A, seq(3))).unwrap().length, 1, "C's vouch stands");

        // holding none of A's writes, B vouches for none of them
        (await store.retireLineages(B, "inc-1", A, undefined)).unwrap();
        equal(await ofB(1), 0, "B's vouch for A's first");
        await driver.close?.();
      },
    },
    {
      name: "custody: the answers carried for other devices are kept as signed, the newest per run, and bounded",
      run: async () => {
        const driver = await openDriver("custody-carried");
        const holder = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 90 + i)).unwrap();
        const at = (ms: number) => Temporal.Instant.fromEpochMilliseconds(1_700_000_000_000 + ms);
        const signed = (n: number, ms: number, verdict: "accepted" | "refused" = "accepted") => {
          const wire = issueAnswer(holder, { author: A, seq: seq(n), verdict, now: at(ms) });
          return { wire, answer: verifyAnswer(wire).unwrap() };
        };
        const store = (await carriedAnswerStore(driver, { most: 2 })).unwrap();
        const first = signed(1, 0);
        for (const { answer, wire } of [first, signed(1, 5, "refused"), first, signed(2, 6)])
          (await store.keep(answer, wire)).unwrap();
        const read = async (from: typeof store) =>
          (await from.all())
            .unwrap()
            .map((wire) => verifyAnswer(wire).unwrap())
            .map((a) => `${String(a.seq)}:${a.verdict}`);
        equal(await read(store), ["1:refused", "2:accepted"], "the newest answer to each run");
        const third = signed(3, 9);
        (await store.keep(third.answer, third.wire)).unwrap();
        // opened again, as after a restart: what was kept is still there, the oldest gone
        const again = (await carriedAnswerStore(driver, { most: 2 })).unwrap();
        equal(await read(again), ["2:accepted", "3:accepted"], "the two newest, kept");
        await driver.close?.();
      },
    },
  ];
}
