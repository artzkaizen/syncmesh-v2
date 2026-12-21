import type {
  ClientCore,
  ClientStatus,
  Files,
  ReachedDevice,
  Rehearsal,
  Router,
  Write,
  WriteStatus,
} from "@syncmesh/procedures/device";
import type { ReactNode } from "react";

import { createElement, useCallback, useSyncExternalStore } from "react";

import { useCan as useRehearsal } from "../use-can.js";
import { usePresence as useTopic } from "../use-presence.js";
import { FilesContext } from "./use-file.js";

/**
 * Whether this person may make a write, kept current: asked again when access arrives or the
 * active partition changes. `false` until the first answer.
 *
 * @example
 * const mayRemove = useCan(api.notes.remove.can({ id: note.id }));
 */
export function useCan(question: Rehearsal<unknown>): boolean {
  const { key, subscribe } = question["~mesh"];
  // awaiting the question is what asks it
  return useRehearsal({ key, subscribe, run: () => Promise.resolve(question) });
}

const NOT_WRITTEN = (): undefined => undefined;
const NOTHING_TO_WATCH = (): (() => void) => () => undefined;

/**
 * The status of a write, live.
 *
 * @param write - The value a write returned, or `undefined` while there is none yet.
 *
 * @example
 * const [write, setWrite] = useState<Write<{ id: string }>>();
 * const status = useWrite(write); // undefined, then { server: "not-reached", … }
 */
export function useWrite<W extends Write<unknown> | undefined>(
  write: W,
): W extends undefined ? undefined : WriteStatus;
export function useWrite(write: Write<unknown> | undefined): WriteStatus | undefined {
  return useSyncExternalStore(
    write?.subscribe ?? NOTHING_TO_WATCH,
    write?.status ?? NOT_WRITTEN,
    write?.status ?? NOT_WRITTEN,
  );
}

/** Whether this device is signed in, connected and up to date, with a sentence saying why not. */
export function useStatus(client: Pick<ClientCore<Router>, "status">): ClientStatus {
  const { get, subscribe } = client.status;
  return useSyncExternalStore(subscribe, get, get);
}

/** The devices this one reaches right now, and over what. */
export function useDevices(client: Pick<ClientCore<Router>, "devices">): readonly ReachedDevice[] {
  const { get, subscribe } = client.devices;
  return useSyncExternalStore(subscribe, get, get);
}

/** A presence topic as a client hands it out: who is here, and when that changes. */
export interface Topic<P> {
  readonly peers: () => readonly P[];
  readonly subscribe: (listener: () => void) => () => void;
}

const NOBODY: readonly never[] = [];
const NOBODY_HERE: Topic<never> = { peers: () => NOBODY, subscribe: NOTHING_TO_WATCH };

/**
 * The people here right now.
 *
 * @param topic - `client.presence.cursor(input)`, or `undefined` to read nobody.
 *
 * @example
 * const here = usePresence(client.presence.cursor());
 */
export function usePresence<P>(topic: Topic<P> | undefined): readonly P[] {
  return useTopic<P>(topic ?? NOBODY_HERE);
}

export interface SyncProviderProps {
  /** The client. Its files are what `useFile` fetches through, under this provider. */
  readonly client: Pick<ClientCore<Router>, "status"> & { readonly files?: Files };
  /** Drawn until the device's copy is open. */
  readonly fallback?: ReactNode;
  /** Drawn while nobody is signed in. */
  readonly signedOut?: ReactNode;
  readonly children?: ReactNode;
}

/**
 * An optional gate: `fallback` until the device's copy is open, `signedOut` while nobody is
 * signed in, the children otherwise. No hook needs it; on a page with more than one client it
 * says which one `useFile` fetches through.
 */
export function SyncProvider(props: SyncProviderProps): ReactNode {
  const { state } = useStatus(props.client);
  const gate = useCallback(
    (): ReactNode =>
      state === "opening"
        ? (props.fallback ?? null)
        : state === "signed-out" && props.signedOut !== undefined
          ? props.signedOut
          : (props.children ?? null),
    [state, props.fallback, props.signedOut, props.children],
  );
  return createElement(FilesContext.Provider, { value: props.client.files }, gate());
}
