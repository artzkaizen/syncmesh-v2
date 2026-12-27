import { afterEach, describe, expect, test } from "bun:test";

import { closeAll, here, openWorkspace, type Device } from "./fixtures.js";

/** Two people drag cards at the same time, and then hear of each other. */
afterEach(closeAll);

const order = async (device: Device, teamId: string) =>
  (await device.api.issues.list({ ...here, teamId })).unwrap().data.map((row) => row.id);

const open = async () => {
  const { server, seeded, device } = await openWorkspace({ issues: 18 });
  const teamId = seeded.teamIds["ENG"] ?? "";
  return { server, ada: await device("ada"), bo: await device("bo"), teamId };
};

describe("manual order", () => {
  test("two concurrent drags both survive, and both devices read the same list", async () => {
    const { server, ada, bo, teamId } = await open();
    const before = await order(ada, teamId);
    expect(await order(bo, teamId)).toEqual(before);
    const [top = "", next = ""] = before;
    const last = before.at(-1) ?? "";
    const second = before.at(-2) ?? "";
    // Ada pulls the last card to the very top while Bo pulls the one above it between the first two
    const moves = await Promise.all([
      ada.api.issues.move({ ...here, id: last, previousId: null, nextId: top }),
      bo.api.issues.move({ ...here, id: second, previousId: top, nextId: next }),
    ]);
    for (const move of moves) move.unwrap();
    await server.settled();
    const merged = await order(ada, teamId);
    expect(await order(bo, teamId)).toEqual(merged);
    expect(merged[0]).toBe(last);
    expect(merged.indexOf(second)).toBe(2);
    expect(merged.toSorted()).toEqual(before.toSorted()); // nothing gained, nothing dropped
  });

  test("a drag across columns moves status and rank as one write, so no device sees it torn", async () => {
    const { server, ada, bo, teamId } = await open();
    const [card] = (await ada.api.issues.board({ ...here, teamId })).unwrap().data;
    const id = card?.id ?? "";
    (
      await ada.api.issues.move({ ...here, id, status: "started", previousId: null, nextId: null })
    ).unwrap();
    await server.settled();
    const [landed] = (await bo.api.issues.get({ ...here, id })).unwrap().data;
    expect(landed?.status).toBe("started");
    expect(landed?.startedAt).not.toBeNull();
    // the history row and the move arrived together or not at all
    const feed = (await bo.api.history.forIssue({ ...here, issueId: id })).unwrap().data;
    expect(feed.some((row) => row.kind === "status" && row.toValue === "started")).toBe(true);
  });
});
