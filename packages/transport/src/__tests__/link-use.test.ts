import type { PeerId } from "@syncmesh/kernel";

import { expect, test } from "bun:test";

import type { LinkHealth } from "../link-health.js";

import { createUse } from "../link-use.js";
import { peer } from "./fixtures.js";

test("on a network that got useless a new link has to answer before it counts", () => {
  const ada = peer(40, "acct_a").identity.peerId;
  let use: ReturnType<LinkHealth["use"]> = "unknown";
  const uses = createUse(
    new Map<
      PeerId,
      { readonly health: ReadonlyMap<{ readonly id: string }, Pick<LinkHealth, "use">> }
    >([[ada, { health: new Map([[{ id: "wifi" }, { use: () => use }]]) }]]),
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
