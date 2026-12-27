import { afterEach, describe, expect, test } from "bun:test";

import { ISSUE_STATUS } from "../domain.js";
import { CAST, closeAll, here, openWorkspace } from "./fixtures.js";

/** The reads a screen calls, over the seeded workspace. */
afterEach(closeAll);

describe("the seeded workspace", () => {
  test("is substantial, and is the same workspace every run", async () => {
    const { server, seeded } = await openWorkspace();
    expect(seeded.issueIds).toHaveLength(120);
    expect(seeded.memberIds).toHaveLength(12);
    expect(seeded.projectIds).toHaveLength(6);
    expect(Object.keys(seeded.teamIds)).toEqual(["ENG", "DES", "OPS"]);
    const [summary] = (await server.api.issues.summary(here)).unwrap().data;
    expect(summary).toMatchObject({ total: 120, unnumbered: 30 });

    const again = await openWorkspace();
    const list = async (of: typeof server) => (await of.api.issues.list(here)).unwrap().data;
    expect(await list(again.server)).toEqual(await list(server));
  });

  test("answers the questions the screens ask", async () => {
    const { seeded, device } = await openWorkspace();
    const { api } = await device("ada");
    const teamId = seeded.teamIds["ENG"] ?? "";
    const board = (await api.issues.board({ ...here, teamId })).unwrap().data;
    expect(board.length).toBeGreaterThan(0);
    expect(board.every((row) => row.teamId === teamId)).toBe(true);
    expect(board.some((row) => row.status === "done" || row.status === "canceled")).toBe(false);

    const counts = (await api.issues.counts({ ...here, teamId })).unwrap().data;
    expect(counts.reduce((held, row) => held + row.total, 0)).toBe(40);
    expect(counts.every((row) => ISSUE_STATUS.some((known) => known === row.status))).toBe(true);

    // the first two of every status, so no column is starved by the ones that rank ahead of it
    const windowed = (await api.issues.list({ ...here, teamId, perStatus: 2 })).unwrap().data;
    const held = new Map<string, number>();
    for (const row of windowed) held.set(row.status, (held.get(row.status) ?? 0) + 1);
    expect([...held.values()].every((n) => n <= 2)).toBe(true);
    expect([...held.keys()].toSorted()).toEqual(counts.map((row) => row.status).toSorted());

    const assigneeId = seeded.memberIds[0] ?? "";
    const mine = (await api.issues.assigned({ ...here, assigneeId })).unwrap().data;
    expect(mine.every((row) => row.assigneeId === assigneeId)).toBe(true);
    const projectId = seeded.projectIds[0] ?? "";
    const scoped = (await api.issues.list({ ...here, projectId })).unwrap().data;
    expect(scoped.length).toBeGreaterThan(0);
    expect((await api.issues.labelTotals(here)).unwrap().data.length).toBeGreaterThan(3);
    // a row the server sent reads as accepted, which is what a badge draws nothing for
    const [row] = (await api.issues.get({ ...here, id: board[0]?.id ?? "" })).unwrap().data;
    expect(row?.sync).toEqual({ server: "accepted" });
  });

  test("a thread pages backwards, and two pages neither overlap nor skip", async () => {
    const { server, seeded, device } = await openWorkspace({ issues: 3 });
    const [bo, chidi] = [await device("bo"), await device("chidi")];
    const thread = { ...here, issueId: seeded.issueIds[0] ?? "" };
    for (const [turn, one] of [bo, chidi, bo, chidi].entries())
      (await one.api.comments.post({ ...thread, body: `turn ${String(turn)}` })).unwrap();
    await server.settled();
    const whole = (await bo.api.comments.forIssue(thread)).unwrap().data;
    const [total] = (await bo.api.comments.total(thread)).unwrap().data;
    expect(total?.total).toBe(whole.length);
    const voices = new Set(whole.map((row) => row.authorId));
    expect(voices.has(CAST.bo.account) && voices.has(CAST.chidi.account)).toBe(true);

    const first = (await bo.api.comments.forIssue({ ...thread, limit: 2 })).unwrap().data;
    const oldest = first.at(-1);
    const before = { at: oldest?.createdAt.getTime() ?? 0, id: oldest?.id ?? "" };
    const next = (await bo.api.comments.forIssue({ ...thread, before })).unwrap().data;
    expect([...first, ...next].map((row) => row.id)).toEqual(whole.map((row) => row.id));
  });

  test("who is looking at an issue is presence, and never a row", async () => {
    const { seeded, device } = await openWorkspace({ issues: 3 });
    const ada = await device("ada");
    const issueId = seeded.issueIds[0] ?? "";
    const viewing = ada.presence.viewing(here);
    viewing.set({ issueId, typing: false });
    expect(viewing.peers().map((peer) => peer.value)).toEqual([{ issueId, typing: false }]);
    viewing.clear();
    expect(viewing.peers()).toEqual([]);
  });
});
