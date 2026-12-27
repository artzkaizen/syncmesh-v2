import { openClient } from "@syncmesh/procedures/device";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sharedKey } from "syncmesh";

import type { Device } from "./groups-world.js";

import { until } from "./fixtures.js";
import { notes, site } from "./groups-schema.js";
import {
  ids,
  meet,
  near,
  phone,
  quiet,
  sees,
  storage,
  strangersRadio,
  vault,
} from "./groups-world.js";

/**
 * Who owns a group with no server, and how that changes (plan/api-redesign.md, 15.15): real
 * devices that reach each other over a radio and nothing else.
 */
setDefaultTimeout(20_000);

const started = async (owner: Device) =>
  (await owner.access.create(site, { name: "Depot" })).unwrap();
type Crew = Awaited<ReturnType<typeof started>>;
const joined = async (owner: Device, crew: Crew, member: Device) => {
  const invite = (await owner.access.invite(crew, { role: "member" })).unwrap();
  (await member.access.accept(invite)).unwrap();
  return member.auth.user?.id ?? "";
};
const may = async (device: Device, id = "any") => (await device.api.add.can({ id })).isOk();
const owns = async (device: Device, crew: Crew) =>
  (await device.access.invite(crew, { role: "member" })).isOk();
const has = async (device: Device, id: string) => (await ids(device)).includes(id);

test("a stranger in reach asks, the owner reads who, and lets them in", async () => {
  const [owner, radio] = [phone(), strangersRadio()];
  const crew = await started(owner);
  (await owner.api.add({ id: "n1" })).unwrap();
  const stranger = phone(storage(), { radios: radio.radios });
  const asked = stranger.access.ask(site, { name: "Ada's phone" });
  await radio.pass(owner);
  expect(await until(() => Promise.resolve(owner.access.requests(crew).length === 1))).toBe(true);
  const [request] = owner.access.requests(crew);
  expect(request).toMatchObject({ name: "Ada's phone", user: undefined });
  if (request === undefined) return;
  (await owner.access.approve(request, { role: "member" })).unwrap();
  expect(owner.access.requests(crew)).toEqual([]);
  await radio.pass(owner);
  expect((await asked).unwrap()).toMatchObject({ id: crew.id, name: "Depot" });
  await meet(owner, stranger);
  expect(await sees(stranger, "n1")).toBe(true);
  (await stranger.api.add({ id: "n2" })).unwrap();
  expect(await sees(owner, "n2")).toBe(true);
  await Promise.all([owner.close(), stranger.close()]);
});

describe("a second owner", () => {
  test("lets others in and takes them out, and its word holds on every phone", async () => {
    const [ada, ben, cat, dan] = [phone(), phone(), phone(), phone()];
    const crew = await started(ada);
    const bens = await joined(ada, crew, ben);
    await joined(ada, crew, cat);
    await meet(ada, ben);
    expect((await ada.access.addOwner(crew, bens, { words: "no such words" })).isErr()).toBe(true);
    // a member is no owner until the words said so
    expect((await ben.access.invite(crew, { role: "member" })).isErr()).toBe(true);
    (await ada.access.addOwner(crew, bens, { words: crew.words })).unwrap();
    expect(await near([[ada, ben]], () => owns(ben, crew))).toBe(true);
    expect(ada.access.members(crew).filter((each) => each.owner)).toHaveLength(2);

    // whoever the second owner let in is believed by a phone only the first ever met
    const dans = await joined(ben, crew, dan);
    (await dan.api.add({ id: "n1" })).unwrap();
    // whom neither has met: she hears of him as an owner from Ben himself
    const met: (readonly [Device, Device])[] = [
      [ben, cat],
      [dan, cat],
      [ben, dan],
    ];
    expect(await near(met, () => has(cat, "n1"))).toBe(true);
    (await ben.access.remove(crew, dans)).unwrap();
    expect(await until(async () => (await dan.api.add.can({ id: "n2" })).isErr())).toBe(true);
    // an owner is not simply taken out: they would let themselves back in
    expect((await ben.access.remove(crew, ada.auth.user?.id ?? "")).isErr()).toBe(true);
    await Promise.all([ada, ben, cat, dan].map((each) => each.close()));
  });

  test("goes on without a stolen phone, which nobody believes any more", async () => {
    const [ada, ben, cat, thief] = [phone(), phone(), phone(), phone()];
    const crew = await started(ada);
    const bens = await joined(ada, crew, ben);
    await joined(ada, crew, cat);
    await meet(ada, ben);
    (await cat.api.add({ id: "n1" })).unwrap();
    (await ada.access.addOwner(crew, bens, { words: crew.words })).unwrap();
    const all: (readonly [Device, Device])[] = [
      [ada, ben],
      [ada, cat],
    ];
    expect(await near(all, async () => (await owns(ben, crew)) && has(ben, "n1"))).toBe(true);

    // whoever has Ada's phone lets a friend in, after it was stolen
    (await ben.access.replaceKey(crew, { words: crew.words, stolen: true })).unwrap();
    await joined(ada, crew, thief);
    (await thief.api.add({ id: "theirs" })).unwrap();
    (await cat.api.add({ id: "n2" })).unwrap();
    // Cat was let in before: the other owner signed for them again
    expect(await near([[ben, cat]], () => has(ben, "n2"))).toBe(true);
    const others: (readonly [Device, Device])[] = [
      [thief, cat],
      [ada, cat],
    ];
    expect(await near(others, () => has(cat, "theirs"), 3)).toBe(false);
    expect(await may(cat)).toBe(true);
    await Promise.all([ada, ben, cat, thief].map((each) => each.close()));
  });
});

test("a sole owner's stolen phone: the words end it, and each member is confirmed again", async () => {
  const [ada, cat, again] = [phone(), phone(), phone()];
  const crew = await started(ada);
  const cats = await joined(ada, crew, cat);
  (await cat.api.add({ id: "n1" })).unwrap();
  await meet(ada, cat);
  await ada.close();

  expect((await again.access.restore(crew.words)).unwrap().id).toBe(crew.id);
  expect(await near([[again, cat]], () => has(again, "n1"))).toBe(true);
  // what the group is called is learned from whoever is in it
  expect(again.access.group?.name).toBe("Depot");
  (await again.access.replaceKey(crew, { words: crew.words, stolen: true })).unwrap();
  expect(await near([[again, cat]], () => again.access.requests(crew).length === 1)).toBe(true);
  expect(cat.status.get().state).toBe("signed-out");
  const [request] = again.access.requests(crew);
  // the owner's phone heard who this was before the key was stolen
  expect(request?.user).toBe(cats);
  if (request === undefined) return;
  (await again.access.approve(request, { role: "member" })).unwrap();
  expect(await near([[again, cat]], () => may(cat))).toBe(true);
  expect(cat.auth.user?.id).toBe(cats);
  await Promise.all([again.close(), cat.close()]);
});

test("a key replaced with nobody to blame costs no member their access", async () => {
  const [ada, cat] = [phone(), phone()];
  const crew = await started(ada);
  await joined(ada, crew, cat);
  await meet(ada, cat);
  (await ada.access.replaceKey(crew, { words: crew.words })).unwrap();
  // this phone still owns the group, under a key of another making
  expect(await owns(ada, crew)).toBe(true);
  (await cat.api.add({ id: "n1" })).unwrap();
  expect(await near([[ada, cat]], () => has(ada, "n1"))).toBe(true);
  await Promise.all([ada.close(), cat.close()]);
});

test("somebody taken out may ask to be let in again, and is who they were", async () => {
  const [ada, cat] = [phone(), phone()];
  const crew = await started(ada);
  const cats = await joined(ada, crew, cat);
  (await ada.access.remove(crew, cats)).unwrap();
  expect(await near([[ada, cat]], async () => !(await may(cat)))).toBe(true);
  expect(ada.access.requests(crew)).toEqual([]);
  const back = cat.access.ask(site, { name: "Cat" });
  expect(await near([[ada, cat]], () => ada.access.requests(crew).length === 1)).toBe(true);
  const [request] = ada.access.requests(crew);
  expect(request).toMatchObject({ name: "Cat", user: cats });
  if (request === undefined) return;
  (await ada.access.approve(request, { role: "member" })).unwrap();
  expect(await near([[ada, cat]], () => may(cat))).toBe(true);
  expect((await back).unwrap().id).toBe(crew.id);
  await Promise.all([ada.close(), cat.close()]);
});

describe("a group that shared a key", () => {
  const secret = "a long shared secret";
  const opened = (kept = storage()) =>
    openClient(
      {
        ...quiet,
        storage: kept,
        access: sharedKey(secret, { partition: site.membership("crew-7", "member") }),
      },
      vault,
    );

  test("gets an owner; the others hear of it, and move by an invite as who they were", async () => {
    const [ada, ben] = [opened(), opened()];
    await meet(ada, ben);
    (await ben.api.add({ id: "n1" })).unwrap();
    expect(await sees(ada, "n1")).toBe(true);
    const bens = ben.auth.user?.id ?? "";
    const { group } = ada.access;
    if (group === undefined) return;
    const crew = (await ada.access.own({ ...group, name: "The crew" })).unwrap();
    expect(crew.words.split(" ")).toHaveLength(24);
    // what was written under the shared key is still the group's
    expect(await ids(ada)).toEqual(["n1"]);
    expect((await ada.api.remove.can({ id: "n1" })).isOk()).toBe(true);

    expect(await near([[ada, ben]], () => ben.status.get().state === "group-moved")).toBe(true);
    expect(ben.status.get().message).toContain("The crew");
    // nobody is bound by it: a device that stays goes on as it was
    (await ben.api.add({ id: "n2" })).unwrap();

    const invite = (await ada.access.invite(crew, { role: "member" })).unwrap();
    expect((await ben.access.accept(invite)).unwrap()).toMatchObject({ name: "The crew" });
    expect(ben.auth.user?.id).toBe(bens);
    expect(await near([[ada, ben]], () => has(ada, "n2"))).toBe(true);
    expect(ben.status.get().state).not.toBe("group-moved");
    // and can be taken out now, which nobody could be before
    (await ada.access.remove(crew, bens)).unwrap();
    expect(await until(async () => (await ben.api.add.can({ id: "n3" })).isErr())).toBe(true);
    await Promise.all([ada.close(), ben.close()]);
  });

  test("whoever has the secret signs nobody into the owned group", async () => {
    const [ada, ben] = [opened(), opened()];
    await meet(ada, ben);
    const { group } = ada.access;
    if (group === undefined) return;
    (await ada.access.own(group)).unwrap();
    const late = opened();
    (await late.api.add({ id: "late" })).unwrap();
    await meet(ada, late);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await ids(ada)).toEqual([]);
    await Promise.all([ada.close(), ben.close(), late.close()]);
  });
});

describe("erasing in a group with no server", () => {
  const row = (id: string) => ({ rows: { table: notes, where: eq(notes.id, id) } });
  const now = { after: { seconds: 0 } };

  test("an owner's phone does it as a server does, and takes one back until it has", async () => {
    const [ada, cat] = [phone(), phone()];
    const crew = await started(ada);
    await joined(ada, crew, cat);
    for (const id of ["n1", "n2", "n3"]) (await cat.api.add({ id })).unwrap();
    expect(await near([[ada, cat]], () => has(ada, "n3"))).toBe(true);
    const erased = (await ada.erase(row("n1"), now)).unwrap();
    expect(erased).toMatchObject({ state: "done", rows: 1, events: 1 });
    const hidden = (await ada.erase(row("n2"))).unwrap();
    expect(await near([[ada, cat]], async () => (await ids(cat)).join() === "n3")).toBe(true);
    // nothing of what was erased is left in the log of the phone that wrote it
    const { engine } = await cat["~mesh"].opened;
    const log = (await engine.eventsSince(new Map())).unwrap();
    const touched = log.flatMap(({ event }) => event.changes.map(({ key }) => String(key)));
    expect(touched).toContain("n3");
    expect(touched).not.toContain("n1");
    (await ada.erasures.rescind(hidden.id)).unwrap();
    expect(await near([[ada, cat]], () => has(cat, "n2"))).toBe(true);
    (await ada.restrict(row("n3"), { reason: "in dispute" })).unwrap();
    expect(await near([[ada, cat]], async () => !(await has(cat, "n3")))).toBe(true);
    await Promise.all([ada.close(), cat.close()]);
  });

  test("another phone asks by deleting what it may, and an owner's does the rest", async () => {
    const [ada, ben, cat] = [phone(), phone(), phone()];
    const crew = await started(ada);
    const bens = await joined(ada, crew, ben);
    (await ada.access.setRole(crew, bens, "owner")).unwrap();
    await joined(ada, crew, cat);
    (await cat.api.add({ id: "n1" })).unwrap();
    const all: (readonly [Device, Device])[] = [
      [ada, ben],
      [ada, cat],
    ];
    expect(await near(all, () => has(ben, "n1"))).toBe(true);
    // Cat may not delete a note here, and so has none erased either
    expect((await cat.erase(row("n1"), now)).isErr()).toBe(true);
    expect((await cat.restrict(row("n1"), { reason: "mine" })).isErr()).toBe(true);
    (await ben.erase(row("n1"), now)).unwrap();
    expect(await ids(ben)).toEqual([]);
    const done = async () =>
      (await ada.erasures.list()).unwrapOr([]).some((each) => each.state === "done");
    expect(await near(all, done)).toBe(true);
    await Promise.all([ada, ben, cat].map((each) => each.close()));
  });
});
