import type { SuiteCase } from "@syncmesh/engine";

import { equal } from "@syncmesh/engine";
import { parsePeerId } from "@syncmesh/kernel";
import { verifyAnswer } from "@syncmesh/wire";

import type { OpenDriver } from "./index.js";
import type { openServer as OpenServer } from "./one-copy.js";

import { openCarrierLog } from "../carrier-log.js";
import { A, ACME, entry, seq } from "./fixtures.js";

const CARRIER = parsePeerId("c".repeat(64)).unwrap();
const OTHER = parsePeerId("d".repeat(64)).unwrap();

/**
 * Who carried which write to a one-copy server, on every dialect (plan/api-redesign.md, 15.0
 * part 3): kept in the database, so the server tells a carrier the answers it is owed after
 * either of them has started again.
 */
export const carrierCases = (
  openDriver: OpenDriver,
  openServer: typeof OpenServer,
): readonly SuiteCase[] => [
  {
    name: "one copy: the seat that brought another author's write is owed its answer until the author is told, across a restart",
    run: async () => {
      const driver = await openDriver("one-copy-carriers");
      const first = await openServer(driver);
      const acme = first.rooms.open(String(ACME));
      const brought = { seat: CARRIER, partitions: [ACME] };
      for (const n of [1, 2])
        (await acme.append(entry(A, n, n * 10, { partition: ACME }), brought)).unwrap();
      // the author's own write, brought by itself, is nobody's to carry
      (await acme.append(entry(A, 3, 30, { partition: ACME }), { seat: A })).unwrap();
      first.rooms.close();

      // the server starts again: what it owes is read from its database, and derived from its log
      const again = await openServer(first.stores.driver);
      const shared = again.rooms.open(String(ACME)).shared;
      const said = async (carrier: typeof CARRIER) =>
        ((await shared?.owed?.(carrier)) ?? [])
          .map((answer) => verifyAnswer(answer.wire).unwrap())
          .map((a) => `${String(a.seq)}-${String(a.through)}:${a.verdict}`);
      equal(await said(CARRIER), ["1-2:accepted"], "one answer for the run it carried");
      equal(await said(OTHER), [], "a seat that brought nothing is owed nothing");
      // the author is told the first itself: only the second is still owed to the carrier
      shared?.told?.(A, seq(1), seq(1));
      const carriers = (await openCarrierLog(first.stores.driver)).unwrap();
      equal(
        (await carriers.owed(CARRIER)).unwrap().map(([, at]) => Number(at)),
        [2],
        "owed",
      );
      equal(await said(CARRIER), ["2-2:accepted"], "the answer still owed");
      again.rooms.close();
      await driver.close?.();
    },
  },
];
