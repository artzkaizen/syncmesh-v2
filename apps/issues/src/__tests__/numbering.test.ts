import { afterEach, expect, test } from "bun:test";

import { numberIssues } from "../server/numbering.js";
import { closeAll, here, openWorkspace } from "./fixtures.js";

/** `ENG-42`: the one thing in this tracker a device cannot do for itself. */
afterEach(closeAll);

test("an issue is filed with no number, and the server gives it the next one of its team", async () => {
  const { server, seeded, device } = await openWorkspace({ issues: 3 });
  const [ada, bo] = [await device("ada"), await device("bo")];
  const teamId = seeded.teamIds["ENG"] ?? "";
  const file = async (title: string) =>
    (await bo.api.issues.create({ ...here, teamId, title })).unwrap().data.id;
  const id = await file("the board tears on a slow change");
  const numberAt = async (one: typeof bo, of: string) =>
    (await one.api.issues.get({ ...here, id: of })).unwrap().data[0]?.number;
  // filed and usable with no number: the tracker does not wait to be given one
  expect(await numberAt(bo, id)).toBeNull();

  numberIssues(server);
  const filed = [await file("one"), await file("two")];
  await until(async () => Number.isInteger(await numberAt(ada, filed[1] ?? "")));
  // the seed used 1; the issue filed before anybody watched is left for whoever asks
  expect(await Promise.all(filed.map((each) => numberAt(ada, each)))).toEqual([2, 3]);
  const [line] = (await ada.api.history.forIssue({ ...here, issueId: filed[0] ?? "" }))
    .unwrap()
    .data.filter((row) => row.kind === "numbered");
  expect(line).toMatchObject({ toValue: "2", actorId: "server" });
});

test("only the server gives one: a member's device refuses to, and so does an admin's", async () => {
  const { server, seeded, device } = await openWorkspace({ issues: 4 });
  // the fourth seeded issue has none yet
  const issue = { ...here, id: seeded.issueIds[3] ?? "" };
  for (const who of ["bo", "ada"] as const) {
    const refused = await (await device(who)).api.issues.number(issue);
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
  }
  (await server.api.issues.number(issue)).unwrap();
  // asked again it keeps the one it has, and no number is used up
  await server.api.issues.number(issue);
  expect((await server.api.issues.get(issue)).unwrap().data[0]?.number).toBe(2);
});

const until = async (holds: () => Promise<boolean>): Promise<void> => {
  for (let tried = 0; tried < 400 && !(await holds()); tried += 1) await Bun.sleep(10);
};
