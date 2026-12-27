import type { Mesh } from "@syncmesh/client";
import type { Membership } from "@syncmesh/schema";
import type { Temporal } from "@syncmesh/temporal";
import type { FrameLink } from "@syncmesh/transport";

import { createFrameTransport, loopbackPair } from "@syncmesh/transport";
import { describe, expect, test } from "bun:test";
import { createTestDevice, createTestServer } from "syncmesh/testing";

import { openTestDevice } from "../test-device.js";
import { createTime, hours, organization, procedures, schema, until } from "./fixtures.js";

/**
 * A role per organization (E3, plan/decisions/D54.md): what somebody may do in one is no part of
 * what they may do in another, on their own device and on everybody else's, and what they wrote
 * under an earlier role stands.
 */
const ada = { id: "ada", name: "Ada" };
const bob = { id: "bob", name: "Bob" };
const carol = { id: "carol", name: "Carol" };
const member = (id: string): Membership => organization.membership(id, "member");
const admin = (id: string): Membership => organization.membership(id, "admin");
const acme = { organizationId: "acme" };
const globex = { organizationId: "globex" };

const serverOf = (now?: () => Temporal.Instant) =>
  createTestServer({ schema, procedures, log: () => undefined, ...(now !== undefined && { now }) });
type Server = Awaited<ReturnType<typeof serverOf>>;
type Device = Awaited<ReturnType<typeof createTestDevice<typeof procedures, never, never, never>>>;
type Reader = Pick<Device, "api">;

/** Says what one user belongs to from now on, where the test server keeps it. */
const belongs = (server: Server, userId: string, memberships: readonly Membership[]): void =>
  server["~testing"].members.forEach((each, token) => {
    if (each.user.id === userId)
      server["~testing"].members.set(token, { user: each.user, memberships });
  });
const ids = async (device: Reader, about: typeof acme) =>
  (await device.api.notes.list(about)).unwrap().data.map((note) => note.id);
const sees = (device: Reader, about: typeof acme, id: string) =>
  until(async () => (await ids(device, about)).includes(id));

/** A device as the radio below reaches it: its open copy, and what that connects over. */
interface Reached {
  readonly "~mesh": { readonly opened: Promise<Pick<Mesh, "transports">> };
}

/** A radio between two devices: the handshake, the door and the session a phone in reach has. */
const link = async (one: Reached, other: Reached) => {
  const { a, b, control } = loopbackPair();
  const add = async (device: Reached, end: FrameLink) => {
    const { transports } = await device["~mesh"].opened;
    const radio = createFrameTransport({
      name: "radio",
      kind: "ble",
      open: (_ctx, _attach, upgrade) => void upgrade.frames(end),
    });
    return (await transports.add(radio)).unwrap();
  };
  await Promise.all([add(one, a), add(other, b)]);
  return control;
};

describe("an admin of one organization who is a member of another", () => {
  test("holds both on one device, under the role of each, and switching asks the server nothing", async () => {
    const server = await serverOf();
    let online = true;
    let asked = 0;
    const hers = openTestDevice(
      server,
      { user: ada, memberships: [admin("acme"), member("globex")] },
      {
        reachable: () => {
          asked += 1;
          return online;
        },
      },
    );
    await hers["~mesh"].opened;
    await hers.auth.refresh();
    const his = await createTestDevice(server, {
      user: bob,
      memberships: [member("acme"), member("globex")],
    });
    (await his.api.notes.add({ ...acme, id: "a1", body: "in acme" })).unwrap();
    (await his.api.notes.add({ ...globex, id: "g1", body: "in globex" })).unwrap();
    await server.settled();
    expect(await sees(hers, acme, "a1")).toBe(true);
    expect(await sees(hers, globex, "g1")).toBe(true);

    // offline, she works in one and then the other: nothing is asked and nothing is dropped
    online = false;
    for (const each of (await hers["~mesh"].opened).transports.list()) each.wake?.();
    expect(await until(() => hers.status.get().state === "offline")).toBe(true);
    asked = 0;
    const questions: string[] = [];
    const { handler } = server;
    Object.assign(server, {
      handler: (request: Request) => {
        questions.push(new URL(request.url).pathname);
        return handler(request);
      },
    });
    for (const [active, role, id] of [
      ["acme", "admin", "a1"],
      ["globex", "member", "g1"],
      ["acme", "admin", "a1"],
    ] as const) {
      hers.active.set({ organizationId: active });
      expect(hers.auth.user?.role).toBe(role);
      const held = (await hers.api.notes.list()).unwrap().data.map((note) => note.id);
      expect(held).toEqual([id]);
      // an admin may delete anybody's note, and a member nobody's
      expect((await hers.api.notes.remove.can({ id })).isOk()).toBe(role === "admin");
    }
    expect(questions).toEqual([]);

    // the server and Bob's device reach the verdicts hers did
    online = true;
    for (const each of (await hers["~mesh"].opened).transports.list()) each.wake?.();
    (await hers.api.notes.remove({ ...acme, id: "a1" })).unwrap();
    const refused = await hers.api.notes.remove({ ...globex, id: "g1" });
    expect(refused.isErr() && refused.error._tag).toBe("NotAllowed");
    expect(await until(async () => (await ids(his, acme)).length === 0)).toBe(true);
    expect(await ids(his, globex)).toEqual(["g1"]);
    await hers.close();
    await his.close();
    await server.close();
  });

  test("a device in both relays to a device in one: it is handed nothing that names the other", async () => {
    const server = await serverOf();
    let online = true;
    const memberships = [admin("acme"), member("globex")];
    const hers = await createTestDevice(server, { user: ada, memberships });
    const his = openTestDevice(
      server,
      { user: bob, membership: member("acme") },
      { reachable: () => online },
    );
    await his["~mesh"].opened;
    await his.auth.refresh();
    await (await his["~mesh"].opened).settled();
    online = false;
    // written by a third person, in each organization, once Bob is out of the server's reach
    const theirs = await createTestDevice(server, {
      user: carol,
      memberships: [member("acme"), member("globex")],
    });
    (await theirs.api.notes.add({ ...acme, id: "a1", body: "Carol's" })).unwrap();
    (await theirs.api.notes.add({ ...globex, id: "g1", body: "Carol's too" })).unwrap();
    await server.settled();
    expect(await sees(hers, globex, "g1")).toBe(true);
    expect(await sees(hers, acme, "a1")).toBe(true);

    const beside = await link(his, hers);
    expect(await until(async () => (beside.flush(), (await ids(his, acme)).includes("a1")))).toBe(
      true,
    );
    const mesh = await his["~mesh"].opened;
    const text = new TextDecoder();
    const held = mesh.grants.allWires().map((wire) => text.decode(wire));
    // Ada's, Carol's, his own and the server's
    expect(held).toHaveLength(4);
    for (const wire of held) expect(wire).not.toContain("globex");
    expect((await ids(his, globex)).length).toBe(0);
    await hers.close();
    await his.close();
    await theirs.close();
    await server.close();
  });
});

describe("a write judged by what its author was when it was made", () => {
  for (const change of ["the role is lowered", "the membership ends"] as const)
    test(`${change}: a device that hears of it all later takes the earlier write and not a later one`, async () => {
      const time = createTime();
      const server = await serverOf(time.now);
      const his = await createTestDevice(server, { user: bob, membership: member("acme") });
      // the server signs a device's access at most once in a millisecond of its clock
      time.advance(hours(1));
      const both = [admin("acme"), member("globex")];
      const hers = await createTestDevice(server, { user: ada, memberships: both });
      for (const id of ["n1", "n2"])
        (await his.api.notes.add({ ...acme, id, body: "Bob's" })).unwrap();
      await server.settled();
      expect(await sees(hers, acme, "n2")).toBe(true);
      time.advance(hours(1));
      (await hers.api.notes.remove({ ...acme, id: "n1" })).unwrap();
      await server.settled();
      expect(await until(async () => (await ids(his, acme)).join() === "n2")).toBe(true);

      // an hour on, her standing in acme changes, and an hour after that it is signed for again
      time.advance(hours(1));
      const now = change === "the role is lowered" ? [member("acme")] : [];
      belongs(server, "ada", [...now, member("globex")]);
      await server.access.refresh("ada");
      time.advance(hours(1));
      belongs(server, "ada", [...now, member("globex"), member("initech")]);
      await server.access.refresh("ada");
      const device = (await hers["~mesh"].opened).engine.peerId;
      const signed = () => server.$mesh.grants.latest(device);
      expect(signed()?.partitions.map(String)).toContain("organization:initech");
      expect(
        await until(async () => (await hers.api.notes.remove.can({ ...acme, id: "n2" })).isErr()),
      ).toBe(true);
      await server.settled();
      // and it stays so once her copy of the rows is gone, for the write as for the question
      const refusals = [
        await hers.api.notes.remove.can({ ...acme, id: "n2" }),
        await hers.api.notes.remove({ ...acme, id: "n2" }),
      ];
      expect(refusals.map((each) => each.isErr() && each.error._tag)).toEqual([
        "NotAllowed",
        "NotAllowed",
      ]);

      time.advance(hours(1));
      // Carol's device meets Bob's and no server: she is sent the events, and judges each herself
      const late = openTestDevice(
        server,
        { user: carol, membership: member("acme") },
        { connects: () => false },
      );
      await late["~mesh"].opened;
      await late.auth.refresh();
      const beside = await link(late, his);
      const caught = async () => (beside.flush(), (await ids(late, acme)).join() === "n2");
      expect(await until(caught)).toBe(true);
      expect(late.recovery.list()).toEqual([]);
      // the events themselves, judged here, and no rows that somebody else had judged
      const log = (await (await late["~mesh"].opened).engine.eventsSince(new Map())).unwrap();
      const written = log.map(({ event }) => String(event.procedure));
      expect(written.filter((name) => name.startsWith("notes.")).sort()).toEqual([
        "notes.add",
        "notes.add",
        "notes.remove",
      ]);
      expect(server.$mesh.recovery.list()).toEqual([]);
      for (const each of [hers, his, late, server]) await each.close();
    });
});
