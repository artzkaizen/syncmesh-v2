import type { Mesh } from "@syncmesh/client";
import type { Transport } from "@syncmesh/transport";

import { describe, expect, test } from "bun:test";

import { createSettling, watchCaughtUp } from "../device/settling.js";

/** Lets what was already asked be answered: turns of the event loop, never a stretch of time. */
const turn = () => new Promise((resolve) => setTimeout(resolve, 1));

/** A connection to the server as the watcher reads it: when it is ready, and what it says of its last page. */
const createLink = (partition: string, says: "page" | "nothing") => {
  let held = false;
  const watching = new Set<() => void>();
  const transport = {
    name: `server:${partition}`,
    whenReady: () => Promise.resolve(),
    // the deadline: answered whether or not anything arrived
    caughtUp: () => Promise.resolve(),
  };
  if (says === "page")
    Object.assign(transport, {
      lastPage: {
        held: () => held,
        subscribe: (listener: () => void) => {
          watching.add(listener);
          return () => void watching.delete(listener);
        },
      },
    });
  // SAFETY: the members of a transport the watcher reads; it starts and stops none
  const listed: Transport = transport as never;
  return {
    transport: listed,
    /** The last page arrives, or the connection drops. */
    hold: (next: boolean): void => {
      held = next;
      for (const listener of watching) listener();
    },
  };
};

const createMesh = (...links: readonly { readonly transport: Transport }[]) => {
  const listed = links.map((link) => link.transport);
  const events = new Set<() => void>();
  const mesh = {
    transports: {
      list: () => listed,
      onLinkEvent: (listener: () => void) => {
        events.add(listener);
        return () => void events.delete(listener);
      },
    },
  };
  // SAFETY: the two members of `transports` the watcher reads
  const watched: Pick<Mesh, "transports"> = mesh as never;
  return {
    mesh: watched,
    listed,
    /** Something happened on a connection: one was added, removed, proved or closed. */
    said: (): void => {
      for (const listener of events) listener();
    },
  };
};

/** Whether a wait has resolved by now. */
const resolved = async (wait: Promise<void>): Promise<boolean> => {
  let done = false;
  void wait.then(() => (done = true));
  await turn();
  return done;
};

describe("which partitions the server has finished sending", () => {
  test("a connection whose deadline answered and whose last page never arrived has sent nothing", async () => {
    const link = createLink("organization:acme", "page");
    const { mesh } = createMesh(link);
    const caught = watchCaughtUp(mesh);
    const wait = caught.until("organization:acme");
    expect(await resolved(wait)).toBe(false);
    // the page arrives, later than any deadline: now it has
    link.hold(true);
    expect(await resolved(wait)).toBe(true);
    expect(await resolved(caught.until("organization:acme"))).toBe(true);
  });

  test("what had caught up is lost when its connection drops, and caught up again on the next page", async () => {
    const link = createLink("organization:acme", "page");
    const { mesh } = createMesh(link);
    const caught = watchCaughtUp(mesh);
    const lost: (string | undefined)[] = [];
    caught.onLost((scope) => void lost.push(scope));
    link.hold(true);
    expect(await resolved(caught.until("organization:acme"))).toBe(true);

    link.hold(false);
    expect(lost).toEqual(["organization:acme"]);
    const again = caught.until("organization:acme");
    expect(await resolved(again)).toBe(false);
    link.hold(true);
    expect(await resolved(again)).toBe(true);
    expect(lost).toEqual(["organization:acme"]);
  });

  test("a connection taken off the device takes what it had sent with it", async () => {
    const link = createLink("organization:acme", "page");
    const world = createMesh(link);
    const caught = watchCaughtUp(world.mesh);
    const lost: (string | undefined)[] = [];
    caught.onLost((scope) => void lost.push(scope));
    link.hold(true);
    await caught.until("organization:acme");
    world.listed.length = 0;
    world.said();
    expect(lost).toEqual(["organization:acme"]);
    expect(await resolved(caught.until("organization:acme"))).toBe(false);
  });

  test("a connection that cannot say whether its last page arrived is taken at its word, once", async () => {
    const link = createLink("organization:acme", "nothing");
    const { mesh } = createMesh(link);
    const caught = watchCaughtUp(mesh);
    expect(await resolved(caught.until("organization:acme"))).toBe(true);
  });

  test("a partition with no connection never has, and another's page is not its own", async () => {
    const acme = createLink("organization:acme", "page");
    const { mesh } = createMesh(acme);
    const caught = watchCaughtUp(mesh);
    acme.hold(true);
    expect(await resolved(caught.until("organization:globex"))).toBe(false);
    expect(await resolved(caught.until("organization:acme"))).toBe(true);
  });

  test("what belongs to no partition has caught up once every connection to the server has, and there is one", async () => {
    const none = watchCaughtUp(createMesh().mesh);
    expect(await resolved(none.until(undefined))).toBe(false);

    const acme = createLink("organization:acme", "page");
    const globex = createLink("organization:globex", "page");
    const caught = watchCaughtUp(createMesh(acme, globex).mesh);
    const lost: (string | undefined)[] = [];
    caught.onLost((scope) => void lost.push(scope));
    const wait = caught.until(undefined);
    acme.hold(true);
    expect(await resolved(wait)).toBe(false);
    globex.hold(true);
    expect(await resolved(wait)).toBe(true);
    acme.hold(false);
    expect(lost).toContain(undefined);
  });
});

describe("how far a read says it was answered", () => {
  const start = () => {
    const link = createLink("organization:acme", "page");
    const caught = watchCaughtUp(createMesh(link).mesh);
    const changed = new Set<() => void>();
    const settling = createSettling({
      caughtUp: caught.until,
      onLost: caught.onLost,
      onChanged: (listener) => {
        changed.add(listener);
        return () => void changed.delete(listener);
      },
      blocked: () => false,
    });
    return { link, settling, changed };
  };

  test("settled only while the connection the server answered over stands", async () => {
    const { link, settling } = start();
    const unsettled: (string | undefined)[] = [];
    settling.onUnsettled((scope) => void unsettled.push(scope));
    settling.ask("organization:acme");
    await turn();
    expect(settling.answered("organization:acme")).toBe("local");
    link.hold(true);
    await turn();
    expect(settling.answered("organization:acme")).toBe("settled");

    link.hold(false);
    expect(settling.answered("organization:acme")).toBe("local");
    expect(unsettled).toEqual(["organization:acme"]);
    link.hold(true);
    await turn();
    expect(settling.answered("organization:acme")).toBe("settled");
  });

  test("a change of access asks again, and tells whoever read settled", async () => {
    const { link, settling, changed } = start();
    const unsettled: (string | undefined)[] = [];
    settling.onUnsettled((scope) => void unsettled.push(scope));
    settling.ask("organization:acme");
    settling.ask("organization:globex");
    link.hold(true);
    await turn();
    for (const listener of changed) listener();
    // only what had read settled is told; what never did has nothing to take back
    expect(unsettled).toEqual(["organization:acme"]);
    expect(settling.answered("organization:acme")).toBe("local");
    await turn();
    expect(settling.answered("organization:acme")).toBe("settled");
    expect(settling.answered("organization:globex")).toBe("local");
  });
});
