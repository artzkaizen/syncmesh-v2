import { afterEach, describe, expect, test } from "bun:test";

import { closeAll, here, openWorkspace, type Device } from "./fixtures.js";

/**
 * Finding an issue by what a person has in front of them: `ENG-42`, out of a commit message. A
 * search that falls back to a text match returns something plausible, which is why this is tested.
 */
afterEach(closeAll);

const found = async (device: Device, text: string) =>
  (await device.api.issues.search({ ...here, text })).unwrap().data;

describe("searching for an issue", () => {
  test("finds one by its number, however the identifier was typed", async () => {
    const { device } = await openWorkspace();
    const ada = await device("ada");
    for (const typed of ["12", "#12", "ENG-12", "eng 12"])
      expect((await found(ada, typed))[0]?.number).toBe(12);
  });

  test("an exact number beats a title that merely contains the digits", async () => {
    const { seeded, device } = await openWorkspace();
    const ada = await device("ada");
    const teamId = seeded.teamIds["ENG"] ?? "";
    (await ada.api.issues.create({ ...here, teamId, title: "Set the wait to 7 seconds" })).unwrap();
    expect((await found(ada, "7"))[0]?.number).toBe(7);
  });

  test("still searches text when there is no number in what was typed", async () => {
    const { device } = await openWorkspace();
    const hits = await found(await device("ada"), "relay");
    expect(hits.length).toBeGreaterThan(0);
    for (const row of hits)
      expect(`${row.title} ${row.description}`.toLowerCase()).toContain("relay");
    // a term with a LIKE wildcard in it is a term, not a pattern
    expect(await found(await device("bo"), "%")).toEqual([]);
  });
});
