import { afterEach, expect, test } from "bun:test";

import { PER_STATUS, issuesCall } from "../app/issues-call.js";
import { NO_FILTERS } from "../app/view.js";
import { closeAll, openWorkspace } from "./fixtures.js";

/** The screen's one read of the issues: what the text box and the filters choose between them. */
afterEach(closeAll);

test("searching and then clearing gets back exactly the list that was there before", async () => {
  const { device } = await openWorkspace();
  const { api, active } = await device("ada");
  active.set({ workspaceId: "acme" });
  const read = async (text: string) =>
    (await issuesCall(api, { ...NO_FILTERS, text }, PER_STATUS)).unwrap().data;
  const listed = await read("");
  expect(listed.length).toBeGreaterThan(0);
  const hits = await read("relay");
  expect(hits.length).toBeGreaterThan(0);
  expect(hits).not.toEqual(listed);
  // whitespace included, because that is what a half-deleted box holds
  expect(await read("  ")).toEqual(listed);
});

test("the filters travel with the list", async () => {
  const { seeded, device } = await openWorkspace();
  const { api, active } = await device("ada");
  active.set({ workspaceId: "acme" });
  const teamId = seeded.teamIds["ENG"] ?? "";
  const rows = (await issuesCall(api, { ...NO_FILTERS, teamId }, PER_STATUS)).unwrap().data;
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((row) => row.teamId === teamId)).toBe(true);
});
