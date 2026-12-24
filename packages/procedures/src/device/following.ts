import type { Topic } from "@syncmesh/client";

import type { Router } from "../procedures.js";
import type { Read, Rehearsal } from "./call-types.js";
import type { GroupAccess } from "./group-types.js";

import { answersCan, isDef } from "../procedures.js";

/**
 * What a member that follows the open copy is built over: the copy that is open now, and a way to
 * hear that another one has opened.
 */
export interface Following<K> {
  readonly current: () => K;
  /** Calls `listener` when another person's copy becomes the open one. Returns the way to stop. */
  readonly onSwapped: (listener: () => void) => () => void;
}

/** A subscription that follows whichever copy is open, and says so when that changes. */
export const followingSubscription =
  <K>(seat: Following<K>, attach: (client: K, listener: () => void) => () => void) =>
  (listener: () => void): (() => void) => {
    let off = attach(seat.current(), listener);
    const offSwapped = seat.onSwapped(() => {
      off();
      off = attach(seat.current(), listener);
      listener();
    });
    return () => {
      offSwapped();
      off();
    };
  };

const both = (a: () => void, b: () => void) => (): void => {
  a();
  b();
};

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- every `input` below is a call's own argument, handed on untouched to the same leaf of whichever copy is open; `DeviceApi<R>` types each leaf for its caller, and a path read off the router ends where that router's leaf is */
/** Whether a call was refused because nobody was here, or because they worked nowhere yet. */
const wantedSomebody = (answered: unknown): boolean => {
  const { error } = answered as { readonly error?: { readonly _tag?: string } };
  return error?._tag === "SignedOut" || error?._tag === "NoActivePartition";
};

type Leaf = ((input: unknown) => unknown) | Group;
interface Group {
  readonly [key: string]: Leaf;
}

/**
 * The app's procedures over whichever copy is open: each call is made on the open copy's own
 * leaf, and a read or a rehearsal also asks to be built again when another copy opens.
 */
export function followingApi<K extends { readonly api: object }>(
  procedures: Router,
  seat: Following<K>,
): Leaf {
  const leafAt = (path: readonly string[]): Leaf => {
    let node = seat.current().api as Leaf;
    for (const step of path) node = (node as Group)[step] as Leaf;
    return node;
  };
  const call = (path: readonly string[], input: unknown): unknown =>
    (leafAt(path) as (given: unknown) => unknown)(input);
  /**
   * A write or a server call, made on the copy that is open. One made on nobody's copy, while the
   * server was still saying who is here, was refused for want of somebody: it wrote nothing, and
   * is made once more on the copy that person has.
   */
  const settledCall = async (path: readonly string[], input: unknown): Promise<unknown> => {
    const asked = seat.current();
    const answered = await call(path, input);
    return seat.current() !== asked && wantedSomebody(answered) ? call(path, input) : answered;
  };
  const read = (path: readonly string[], input: unknown): Read<unknown> => {
    const made = call(path, input) as Read<unknown>;
    const mesh = made["~mesh"];
    return {
      ...made,
      "~mesh": {
        ...mesh,
        onActive: (listener) => both(mesh.onActive(listener), seat.onSwapped(listener)),
        client: api,
      },
    };
  };
  const rehearsal = (path: readonly string[], input: unknown): Rehearsal => {
    const asking = leafAt(path) as { readonly can?: (given: unknown) => Rehearsal };
    const made = asking.can?.(input) as Rehearsal;
    const mesh = made["~mesh"];
    return {
      ...made,
      "~mesh": {
        ...mesh,
        subscribe: (listener) => both(mesh.subscribe(listener), seat.onSwapped(listener)),
      },
    };
  };
  const build = (node: Router, path: readonly string[]): Leaf => {
    const out: { [key: string]: Leaf } = {};
    for (const [name, child] of Object.entries(node)) {
      const at = [...path, name];
      if (!isDef(child)) out[name] = build(child, at);
      else if (child.kind === "query") out[name] = (input) => read(at, input);
      else if (answersCan(child))
        out[name] = Object.assign((input: unknown) => settledCall(at, input), {
          can: (input: unknown) => rehearsal(at, input),
        });
      else out[name] = (input) => settledCall(at, input);
    }
    return out;
  };
  const api = build(procedures, []);
  return api;
}

interface Calls {
  readonly [key: string]: (...given: readonly unknown[]) => unknown;
}

/**
 * A member that is a group of functions, each handed on to the open copy's own: the names are
 * the first copy's, which every copy of one schema shares.
 */
export function followingCalls<K, T extends object>(seat: Following<K>, pick: (client: K) => T): T {
  const names = Object.keys(pick(seat.current()));
  const handed = Object.fromEntries(
    names.map((name) => [
      name,
      (...given: readonly unknown[]) => (pick(seat.current()) as Calls)[name]?.(...given),
    ]),
  );
  // one function per member of `T`, under its name
  return handed as T;
}

/**
 * `client.access` over whichever copy is open. What changes whom a group believes opens its copy
 * again, so a call is made once the copy is still, and answers once it is again.
 */
export const followingAccess = <K extends { readonly access: GroupAccess }>(
  seat: Following<K>,
  moving: () => Promise<void>,
): GroupAccess => {
  const now = (): GroupAccess => seat.current().access;
  /** Any of its calls that answer later. */
  const settled =
    <A extends readonly unknown[], T>(pick: (access: GroupAccess) => (...given: A) => Promise<T>) =>
    async (...given: A): Promise<T> => {
      await moving();
      const answered = await pick(now())(...given);
      await moving();
      return answered;
    };
  return {
    get group() {
      return now().group;
    },
    subscribe: followingSubscription(seat, (client, listener) => client.access.subscribe(listener)),
    members: (group) => now().members(group),
    requests: (group) => now().requests(group),
    create: settled((access) => access.create),
    invite: settled((access) => access.invite),
    accept: settled((access) => access.accept),
    ask: settled((access) => access.ask),
    approve: settled((access) => access.approve),
    linkDevice: settled((access) => access.linkDevice),
    setRole: settled((access) => access.setRole),
    remove: settled((access) => access.remove),
    addOwner: settled((access) => access.addOwner),
    replaceKey: settled((access) => access.replaceKey),
    restore: settled((access) => access.restore),
    own: settled((access) => access.own),
    export: settled((access) => access.export),
  };
};

/** A topic the open copy does not have: nobody is there. */
const NO_TOPIC: Topic<unknown> = {
  set: () => undefined,
  clear: () => undefined,
  peers: () => [],
  subscribe: () => () => undefined,
};

interface Topics {
  readonly [key: string]: (input: unknown) => Topic<unknown>;
}

/**
 * `client.presence` over whichever copy is open: one topic per call, the same object for the
 * same call, that goes on answering from the copy that is open now.
 */
export function followingPresence<K, P extends object>(
  seat: Following<K>,
  pick: (client: K) => P,
): P {
  const topics = new Map<string, Topic<unknown>>();
  const at = (client: K, name: string, input: unknown): Topic<unknown> =>
    (pick(client) as Topics)[name]?.(input) ?? NO_TOPIC;
  const topic = (name: string, input: unknown): Topic<unknown> => {
    const slot = JSON.stringify([name, input ?? null]);
    const known = topics.get(slot);
    if (known !== undefined) return known;
    const made: Topic<unknown> = {
      set: (value) => at(seat.current(), name, input).set(value),
      clear: () => at(seat.current(), name, input).clear(),
      peers: () => at(seat.current(), name, input).peers(),
      subscribe: followingSubscription(seat, (client, listener) =>
        at(client, name, input).subscribe(listener),
      ),
    };
    topics.set(slot, made);
    return made;
  };
  const names = Object.keys(pick(seat.current()));
  // one topic maker per topic the schema declared, under its name
  return Object.fromEntries(
    names.map((name) => [name, (input: unknown) => topic(name, input)]),
  ) as P;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion */
