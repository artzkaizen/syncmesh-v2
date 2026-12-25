import { openClient } from "@syncmesh/procedures/device";
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sharedKey } from "syncmesh";
import { syncmesh as mountOnBun } from "syncmesh/bun";
import { createRelay } from "syncmesh/relay";
import { relay } from "syncmesh/transports";

import { until } from "./fixtures.js";
import { authored, site } from "./groups-schema.js";
import { ids, meet, near, phone, quiet, sees, storage, vault } from "./groups-world.js";

/**
 * Groups with no server (plan/api-redesign.md, 5.9 and 15.15): real devices, each with its own
 * database, that reach each other over a radio and nothing else.
 */
describe("a group that shares a key", () => {
  const crew = { partition: site.membership("crew-7", "member") };
  const opened = (secret: string) =>
    openClient({ ...quiet, storage: storage(), access: sharedKey(secret, crew) }, vault);

  test("lets in every device with the key, each as itself, and no other", async () => {
    const [one, two] = [opened("a long shared secret"), opened("a long shared secret")];
    await meet(one, two);
    (await one.api.add({ id: "n1" })).unwrap();
    expect(await sees(two, "n1")).toBe(true);
    expect(one.auth.user?.id).not.toBe(two.auth.user?.id);
    // a rule over who wrote a row holds with nobody to vouch for a name
    expect((await two.api.list()).unwrap().data[0]?.authorId).toBe(one.auth.user?.id ?? "");
    const stranger = opened("quite another secret");
    await meet(two, stranger);
    (await stranger.api.add({ id: "theirs" })).unwrap();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await ids(stranger)).toEqual(["theirs"]);
    expect(await ids(two)).toEqual(["n1"]);
    await Promise.all([one.close(), two.close(), stranger.close()]);
  });

  test("says once which rules nobody can settle in it", async () => {
    const said: string[] = [];
    const log = ({ message }: { readonly message: string }): void => void said.push(message);
    // a rule that only asks for a role reads no row, and is judged alike everywhere
    const one = openClient(
      { ...quiet, log, storage: storage(), access: sharedKey("a long shared secret", crew) },
      vault,
    );
    await one.api.list();
    expect(said.filter((each) => each.includes("shares one key"))).toEqual([]);
    await one.close();
    const two = openClient(
      {
        schema: authored,
        log,
        storage: storage(),
        access: sharedKey("a long shared secret", crew),
      },
      vault,
    );
    expect(said.filter((each) => each.includes("notes (update)"))).toHaveLength(1);
    await two.close();
  });

  test("refuses a secret anybody could guess", () => {
    expect(() => sharedKey("short", crew)).toThrow("needs at least 16");
  });
});

describe("a group an owner's phone signs for", () => {
  test("starts, lets somebody in with nobody else in reach, and takes them out", async () => {
    const [owner, member] = [phone(), phone()];
    expect((await member.api.list()).isErr()).toBe(true);
    const crew = (await owner.access.create(site, { name: "Site 12" })).unwrap();
    expect(crew.words.split(" ")).toHaveLength(24);
    (await owner.api.add({ id: "n1" })).unwrap();

    const invite = (await owner.access.invite(crew, { role: "member" })).unwrap();
    expect((await member.access.accept(invite)).unwrap()).toMatchObject({ name: "Site 12" });
    // the member works before ever meeting the owner
    (await member.api.add({ id: "n2" })).unwrap();
    await meet(owner, member);
    expect([await sees(member, "n1"), await sees(owner, "n2")]).toEqual([true, true]);
    expect((await member.api.remove.can({ id: "n1" })).isErr()).toBe(true);

    const them = member.auth.user?.id ?? "";
    expect(owner.access.members(crew).map((each) => [each.user === them, each.role])).toEqual([
      [false, "owner"],
      [true, "member"],
    ]);
    (await owner.access.setRole(crew, them, "owner")).unwrap();
    expect(await until(async () => (await member.api.remove.can({ id: "n1" })).isOk())).toBe(true);

    (await owner.access.remove(crew, them)).unwrap();
    expect(await until(async () => (await member.api.add.can({ id: "n3" })).isErr())).toBe(true);
    expect(owner.access.members(crew)).toHaveLength(1);
    // only the phone with the key does any of this
    expect((await member.access.invite(crew, { role: "member" })).isErr()).toBe(true);
    await Promise.all([owner.close(), member.close()]);
  });

  test("a restart is in the same group, a second device is the same person, and an old invite is refused", async () => {
    const kept = storage();
    const owner = phone(kept);
    const crew = (await owner.access.create(site, { name: "Depot" })).unwrap();
    (await owner.api.add({ id: "n1" })).unwrap();
    const tablet = phone();
    (await tablet.access.accept((await owner.access.linkDevice()).unwrap())).unwrap();
    expect(tablet.auth.user?.id).toBe(owner.auth.user?.id ?? "");
    const late = (
      await owner.access.invite(crew, { role: "member", expiresIn: { seconds: -1 } })
    ).unwrap();
    const refused = await phone().access.accept(late);
    expect(refused.isErr() && refused.error.message).toContain("could be taken up until");
    await owner.close();

    const again = phone(kept);
    expect(await sees(again, "n1")).toBe(true);
    expect(again.access.group).toMatchObject({ id: crew.id, name: "Depot" });
    expect((await again.access.create(site, { name: "Other" })).isErr()).toBe(true);
    await Promise.all([again.close(), tablet.close()]);
  });

  test("the words start it again on another phone", async () => {
    const owner = phone();
    const crew = (await owner.access.create(site, { name: "Depot" })).unwrap();
    const member = phone();
    (
      await member.access.accept((await owner.access.invite(crew, { role: "member" })).unwrap())
    ).unwrap();
    (await member.api.add({ id: "n1" })).unwrap();
    await owner.close();

    const found = phone();
    const restored = (await found.access.restore(crew.words)).unwrap();
    expect(restored.id).toBe(crew.id);
    expect(await near([[found, member]], async () => (await ids(found)).includes("n1"))).toBe(true);
    expect((await found.access.restore("not the words")).isErr()).toBe(true);
    await Promise.all([found.close(), member.close()]);
  });
});

describe("a group that meets at a relay", () => {
  test("reaches the devices no radio does, and leaves out whoever has another key", async () => {
    const meeting = createRelay({
      dataDir: mkdtempSync(join(tmpdir(), "relay-")),
      secret: "5e".repeat(32),
      log: () => undefined,
    });
    const host = Bun.serve({ port: 0, ...mountOnBun(meeting) });
    const crew = { partition: site.membership("crew-7", "member") };
    const opened = (secret: string) =>
      openClient(
        {
          ...quiet,
          storage: storage(),
          access: sharedKey(secret, crew),
          transports: [relay(`http://localhost:${String(host.port)}/sync`)],
        },
        vault,
      );
    const [one, stranger] = [opened("a long shared secret"), opened("quite another secret")];
    (await one.api.add({ id: "n1" })).unwrap();
    // what the relay keeps is there for a device that comes after the writer has gone
    expect(await until(async () => (await one.writes.unsent()).unwrap().length === 0)).toBe(true);
    await one.close();
    const later = opened("a long shared secret");
    expect(await sees(later, "n1")).toBe(true);
    expect(await ids(stranger)).toEqual([]);
    // a relay's room is also a file's name: nothing but a group's own shape of one is opened
    const odd = await fetch(`http://localhost:${String(host.port)}/sync/..%2Fescape`);
    expect(odd.status).toBe(404);
    await Promise.all([later.close(), stranger.close()]);
    await meeting.close();
    await host.stop(true);
  });
});
