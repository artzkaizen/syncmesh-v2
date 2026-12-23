import { afterEach, describe, expect, test } from "bun:test";

import { closeAll, here, openWorkspace, type Device } from "./fixtures.js";

/** The one column in this tracker that is not last-writer-wins, and what goes wrong without it. */
afterEach(closeAll);

const viewed = async (device: Device, id: string) =>
  (await device.api.issues.get({ ...here, id })).unwrap().data[0];

describe("view counts", () => {
  test("people who open an issue at once are all counted, rather than one of them winning", async () => {
    const { server, seeded, device } = await openWorkspace({ issues: 6 });
    const devices = [await device("ada"), await device("bo"), await device("chidi")];
    const id = seeded.issueIds[0] ?? "";
    const start = (await viewed(devices[0]!, id))?.views ?? 0;
    // six writes made before any device has heard of another's
    const views = devices
      .flatMap((each) => [each, each])
      .map((one) => one.api.issues.view({ ...here, id }));
    for (const view of await Promise.all(views)) view.unwrap();
    await server.settled();
    for (const each of devices) expect((await viewed(each, id))?.views).toBe(start + 6);
  });

  test("a view is not an edit: the counter moves and `updatedAt` does not", async () => {
    const { seeded, device } = await openWorkspace({ issues: 3 });
    const bo = await device("bo");
    const id = seeded.issueIds[0] ?? "";
    const before = await viewed(bo, id);
    (await bo.api.issues.view({ ...here, id })).unwrap();
    const after = await viewed(bo, id);
    expect(after?.views).toBe((before?.views ?? 0) + 1);
    // otherwise every issue anyone glanced at would float to the top of "recently updated"
    expect(after?.updatedAt).toEqual(before?.updatedAt ?? new Date(0));
  });

  test("reactions are rows, so two people reacting at once both keep theirs", async () => {
    const { server, seeded, device } = await openWorkspace({ issues: 3 });
    const [ada, bo] = [await device("ada"), await device("bo")];
    const about = { ...here, subject: "issue", subjectId: seeded.issueIds[1] ?? "" } as const;
    const tapped = await Promise.all(
      [ada, bo].map((each) => each.api.reactions.add({ ...about, emoji: "🚀" })),
    );
    for (const tap of tapped) tap.unwrap();
    await server.settled();
    const tally = async () => (await bo.api.reactions.tally(about)).unwrap().data;
    expect(await tally()).toEqual([{ emoji: "🚀", total: 2 }]);
    // tapping it again is the same row, because the key is who, what and which emoji
    await bo.api.reactions.add({ ...about, emoji: "🚀" });
    expect(await tally()).toEqual([{ emoji: "🚀", total: 2 }]);
  });
});
