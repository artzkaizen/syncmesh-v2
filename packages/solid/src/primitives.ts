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
import type { Accessor, JSX } from "solid-js";

import { createComponent, createComputed, createMemo, createSignal, onCleanup } from "solid-js";

import { fromExternal } from "./external.js";
import { FilesContext } from "./file.js";

/**
 * Whether this person may make a write, kept current: asked again when access arrives or the
 * active partition changes. `false` until the first answer: a button drawn before it is a guess.
 *
 * @example
 * const mayRemove = createCan(() => api.notes.remove.can({ id: props.note.id }));
 * <Show when={mayRemove()}><RemoveButton /></Show>
 */
export function createCan(question: Accessor<Rehearsal<unknown>>): Accessor<boolean> {
  const [allowed, setAllowed] = createSignal(false);
  const [asked, setAsked] = createSignal(0);
  // asked once per key, however often the accessor builds the question: each one holds the copy
  // until it is rolled back, and a write made meanwhile waits for it
  const held = createMemo(question, undefined, {
    equals: (a, b) => a["~mesh"].key === b["~mesh"].key,
  });
  createComputed(() => {
    const current = held();
    asked();
    let live = true;
    // awaiting the question is what asks it; one that could not be asked is not permission
    void Promise.resolve(current).then(
      (verdict) => {
        if (live) setAllowed(verdict.isOk());
      },
      () => {
        if (live) setAllowed(false);
      },
    );
    onCleanup(() => {
      live = false;
    });
  });
  createComputed(() => onCleanup(held()["~mesh"].subscribe(() => setAsked((count) => count + 1))));
  return allowed;
}

/**
 * The status of a write, live.
 *
 * @param write - The value a write returned, or `undefined` while there is none yet.
 *
 * @example
 * const [write, setWrite] = createSignal<Write<{ id: string }>>();
 * const status = createWrite(write); // undefined, then { server: "not-reached", … }
 */
export function createWrite(
  write: Accessor<Write<unknown> | undefined>,
): Accessor<WriteStatus | undefined> {
  const [status, setStatus] = createSignal<WriteStatus>();
  createComputed(() => {
    const held = write();
    setStatus(() => held?.status());
    if (held !== undefined) onCleanup(held.subscribe(() => setStatus(() => held.status())));
  });
  return status;
}

/** Whether this device is signed in, connected and up to date, with a sentence saying why not. */
export const createStatus = (client: Pick<ClientCore<Router>, "status">): Accessor<ClientStatus> =>
  fromExternal(client.status.subscribe, client.status.get);

/** The devices this one reaches right now, and over what. */
export const createDevices = (
  client: Pick<ClientCore<Router>, "devices">,
): Accessor<readonly ReachedDevice[]> => fromExternal(client.devices.subscribe, client.devices.get);

/** A presence topic as a client hands it out: who is here, and when that changes. */
export interface Topic<P> {
  readonly peers: () => readonly P[];
  readonly subscribe: (listener: () => void) => () => void;
}

const samePeers = <P>(a: readonly P[], b: readonly P[]): boolean =>
  a.length === b.length && a.every((peer, at) => peer === b[at]);

/**
 * The people here right now.
 *
 * @param topic - `() => client.presence.cursor(input())`, or `undefined` to read nobody.
 *
 * @example
 * const here = createPresence(() => client.presence.cursor());
 */
export function createPresence<P>(topic: Accessor<Topic<P> | undefined>): Accessor<readonly P[]> {
  // `peers()` builds a fresh array per call: the last one is held until its contents differ
  const [peers, setPeers] = createSignal<readonly P[]>([], { equals: samePeers });
  const current = createMemo(topic);
  createComputed(() => {
    const held = current();
    setPeers(() => held?.peers() ?? []);
    if (held !== undefined) onCleanup(held.subscribe(() => setPeers(() => held.peers())));
  });
  return peers;
}

export interface SyncProviderProps {
  /** The client. Its files are what `createFile` fetches through, under this provider. */
  readonly client: Pick<ClientCore<Router>, "status"> & { readonly files?: Files };
  /** Drawn until the device's copy is open. */
  readonly fallback?: JSX.Element;
  /** Drawn while nobody is signed in. */
  readonly signedOut?: JSX.Element;
  readonly children?: JSX.Element;
}

/**
 * An optional gate: `fallback` until the device's copy is open, `signedOut` while nobody is
 * signed in, the children otherwise. No primitive needs it; on a page with more than one client
 * it says which one `createFile` fetches through.
 */
export function SyncProvider(props: SyncProviderProps): JSX.Element {
  const status = createStatus(props.client);
  const shown = createMemo(() => {
    const { state } = status();
    if (state === "opening") return "fallback";
    return state === "signed-out" && props.signedOut !== undefined ? "signedOut" : "children";
  });
  // no JSX, so the package needs no compiler: the context's provider, created the way JSX would
  return createComponent(FilesContext.Provider, {
    get value() {
      return props.client.files;
    },
    get children() {
      return createMemo(() => props[shown()])();
    },
  });
}
