import { afterEach, describe, expect, test } from "bun:test";

import { CAST, closeAll, here, openWorkspace } from "./fixtures.js";

/**
 * The rules, refusing things. Each refusal happens on the device that writes, before the write is
 * made, by the same rule every other device and the server judge it with. No handler checks.
 */
afterEach(closeAll);

/** What a call answered with: the tag it was refused with, or `"allowed"`. */
const verdict = async (
  call: Promise<{ readonly isErr: () => boolean; readonly error?: { readonly _tag: string } }>,
): Promise<string> => (await call).error?._tag ?? "allowed";

describe("who may do what", () => {
  test("a member may edit their own comment, and not someone else's", async () => {
    const { server, seeded, device } = await openWorkspace({ issues: 3 });
    const [ada, bo, chidi] = [await device("ada"), await device("bo"), await device("chidi")];
    const issueId = seeded.issueIds[0] ?? "";
    const posted = (await bo.api.comments.post({ ...here, issueId, body: "on it" })).unwrap();
    await server.settled();

    const { id } = posted.data;
    expect(await verdict(bo.api.comments.edit({ ...here, id, body: "tomorrow" }))).toBe("allowed");
    expect(await verdict(chidi.api.comments.edit({ ...here, id, body: "no" }))).toBe("NotAllowed");
    // an admin may remove it, which is moderation, and may not rewrite it
    expect(await verdict(ada.api.comments.edit({ ...here, id, body: "x" }))).toBe("NotAllowed");
    expect(await verdict(ada.api.comments.remove({ ...here, id }))).toBe("allowed");
  });

  test("a comment is signed by whoever posts it; the call has no field to say otherwise", async () => {
    const { seeded, device } = await openWorkspace({ issues: 3 });
    const bo = await device("bo");
    const issueId = seeded.issueIds[0] ?? "";
    (await bo.api.comments.post({ ...here, issueId, body: "mine" })).unwrap();
    const [newest] = (await bo.api.comments.forIssue({ ...here, issueId, limit: 1 })).unwrap().data;
    expect(newest?.authorId).toBe(CAST.bo.account);
  });

  test("only an admin deletes a project, and `can` says so before the button is drawn", async () => {
    const { seeded, device } = await openWorkspace({ issues: 3 });
    const [ada, bo] = [await device("ada"), await device("bo")];
    const project = { ...here, id: seeded.projectIds[0] ?? "" };
    expect((await bo.api.projects.remove.can(project)).isErr()).toBe(true);
    expect((await ada.api.projects.remove.can(project)).isOk()).toBe(true);
    // asking removed nothing
    expect((await ada.api.projects.list(here)).unwrap().data).toHaveLength(
      seeded.projectIds.length,
    );
    expect(await verdict(bo.api.projects.remove(project))).toBe("NotAllowed");
    expect(await verdict(ada.api.projects.remove(project))).toBe("allowed");
    // a member may still make one
    const teamId = seeded.teamIds["ENG"] ?? "";
    expect(await verdict(bo.api.projects.create({ ...here, teamId, name: "Bo's idea" }))).toBe(
      "allowed",
    );
  });

  test("a guest reads the workspace and writes nothing in it", async () => {
    const { seeded, device } = await openWorkspace({ issues: 6 });
    const dalia = await device("dalia");
    expect((await dalia.api.issues.list(here)).unwrap().data).toHaveLength(6);
    expect((await dalia.api.teams.list(here)).unwrap().data).toHaveLength(3);
    const teamId = seeded.teamIds["ENG"] ?? "";
    expect(await verdict(dalia.api.issues.create({ ...here, teamId, title: "an idea" }))).toBe(
      "NotAllowed",
    );
  });
});
