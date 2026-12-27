import type { PeerId } from "@syncmesh/kernel";

import { expect, test } from "bun:test";

import type { LinkHealth } from "../link-health.js";

import { createUse } from "../link-use.js";
import { peer } from "./fixtures.js";

interface Links {
  readonly health: ReadonlyMap<{ readonly id: string }, Pick<LinkHealth, "use" | "check">>;
}

test("once one link on a network is of no use the others on it are asked, and those of another are not", () => {
  const [ada, bob] = [peer(40, "acct_a").identity.peerId, peer(80, "acct_b").identity.peerId];
  const asked: string[] = [];
  const link = (name: string) => ({
    check: () => void asked.push(name),
    use: () => "some" as const,
  });
  const uses = createUse(
    new Map<PeerId, Links>([
      [ada, { health: new Map([[{ id: "wifi" }, link("ada wifi")]]) }],
      [
        bob,
        {
          health: new Map([
            [{ id: "wifi" }, link("bob wifi")],
            [{ id: "bluetooth" }, link("bob bluetooth")],
          ]),
        },
      ],
    ]),
  );
  const bad = { lost: () => true, use: () => "none" as const };
  uses.seen("wifi", bad);
  uses.seen("wifi", bad);
  expect(asked).toEqual(["ada wifi", "bob wifi"]);
});

test("on a network that got useless a new link has to answer before it counts", () => {
  const ada = peer(40, "acct_a").identity.peerId;
  let use: ReturnType<LinkHealth["use"]> = "unknown";
  const uses = createUse(
    new Map<PeerId, Links>([
      [ada, { health: new Map([[{ id: "wifi" }, { check: () => undefined, use: () => use }]]) }],
    ]),
  );
  // on one that nothing is known against, it counts from the start
  expect(uses.none("wifi").size).toBe(0);

  use = "none";
  uses.seen("wifi", { lost: () => false, use: () => use });
  expect([...uses.none("wifi")]).toEqual([ada]);
  // that link ended, and there is another one
  use = "unknown";
  expect([...uses.none("wifi")]).toEqual([ada]);
  expect(uses.none("bluetooth").size).toBe(0);

  use = "some";
  uses.seen("wifi", { lost: () => false, use: () => use });
  expect(uses.none("wifi").size).toBe(0);
  use = "unknown";
  expect(uses.none("wifi").size).toBe(0);
});
