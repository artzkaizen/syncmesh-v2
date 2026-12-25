import type { StoredEvent, SuiteCase } from "@syncmesh/engine";
import type { RowKey } from "@syncmesh/kernel";

import { equal } from "@syncmesh/engine";
import { parsePartitionKey } from "@syncmesh/kernel";

import type { OpenDriver } from "./index.js";

import { ACME, N1, N2, seq } from "./fixtures.js";
import { createWorld, edit, forged, insert, person, shown } from "./hand-over-world.js";

const GLOBEX = parsePartitionKey("org:globex").unwrap();
const [CAROL, MALLORY] = [person(3), person(4)];
const MINE = `${MALLORY.peerId.slice(0, 2)}#`;
// SAFETY: a fixture's key; naming rules are not under test
const N9 = "n9" as RowKey;

/** Everything a member of acme is told as she names one device's writes 1 to 5 in edits of her own. */
const probed = async (
  openDriver: OpenDriver,
  name: string,
  { member, elsewhere: made }: { readonly member: boolean; readonly elsewhere: boolean },
) => {
  const world = createWorld();
  world.admit(MALLORY, "mallory");
  world.admit(CAROL, "carol", "member", member ? [ACME, GLOBEX] : [GLOBEX]);
  const server = await world.server(await openDriver(name));
  const heard: string[] = [];
  /** What she is told as each thing happens, in her own room. */
  const step = async (entry: StoredEvent, where: "here" | "there" = "here") => {
    const before = server.said.length;
    const told =
      where === "here"
        ? await server.take(entry)
        : await server.rooms
            .take("org:globex", entry)
            .then(server.settled)
            .then(() => "");
    // her own answers, wherever they were said: another device's go to that device
    const hers = server.said.slice(before).filter((line) => line.startsWith(MINE));
    heard.push(where === "here" ? told : "", ...hers);
  };
  await step(forged(MALLORY, 1, 1, insert(N1, "mallory")));
  const theirs = (n: number) =>
    forged(CAROL, n, n, n === 1 ? insert(N9, "carol") : edit(N9, String(n)), { partition: GLOBEX });
  if (made) for (const n of [1, 2, 3]) await step(theirs(n), "there");
  else heard.push("", "", "");
  for (const n of [1, 2, 3, 4, 5])
    await step(
      forged(MALLORY, n + 1, 10 + n, edit(N1, `probe ${String(n)}`), {
        basis: [{ peerId: CAROL.peerId, seqNum: seq(n), hash: new Uint8Array(32) }],
      }),
    );
  // the fourth is made in the other organization while a write of hers names it
  if (made) await step(theirs(4), "there");
  else heard.push("");
  const waiting = server.rooms.kept.counts().get(String(ACME))?.events ?? 0;
  // and a write in this one, by a device that is in both, ends the wait for all before it
  if (member) await step(forged(CAROL, 9, 90, insert(N2, "carol")));
  const left = server.rooms.kept.counts().get(String(ACME))?.events ?? 0;
  const row = shown(await server.row());
  await server.close();
  return { heard, waiting, left, row };
};

/** Whether naming an event says anything of a partition its writer is not in (D53). */
export const oracleCase = (openDriver: OpenDriver): SuiteCase => ({
  name: "hand-over: naming another organization's writes tells nothing of them, and no write waits for one for ever",
  run: async () => {
    for (const member of [false, true]) {
      const which = member ? "both" : "other";
      const some = await probed(openDriver, `oracle-${which}-1`, { member, elsewhere: true });
      const none = await probed(openDriver, `oracle-${which}-0`, { member, elsewhere: false });
      equal(
        JSON.stringify(some),
        JSON.stringify(none),
        `a device in ${which}: the same whether or not it wrote there`,
      );
      equal([some.waiting, some.left], [member ? 5 : 0, 0], "and nothing is left waiting");
    }
  },
});
