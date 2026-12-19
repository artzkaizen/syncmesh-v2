import * as react from "@syncmesh/react";
import { expect, test } from "bun:test";

import * as octane from "../index.js";

// the same source with `react` swapped for `octane`: a hook added to one and not the other is drift
test("exports exactly what @syncmesh/react exports", () => {
  expect(Object.keys(octane).sort()).toEqual(Object.keys(react).sort());
});
