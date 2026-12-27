import { expect, test } from "bun:test";

import { syncNote } from "../app/sync-note.js";

test("the detail header is silent about a write that arrived, and about one it has not read", () => {
  expect(syncNote({ server: "accepted" })).toBeUndefined();
  expect(syncNote(undefined)).toBeUndefined();
});

test("a write still on this device is said, and one that was turned away says why", () => {
  expect(syncNote({ server: "not-reached" })).toMatchObject({
    label: "On this device only",
    severity: "pending",
  });
  const reason = { tag: "NotAllowed", message: "a rule of the schema refused it" };
  expect(syncNote({ server: "refused", reason })).toEqual({
    label: "Refused",
    detail: reason.message,
    severity: "critical",
  });
  expect(syncNote({ server: "corrected" })?.label).toBe("Overruled");
});
