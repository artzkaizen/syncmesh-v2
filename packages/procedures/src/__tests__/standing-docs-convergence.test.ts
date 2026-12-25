import { describe, expect, test } from "bun:test";

import { KITS, startServer, until, type Device } from "./standing-docs-fixtures.js";

/**
 * Convergence with a document column, over arrival orders (plan/api-redesign.md, 15.1 part 7).
 * Each seed plays a different order of the same kinds of step: an edit by a device that was
 * there from the start and replays everything, an edit by the server itself, a trim, a device
 * that joins by rows as they stand part of the way through and takes the edits after, a device
 * that goes out of reach, edits, falls behind the trim floor and comes back, and an edit the
 * server refuses and blanks. Every node ends with the same documents: every word that was
 * accepted and none that was refused.
 */
const DOCS = ["n1", "n2"] as const;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const STEPS = 24;

/** A small generator, so a seed names one order and a failure is run again by its number. */
const random = (seed: number) => {
  let state = seed * 0x9e3779b9;
  return (below: number): number => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39;
    state ^= state >>> 13;
    return (state >>> 0) % below;
  };
};

for (const kit of KITS)
  describe(`documents converge whatever the order (${kit.name})`, () => {
    for (const seed of SEEDS)
      test(`seed ${String(seed)}`, async () => {
        const pick = random(seed);
        const server = await startServer(kit);
        const ada = await server.join(41);
        const bob = await server.join(42);
        const away = await server.join(43);
        const demoted = await server.join(44);
        const joined: Device<unknown>[] = [];
        for (const id of DOCS) (await ada.create(id)).unwrap();
        for (const id of DOCS)
          for (const each of [server, bob, away, demoted])
            expect(await until(async () => each.holds(id))).toBe(true);

        const accepted = new Map<string, string[]>(DOCS.map((id) => [id, []]));
        let word = 0;
        let reachable = true;
        let refused = false;
        const edit = async (node: Pick<Device<unknown>, "write">, keep = true) => {
          const id = DOCS[pick(DOCS.length)] ?? "n1";
          word += 1;
          const said = `${keep ? "w" : "refused"}${String(word).padStart(3, "0")}`;
          (await node.write(id, said)).unwrap();
          if (keep) accepted.get(id)?.push(said);
        };
        const back = async () => {
          if (!reachable) await away.online();
          reachable = true;
        };
        const steps = [
          () => edit(ada),
          () => edit(bob),
          () => edit(server),
          // in reach or out of it: out of reach these are edits of its own the server has not seen
          () => edit(away),
          () => server.trim(),
          async () => {
            if (reachable) await away.offline();
            reachable = false;
          },
          // its own snapshot, over edits the server may not have: the checkpoint it is sent is joined with it
          async () => {
            for (const id of DOCS) await away.mesh.docs?.materialise(server.address(id));
          },
          back,
          async () => {
            if (joined.length < 2) joined.push(await server.join(50 + joined.length));
          },
          async () => {
            if (refused) return;
            refused = true;
            await demoted.offline();
            server.access(demoted.identity, "viewer");
            await edit(demoted, false);
            await demoted.online();
          },
        ];
        for (let n = 0; n < STEPS; n += 1) await steps[pick(steps.length)]?.();
        await back();

        const nodes = [server, ada, bob, away, demoted, ...joined];
        for (const id of DOCS) {
          const all = [...(accepted.get(id) ?? [])].sort();
          for (const node of nodes)
            await until(async () => (await node.words(id))?.join() === all.join(), 8000);
          for (const node of nodes) expect(await node.words(id)).toEqual(all);
        }
        for (const node of [ada, bob, away, demoted, ...joined]) await node.mesh.stop();
        await server.stop();
      }, 60_000);
  });
