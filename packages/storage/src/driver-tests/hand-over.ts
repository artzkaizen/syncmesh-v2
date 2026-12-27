import type { StoredEvent, SuiteCase } from "@syncmesh/engine";
import type { RowKey } from "@syncmesh/kernel";

import { equal } from "@syncmesh/engine";

import type { OpenDriver } from "./index.js";

import { createWorld, edit, give, insert, orders, person, shown } from "./hand-over-world.js";

/** The people of one chain, new ones for every order, so one database serves them all. */
const people = (world: ReturnType<typeof createWorld>, order: number) => {
  const someone = (name: string, n: number) => {
    const id = person(order * 3 + n);
    const account = `${name}${order}`;
    world.admit(id, account);
    return { account, ...world.phone(id) };
  };
  return { ada: someone("ada", 1), bob: someone("bob", 2), carol: someone("carol", 3) };
};

interface Chain {
  /** The writes, in the order they were made, each named by its author's letter and its number. */
  readonly writes: readonly string[];
  readonly make: (who: ReturnType<typeof people>, key: RowKey) => Promise<readonly StoredEvent[]>;
  /** The name of who owns the row at the end, and its body. */
  readonly ends: readonly [string, string];
  /** Whether each author's own writes arrive in the order they were made. Default any order. */
  readonly ownOrder?: true;
}

/** Whether no write in `order` comes before an earlier one of the same author. */
const inOwnOrder = (order: readonly string[]): boolean =>
  order.every((name, at) =>
    order.slice(0, at).every((earlier) => earlier[0] !== name[0] || earlier < name),
  );

/**
 * A chain over every arrival order: nothing is refused, the server ends with the last write, and a
 * device that heard the same order and then what the server's log holds ends with the same row.
 */
const chainCase = (openDriver: OpenDriver, name: string, what: string, chain: Chain) => ({
  name: `hand-over: ${what}, in every arrival order`,
  run: async () => {
    const world = createWorld();
    const server = await world.server(await openDriver(name));
    const arrivals = orders(chain.writes, chain.ownOrder === true ? inOwnOrder : undefined);
    for (const [n, order] of arrivals.entries()) {
      // SAFETY: a row key is any string, and each order writes a row of its own
      const key = `n${n}` as RowKey;
      const made = await chain.make(people(world, n), key);
      const device = world.phone(person(249));
      for (const written of order) {
        const entry = made[chain.writes.indexOf(written)];
        if (entry === undefined) continue;
        await server.take(entry);
        await device.heard([entry]);
      }
      const [owner, body] = chain.ends;
      const ends = JSON.stringify([`${owner}${n}`, body]);
      equal(shown(await server.row(key)), ends, `the server after ${order.join(" ")}`);
      await device.heard(await server.all());
      equal(shown(device.row(key)), ends, `a device after ${order.join(" ")}`);
    }
    const refused = server.said.filter((one) => one.endsWith("refused"));
    equal(refused, [], "nothing was refused");
    equal(server.rooms.kept.counts().size, 0, "nothing still waits");
    await server.close();
  },
});

const editCase = (openDriver: OpenDriver): SuiteCase =>
  chainCase(openDriver, "hand-over-two", "an edit made after a transfer is taken", {
    writes: ["a1", "a2", "b1"],
    make: async ({ ada, bob }, key) => {
      const made = await ada.write(insert(key, ada.account));
      const given = await ada.write(give(key, bob.account));
      await bob.heard([made, given]);
      return [made, given, await bob.write(edit(key, "bob's"))];
    },
    ends: ["bob", "bob's"],
  });

const twiceCase = (openDriver: OpenDriver): SuiteCase =>
  chainCase(openDriver, "hand-over-twice", "two edits made after a transfer are both taken", {
    writes: ["a1", "a2", "b1", "b2"],
    make: async ({ ada, bob }, key) => {
      const made = await ada.write(insert(key, ada.account));
      const given = await ada.write(give(key, bob.account));
      await bob.heard([made, given]);
      const first = await bob.write(edit(key, "bob's"));
      return [made, given, first, await bob.write(edit(key, "bob's again"))];
    },
    ends: ["bob", "bob's again"],
  });

const chainOfThree = (openDriver: OpenDriver): SuiteCase =>
  chainCase(openDriver, "hand-over-three", "a chain of two transfers and an edit is taken", {
    writes: ["a1", "a2", "b1", "c1"],
    make: async ({ ada, bob, carol }, key) => {
      const made = await ada.write(insert(key, ada.account));
      const given = await ada.write(give(key, bob.account));
      await bob.heard([made, given]);
      const passed = await bob.write(give(key, carol.account));
      await carol.heard([made, given, passed]);
      return [made, given, passed, await carol.write(edit(key, "carol's"))];
    },
    ends: ["carol", "carol's"],
  });

const chainWithEdits = (openDriver: OpenDriver): SuiteCase =>
  chainCase(openDriver, "hand-over-edits", "an edit between two transfers is taken as well", {
    writes: ["a1", "a2", "b1", "b2", "c1"],
    make: async ({ ada, bob, carol }, key) => {
      const made = await ada.write(insert(key, ada.account));
      const given = await ada.write(give(key, bob.account));
      await bob.heard([made, given]);
      const edited = await bob.write(edit(key, "bob's"));
      const passed = await bob.write(give(key, carol.account));
      await carol.heard([made, given, edited, passed]);
      return [made, given, edited, passed, await carol.write(edit(key, "carol's"))];
    },
    ends: ["carol", "carol's"],
    // an edit that arrives after its own author's later transfer is one the rules refuse
    ownOrder: true,
  });

const ownCase = (openDriver: OpenDriver): SuiteCase =>
  chainCase(openDriver, "hand-over-own", "an edit that rests on its author's own waiting write", {
    writes: ["a1", "a2", "b1", "b2"],
    make: async ({ ada, bob }, key) => {
      const made = await ada.write(insert(key, ada.account));
      const given = await ada.write(give(key, bob.account));
      await bob.heard([made, given]);
      // Bob writes the owner's cell himself: from here on his permission rests on his own write
      const kept = await bob.write(give(key, bob.account));
      const edited = await bob.write(edit(key, "bob's"));
      const { peerId, seqNum } = kept.event;
      equal(
        (edited.event.basis ?? []).map((ref) => [ref.peerId, ref.seqNum, ref.hash === undefined]),
        [[peerId, seqNum, true]],
        "the edit names its author's own write, by its number alone",
      );
      return [made, given, kept, edited];
    },
    ends: ["bob", "bob's"],
  });

/** What a server that keeps one copy does with an edit whose permission is still on its way (D53). */
export const handOverCases = (openDriver: OpenDriver): readonly SuiteCase[] => [
  editCase(openDriver),
  twiceCase(openDriver),
  chainOfThree(openDriver),
  chainWithEdits(openDriver),
  ownCase(openDriver),
];
