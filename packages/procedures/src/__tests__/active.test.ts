import { describe, expect, test } from "bun:test";

import type { AccessDesk, AccessReading } from "../device/access.js";
import type { ActivePartitions } from "../index.js";

import { createActive, memoryKeep } from "../device/active.js";
import { clientStatus } from "../device/status-reading.js";

/** A device's keeper of access as a test steers it: what it says, and what it was asked. */
const desk = (first: AccessReading = { state: "unasked" }) => {
  let reading = first;
  const listeners = new Set<() => void>();
  const worked: ActivePartitions[] = [];
  const access: AccessDesk = {
    get: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    refresh: () => Promise.resolve(),
    work: (active) => {
      worked.push(active);
      return Promise.resolve();
    },
    hold: () => Promise.resolve(),
    signOut: () => Promise.resolve(),
  };
  return {
    access,
    worked,
    say: (next: AccessReading) => {
      reading = next;
      for (const listener of listeners) listener();
    },
  };
};

const signedIn = (user: string, organizationId?: string): AccessReading => ({
  state: "signed-in",
  user,
  partitions: 1,
  active: organizationId === undefined ? {} : { organizationId },
});

describe("client.active: per tab, on the device", () => {
  test("it starts where sign-in says the session works, and then only `set` moves it", () => {
    const { access, say, worked } = desk();
    const active = createActive(memoryKeep(), access);
    let told = 0;
    active.subscribe(() => (told += 1));
    expect(active.get()).toEqual({});

    say(signedIn("ada", "acme"));
    expect(active.get()).toEqual({ organizationId: "acme" });
    expect(told).toBe(1);
    // seeding is not a choice: the device is not asked for anything on its account
    expect(worked).toEqual([]);

    // another tab switched the session; this tab stays where its person is working
    say(signedIn("ada", "globex"));
    expect(active.get()).toEqual({ organizationId: "acme" });
    expect(told).toBe(1);

    // the switch is this call, and it needs no connection to take effect here
    active.set({ organizationId: "globex" });
    expect(active.get()).toEqual({ organizationId: "globex" });
    expect(told).toBe(2);
    // the device hears where to work, so its access covers it when it can
    expect(worked).toEqual([{ organizationId: "globex" }]);
  });

  test("a reload finds it again, and the next person on the tab does not inherit it", () => {
    const keep = memoryKeep();
    const first = desk();
    const before = createActive(keep, first.access);
    first.say(signedIn("ada", "acme"));
    before.set({ organizationId: "globex" });

    // a reload: a new client over what the tab kept, before the server has said anything
    const second = desk();
    const after = createActive(keep, second.access);
    expect(after.get()).toEqual({ organizationId: "globex" });
    // the device is told at once: what it asks the server for is where this tab works, not
    // wherever the session or the first membership would put it
    expect(second.worked).toEqual([{ organizationId: "globex" }]);
    // the server cannot be reached: nothing changes
    second.say({ state: "unreached" });
    expect(after.get()).toEqual({ organizationId: "globex" });
    // the same person, heard again: still their choice, not the session's
    second.say(signedIn("ada", "acme"));
    expect(after.get()).toEqual({ organizationId: "globex" });

    // somebody else signs in on this tab: they start where their own session says
    second.say(signedIn("ben", "initech"));
    expect(after.get()).toEqual({ organizationId: "initech" });
    // and signing out leaves nothing chosen
    second.say({ state: "signed-out" });
    expect(after.get()).toEqual({});
    expect(keep.read()).toBeUndefined();
  });

  test("a device with no tab finds what it kept before it restarted", async () => {
    const restored = Promise.resolve({ user: "ada", active: { organizationId: "acme" } });
    const { access, worked } = desk();
    const active = createActive(memoryKeep(), access, restored);
    expect(active.get()).toEqual({});
    expect(worked).toEqual([]);
    await restored;
    expect(active.get()).toEqual({ organizationId: "acme" });
    expect(worked).toEqual([{ organizationId: "acme" }]);
  });
});

describe("client.status, from what the server said about the device", () => {
  const facts = { signedIn: true, expectsServer: true };
  const status = (access: AccessReading, health: Parameters<typeof clientStatus>[0] = "offline") =>
    clientStatus(health, { ...facts, access }).state;

  test("a server that speaks only a newer protocol reads update-needed, whatever else is so", () => {
    const outdated = { ...facts, outdated: true };
    const read = clientStatus("offline", { ...outdated, access: { state: "signed-in" } });
    expect(read.state).toBe("update-needed");
    expect(read.message).toContain("update the app");
    // the copy still opens first, and a copy that cannot open says that instead
    expect(clientStatus("opening", outdated).state).toBe("opening");
    expect(clientStatus("offline", { ...facts, outdated: false }).state).toBe("offline");
  });

  test("a server that refuses the device reads signed-out, not a dead network", () => {
    expect(status({ state: "signed-out" })).toBe("signed-out");
    expect(status({ state: "withdrawn", partitions: 0 })).toBe("signed-out");
    expect(clientStatus("offline", { ...facts, access: { state: "withdrawn" } }).message).toContain(
      "ended this device's access",
    );
    // a server that could not be reached is the network, and says so
    expect(status({ state: "unreached" })).toBe("offline");
    expect(status({ state: "signed-in", partitions: 2 }, "local-ready")).toBe("up-to-date");
    expect(status({ state: "signed-in", partitions: 2 }, "catching-up")).toBe("catching-up");
    // signed in and a member of nothing: there is no connection to be offline on
    expect(status({ state: "signed-in", partitions: 0 })).toBe("up-to-date");
    expect(status({ state: "keys-changed" })).toBe("keys-changed");
    // before the first answer the copy is open and nobody has been told they are signed out
    expect(status({ state: "unasked" })).toBe("opening");
    // a device that keeps no access itself is read as it was before
    expect(clientStatus("offline", { signedIn: false, expectsServer: true }).state).toBe(
      "signed-out",
    );
    expect(status({ state: "absent" })).toBe("offline");
  });

  test("somebody signed in whose copy this is not reads signed-out, and says it is their copy that is not this one", () => {
    const other = clientStatus("offline", {
      ...facts,
      access: { state: "signed-out", user: "eve" },
    });
    expect(other.state).toBe("signed-out");
    expect(other.message).toContain("whose copy this is not");
    // nobody signed in at all is said as that
    const nobody = clientStatus("offline", { ...facts, access: { state: "signed-out" } });
    expect(nobody.message).toContain("Nobody is signed in");
  });

  test("a server that signs with another key says what to clear, where that is the way out", () => {
    // a development server whose database was reset made itself a new key: nothing accepts one
    // yet, so the sentence says the one thing that gets a developer going again
    const reading = clientStatus("offline", { ...facts, access: { state: "keys-changed" } });
    expect(reading.state).toBe("keys-changed");
    expect(reading.message).toContain("development server whose database was reset");
    expect(reading.message).toContain("clear this site's data");
  });
});
