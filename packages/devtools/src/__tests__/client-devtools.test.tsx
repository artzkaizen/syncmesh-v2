import "./dom.js";
import type { InspectDoor } from "@syncmesh/procedures/device";

import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { Devtools } from "../react/client-devtools.js";
import { createClientSource } from "../source/index.js";
import { SELF, harness, tick } from "./readable-mesh.js";

/** A client whose copy can be swapped, as it is when another person signs in. */
const inspected = (first: InspectDoor) => {
  let door = first;
  const listeners = new Set<() => void>();
  return {
    client: {
      get "~inspect"() {
        return door;
      },
      status: {
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => void listeners.delete(listener);
        },
      },
    },
    swap: (next: InspectDoor) => {
      door = next;
      for (const listener of listeners) listener();
    },
  };
};

const shadow = () => document.querySelector("[data-syncmesh-devtools]")?.shadowRoot ?? undefined;

let stop = (): void => undefined;
afterEach(() => {
  stop();
  localStorage.clear();
});

describe("the inspector over a client", () => {
  test("a copy on this thread is read where it is", async () => {
    const held = harness();
    const source = await createClientSource({ "~inspect": { here: Promise.resolve(held.mesh) } });
    expect(source.identity().peer).toBe(SELF);
    source.close();
    expect(held.folds.live()).toBe(0);
  });

  test("closed it holds nothing; another person's copy is read by the panel that was open", async () => {
    const ada = harness();
    const bob = harness();
    const { client, swap } = inspected({ here: Promise.resolve(ada.mesh) });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    stop = () => act(() => root.unmount());
    act(() => root.render(<Devtools client={client} />));
    expect(ada.folds.live()).toBe(0);

    await act(async () => {
      shadow()?.querySelector("button")?.click();
      await tick();
    });
    expect(ada.folds.live()).toBe(1);

    await act(async () => {
      swap({ here: Promise.resolve(bob.mesh) });
      await tick();
    });
    expect(ada.folds.live()).toBe(0);
    expect(bob.folds.live()).toBe(1);
  });
});
