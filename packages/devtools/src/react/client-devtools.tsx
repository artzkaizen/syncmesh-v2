import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { DevtoolsSource } from "../contract.js";
import type { DevtoolsControls } from "../controls.js";
import type { InspectedClient } from "../source/index.js";
import type { SyncmeshDevtoolsProps } from "./devtools.js";

import { defaultTabs } from "../panels/index.js";
import { createClientControls, createClientSource } from "../source/index.js";
import { SyncmeshDevtools } from "./devtools.js";

export interface DevtoolsProps extends Omit<
  SyncmeshDevtoolsProps,
  "source" | "dispose" | "tabs" | "controls"
> {
  /** What `createClient` returned. */
  readonly client: InspectedClient;
  /** The panels, in the order of the bar; absent, every panel there is. */
  readonly tabs?: SyncmeshDevtoolsProps["tabs"] | undefined;
  /**
   * Lets the panels hold a connection shut or slow, to see what the app does without it. What is
   * held is held for every tab of the origin, and until it is let go or the copy is opened again.
   */
  readonly controls?: boolean | undefined;
}

const release = (open: DevtoolsSource): void => open.close();

/** The controls of one client, once they are there; nothing where they were not asked for. */
const useControls = (client: InspectedClient, asked: boolean): DevtoolsControls | undefined => {
  const [controls, setControls] = useState<DevtoolsControls>();
  useEffect(() => {
    if (!asked) return undefined;
    let live = true;
    void createClientControls(client).then(
      (made) => {
        if (live) setControls(made);
      },
      // a copy that did not open is said by the panel, which reads it through the same door
      () => undefined,
    );
    return () => {
      live = false;
      setControls(undefined);
    };
  }, [client, asked]);
  return controls;
};

/** Counts the copies a client has had, so the panel is drawn afresh over each. */
const useCopy = (client: InspectedClient): number => {
  const door = useSyncExternalStore(
    useCallback((listener) => client.status.subscribe(listener), [client]),
    () => client["~inspect"],
    () => client["~inspect"],
  );
  const seen = useRef({ door, copy: 0 });
  if (seen.current.door !== door) seen.current = { door, copy: seen.current.copy + 1 };
  return seen.current.copy;
};

/** One copy's panel: another copy is another one of these. */
function CopyDevtools({ client, controls, tabs, ...rest }: DevtoolsProps) {
  const source = useCallback(() => createClientSource(client), [client]);
  return (
    <SyncmeshDevtools
      {...rest}
      controls={useControls(client, controls ?? false)}
      dispose={release}
      source={source}
      tabs={tabs ?? defaultTabs}
    />
  );
}

/**
 * The inspector over an app's client: what is on this device, who it reaches, and why a write was
 * refused. Closed, it is one button and a shortcut (Ctrl+Shift+D) and reads nothing.
 *
 * In a browser the copy is in a worker, and that worker answers an inspector only where it was
 * started with one: `syncmesh()` from `syncmesh/vite` does so in development, so a built app says
 * instead that this origin serves no readings. Draw it in development only.
 *
 * @example
 * {import.meta.env.DEV && <Devtools client={client} />}
 */
export function Devtools(props: DevtoolsProps) {
  return <CopyDevtools key={useCopy(props.client)} {...props} />;
}
